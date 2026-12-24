// Handler HTTP cho xác thực: /api/app/auth/login, /api/app/auth/mfa, /api/app/auth/logout, /api/app/me.
import { z } from "zod";
import { getPool, withTx } from "../db/index.ts";
import {
  assertSameOrigin,
  clientIp,
  getCookie,
  json,
  publicRoute,
  readJson,
  sessionCookie,
  withActor,
} from "../http/index.ts";
import { appendAudit } from "../audit/index.ts";
import { log } from "../nen/log.ts";
import { logSecurityEvent } from "../nen/security-event.ts";
import { login } from "./auth.ts";
import { verifyMfa } from "./mfa.ts";
import {
  ABSOLUTE_MS,
  checkCsrf,
  cookieName,
  csrfTokenFor,
  destroySession,
  SHARED_ABSOLUTE_MS,
} from "./session.ts";
import { kb, msToSeconds } from "../nen/units.ts";

/** Thân POST /api/app/auth/login — xuất ra cho hợp đồng OpenAPI. */
export const LoginBody = z.object({
  email: z.string().max(254),
  password: z.string().min(1).max(256),
  /** Thiết bị dùng chung: phiên ngắn, client không lưu hàng chờ bền (SPEC-pwa). */
  shared: z.boolean().optional(),
});

export const loginHandler = publicRoute(async ({ req, requestId }) => {
  assertSameOrigin(req); // chống login CSRF
  const body = LoginBody.parse(await readJson(req, kb(8)));
  const r = await login(getPool(), {
    email: body.email,
    password: body.password,
    shared: body.shared,
    ip: clientIp(req),
    userAgent: req.headers.get("user-agent"),
    requestId,
  });
  // Cần TOTP (AUD-SEC-002): không cấp phiên, trả thử thách (+ bí mật khi đăng ký lần đầu). no-store qua json().
  if (r.kind === "mfa")
    return json({
      mfa: r.mfa,
      challenge: r.challenge,
      ...(r.secret ? { secret: r.secret, otpauth_uri: r.otpauthUri } : {}),
    });
  return sessionResponse(r.token, r.userId, body.shared);
});

function sessionResponse(token: string, userId: string, shared = false): Response {
  return json({ user_id: userId, csrf_token: csrfTokenFor(token) }, 200, {
    "set-cookie": sessionCookie(token, msToSeconds(shared ? SHARED_ABSOLUTE_MS : ABSOLUTE_MS)),
  });
}

/** Thân POST /api/app/auth/mfa — xuất ra cho hợp đồng OpenAPI. */
export const MfaBody = z.object({
  challenge: z.string().min(1).max(100),
  code: z.string().max(16),
  /** Như `shared` của bước mật khẩu (client gửi lại vì phiên chỉ tạo ở bước này). */
  shared: z.boolean().optional(),
});

/** Bước hai đăng nhập: mã TOTP cho thử thách → cookie phiên đã xác thực hai bước (cùng dạng phản hồi với login). */
export const mfaHandler = publicRoute(async ({ req, requestId }) => {
  assertSameOrigin(req); // như login: chống CSRF đăng nhập
  const body = MfaBody.parse(await readJson(req, kb(4)));
  const r = await verifyMfa(getPool(), {
    challenge: body.challenge,
    code: body.code,
    shared: body.shared,
    ip: clientIp(req),
    userAgent: req.headers.get("user-agent"),
    requestId,
  });
  return sessionResponse(r.token, r.userId, body.shared);
});

/** Xoá phiên kèm audit; phiên không còn thì không ghi gì. */
async function endSession(token: string, requestId?: string): Promise<void> {
  await withTx(async (tx) => {
    const owner = await destroySession(tx, token);
    if (!owner) return;
    await appendAudit(tx, {
      actorUserId: owner.userId,
      companyId: owner.companyId,
      action: "auth.logout",
      objectType: "session",
      requestId,
    });
  });
}

const logoutActive = withActor(
  async ({ actor, sessionToken, requestId }) => {
    await endSession(sessionToken, requestId);
    logSecurityEvent({
      event: "auth.logout",
      outcome: "success",
      actorId: actor.userId,
      target: { type: "session" },
    });
    return json({ ok: true }, 200, {
      "set-cookie": sessionCookie(null, 0),
      // Xoá cache và dữ liệu thiết bị của PWA (SPEC-pwa, AT12).
      "clear-site-data": '"cache", "storage"',
    });
  },
  { allowPendingPassword: true },
);

/**
 * Đăng xuất. Phiên đã hết hạn trượt vẫn trả 401 (client coi như đã ra), nhưng hàng phiên phải mất ngay: đăng ký Web Push sống theo nó và sẽ còn
 * nhận thông báo tới khi retention dọn. Mã CSRF gắn với token nên trang khác không gọi hộ được.
 */
export const logoutHandler = async (req: Request): Promise<Response> => {
  const res = await logoutActive(req);
  const token = getCookie(req, cookieName());
  if (res.status === 401 && token && checkCsrf(token, req.headers.get("x-csrf-token")))
    await endSession(token).catch((err: unknown) =>
      log.error("xoá phiên hết hạn lúc đăng xuất lỗi", { err }),
    );
  return res;
};

export const meHandler = withActor(async ({ actor, sessionToken }) => {
  const { rows } = await getPool().query<{ email: string; display_name: string }>(
    "SELECT email, display_name FROM app_user WHERE id = $1",
    [actor.userId],
  );
  return json({
    user_id: actor.userId,
    company_id: actor.companyId,
    employee_id: actor.employeeId,
    email: rows[0]?.email,
    display_name: rows[0]?.display_name,
    roles: actor.grants.map((g) => ({ role: g.role, scope_type: g.scopeType, scope_id: g.scopeId })),
    csrf_token: csrfTokenFor(sessionToken),
  });
});
