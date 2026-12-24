// Đăng nhập / đăng xuất (SPEC-identity-org). Giới hạn lần sai trong 15 phút → 429: 5 / (email, IP); chống dò rải
// (AUD-SEC-004, D-053): 30 / IP qua mọi email, 50 / email qua mọi IP (ngưỡng email cao để kẻ lạ khó khoá hộ tài khoản).
// AUD-SEC-006 (D-068): bộ email bỏ qua IP quen (đã đăng nhập đúng email đó trong KNOWN_IP_MS) — kẻ có nhiều IP không
// khoá hộ được người dùng ở chỗ quen; IP quen vẫn chịu bộ (email, IP) và bộ IP.
import { appendAudit } from "../audit/index.ts";
import { assertSysadminRemains } from "../authz/grants.ts";
import type pg from "pg";
import { withTx, type Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { comparisonKey } from "../nen/text.ts";
import { logSecurityEvent } from "../nen/security-event.ts";
import { createSession, destroyUserCredentials } from "./session.ts";
import { MFA_REQUIRED_ROLES, prepareChallenge, storeChallenge, type MfaChallengeOut } from "./mfa.ts";
import { hashPassword, validateNewPassword, verifyPassword } from "./password.ts";
import { minutesToMs, msToSeconds } from "../nen/units.ts";
import { t } from "../i18n/index.ts";

export const MAX_FAILURES = 5;
export const MAX_IP_FAILURES = 30;
export const MAX_EMAIL_FAILURES = 50;
export const WINDOW_MS = minutesToMs(15);
export const KNOWN_IP_MS = minutesToMs(30 * 24 * 60);

export function normalizeEmail(email: string): string {
  return comparisonKey(email); // NFC + trim + lower: một địa chỉ = một khoá, dù gõ tổ hợp hay dựng sẵn
}

/** Đăng nhập xong (cookie phiên) hoặc cần bước TOTP (không cấp phiên — trả thử thách, AUD-SEC-002). */
export type LoginResult =
  | { kind: "session"; token: string; userId: string; companyId: string }
  | ({ kind: "mfa"; userId: string; companyId: string } & MfaChallengeOut);

/**
 * Kiểm ba bộ đếm lần sai (cặp email+IP, IP, email — xem đầu tệp) dưới khoá advisory theo cặp; vượt → 429. Không vượt → GHI
 * TRƯỚC lượt thử này là "sai" và trả id để người gọi đánh dấu thành công khi mật khẩu đúng. Người gọi COMMIT giao dịch này
 * trước khi băm mật khẩu (đăng nhập; xác thực lại ở lib/identity/account.ts) — lần sai không mất theo rollback.
 */
export async function recordAttempt(
  tx: Queryable,
  email: string,
  ip: string,
  now: Date,
  meta: { sourceIp: string; userAgent?: string | null; requestId?: string | null },
): Promise<string> {
  const since = new Date(now.getTime() - WINDOW_MS);
  const knownSince = new Date(now.getTime() - KNOWN_IP_MS);
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('login:' || $1 || '|' || $2, 0))", [
    email,
    ip,
  ]);
  // Một câu đếm ba bộ: cặp (email, IP), IP qua mọi email, email qua mọi IP. Khoá advisory chỉ theo cặp nên request song
  // song từ nhiều email có thể vượt bộ IP vài lượt — chấp nhận (ngưỡng là chặn dò hàng loạt, không phải đếm chính xác).
  const fails = await tx.query<{
    pair_n: number;
    pair_oldest: Date | null;
    ip_n: number;
    ip_oldest: Date | null;
    email_n: number;
    email_oldest: Date | null;
  }>(
    `SELECT count(*) FILTER (WHERE email = $1 AND ip = $2)::int AS pair_n,
            min(attempted_at) FILTER (WHERE email = $1 AND ip = $2) AS pair_oldest,
            count(*) FILTER (WHERE ip = $2)::int AS ip_n, min(attempted_at) FILTER (WHERE ip = $2) AS ip_oldest,
            count(*) FILTER (WHERE email = $1)::int AS email_n, min(attempted_at) FILTER (WHERE email = $1) AS email_oldest
     FROM login_attempt
     WHERE (email = $1 OR ip = $2) AND success = false AND attempted_at > $3`,
    [email, ip, since],
  );
  const f = fails.rows[0]!;
  // IP quen chỉ tra khi bộ email đã vượt ngưỡng — đường thường không quét lịch sử 30 ngày của cặp.
  const knownIp =
    f.email_n >= MAX_EMAIL_FAILURES &&
    (
      await tx.query(
        `SELECT 1 FROM login_attempt WHERE email = $1 AND ip = $2 AND success
           AND attempted_at > $3 AND attempted_at <= $4 LIMIT 1`,
        [email, ip, knownSince, now],
      )
    ).rowCount! > 0;
  const over = [
    { n: f.pair_n, oldest: f.pair_oldest, max: MAX_FAILURES },
    { n: f.ip_n, oldest: f.ip_oldest, max: MAX_IP_FAILURES },
    ...(knownIp ? [] : [{ n: f.email_n, oldest: f.email_oldest, max: MAX_EMAIL_FAILURES }]),
  ].filter((b) => b.n >= b.max);
  if (over.length > 0) {
    // Gợi ý thử lại: lúc lần sai cũ nhất của bộ chặn muộn nhất rời cửa sổ (giống cách tính cũ của cặp email+IP).
    const oldest = Math.max(...over.map((b) => b.oldest?.getTime() ?? now.getTime()));
    const retryAfter = Math.max(1, Math.ceil(msToSeconds(oldest + WINDOW_MS - now.getTime())));
    logSecurityEvent({
      ...meta,
      event: "auth.rate_limited",
      outcome: "denied",
      target: { type: "app_user" },
    });
    throw new AppError("RATE_LIMITED", 429, t("err.identity.dangNhapSaiQuaNhieuLan"), { retryAfter });
  }
  const attempt = await tx.query<{ id: string }>(
    "INSERT INTO login_attempt (email, ip, attempted_at, success) VALUES ($1, $2, $3, false) RETURNING id",
    [email, ip, now],
  );
  return attempt.rows[0]!.id;
}

/**
 * Đăng nhập. Nhận POOL (không nhận tx): lần sai phải được COMMIT trước khi ném lỗi — nếu chạy trong giao dịch của
 * người gọi rồi rollback thì bản ghi lần sai mất và giới hạn tần suất không bao giờ kích hoạt.
 */
export async function login(
  pool: pg.Pool,
  input: {
    email: string;
    password: string;
    /** Thiết bị dùng chung → phiên ngắn. */
    shared?: boolean;
    ip: string;
    userAgent?: string | null;
    requestId?: string | null;
  },
  now: Date = new Date(),
): Promise<LoginResult> {
  const email = normalizeEmail(input.email);
  const meta = { sourceIp: input.ip, userAgent: input.userAgent, requestId: input.requestId };
  // Bước 1 (ngắn, dưới khoá theo email+IP): đếm lần sai và GHI TRƯỚC lượt thử này là "sai" rồi commit — request song
  // song luôn thấy nhau nên không vượt giới hạn (review PR #8 #3) mà không giữ kết nối DB trong lúc băm Argon2.
  const pre = await withTx(async (tx) => {
    const attemptId = await recordAttempt(tx, email, input.ip, now, meta);
    const u = await tx.query<{
      id: string;
      company_id: string;
      password_hash: string | null;
      usable: boolean;
      totp_enabled: boolean;
      mfa_role: boolean;
    }>(
      // mfa_role: grant còn hiệu lực lúc $2 thuộc vai trò bắt buộc TOTP (cùng điều kiện hiệu lực với loadActor).
      `SELECT u.id, u.company_id, u.password_hash, (u.disabled_at IS NULL AND NOT employment_ended(u.employee_id, $2)) AS usable,
              (u.totp_enabled_at IS NOT NULL) AS totp_enabled,
              EXISTS (SELECT 1 FROM role_grant g WHERE g.user_id = u.id AND g.revoked_at IS NULL AND g.valid_from <= $2
                        AND (g.valid_to IS NULL OR g.valid_to > $2) AND g.role = ANY($3::text[])) AS mfa_role
         FROM app_user u WHERE u.email = $1`,
      [email, now, MFA_REQUIRED_ROLES],
    );
    return { attemptId, user: u.rows[0] };
  }, pool);

  // Bước 2: băm ngoài giao dịch (không giữ kết nối pool).
  const user = pre.user;
  const ok = await verifyPassword(user?.usable ? user.password_hash : null, input.password);
  // Cần TOTP (vai trò bắt buộc hoặc đã bật): chuẩn bị thử thách ngoài giao dịch (mã hoá bí mật đăng ký có thể gọi KMS).
  const challenge =
    ok && user && (user.mfa_role || user.totp_enabled) ? await prepareChallenge(user.totp_enabled) : null;

  // Bước 3: ghi kết quả.
  const r = await withTx(async (tx) => {
    // Mật khẩu vừa kiểm ở bước 2 có thể đã bị đổi hoặc tài khoản bị vô hiệu: khoá đọc dòng tài khoản rồi so lại, để đăng nhập song
    // song không cấp phiên/thử thách bằng mật khẩu cũ SAU KHI setPassword/disableUser đã dọn.
    const still =
      ok && user
        ? await tx.query(
            `SELECT 1 FROM app_user u WHERE u.id = $1 AND u.password_hash = $2 AND u.disabled_at IS NULL
                AND NOT employment_ended(u.employee_id, $3) FOR SHARE OF u`,
            [user.id, user.password_hash, now],
          )
        : null;
    if (!user || !still || still.rowCount === 0) {
      await appendAudit(tx, {
        actorUserId: user?.id ?? null,
        companyId: user?.company_id ?? null,
        action: "auth.login",
        objectType: "app_user",
        objectId: user?.id ?? null,
        result: "denied",
        requestId: input.requestId ?? null,
        sourceIp: input.ip,
        userAgent: input.userAgent,
      });
      return null;
    }
    await tx.query("UPDATE login_attempt SET success = true WHERE id = $1", [pre.attemptId]);
    if (challenge) {
      // Mật khẩu đúng nhưng CHƯA cấp phiên: ghi thử thách (băm token) + audit, phiên chỉ cấp ở bước TOTP.
      const out = await storeChallenge(tx, user.id, email, challenge, now);
      await appendAudit(tx, {
        actorUserId: user.id,
        companyId: user.company_id,
        action: "auth.mfa_challenge",
        objectType: "app_user",
        objectId: user.id,
        requestId: input.requestId ?? null,
        sourceIp: input.ip,
        userAgent: input.userAgent,
      });
      return { kind: "mfa" as const, userId: user.id, companyId: user.company_id, ...out };
    }
    const s = await createSession(
      tx,
      user.id,
      { userAgent: input.userAgent, ip: input.ip, shared: input.shared },
      now,
    );
    await appendAudit(tx, {
      actorUserId: user.id,
      companyId: user.company_id,
      action: "auth.login",
      objectType: "session",
      objectId: s.id,
      requestId: input.requestId ?? null,
      sourceIp: input.ip,
      userAgent: input.userAgent,
    });
    return { kind: "session" as const, token: s.token, userId: user.id, companyId: user.company_id };
  }, pool);
  // Sự kiện bảo mật: không ghi email (chỉ id khi biết tài khoản).
  if (r?.kind === "mfa")
    logSecurityEvent({
      ...meta,
      event: "auth.mfa",
      outcome: "success",
      actorId: r.userId,
      target: { type: "app_user", id: r.userId },
      detail: { step: "challenge", purpose: r.mfa },
    });
  else
    logSecurityEvent({
      ...meta,
      event: "auth.login",
      outcome: r ? "success" : "denied",
      actorId: r ? r.userId : null,
      target: { type: "app_user", id: user?.id ?? null },
    });
  // Cùng một thông điệp cho sai email và sai mật khẩu.
  if (!r) throw new AppError("INVALID_CREDENTIALS", 401, t("err.identity.emailHoacMatKhauKhongDung"));
  return r;
}

/** Người thực hiện để ghi audit; `userId: null` = lệnh vận hành/hệ thống. */
export interface AuthActor {
  userId: string | null;
  requestId?: string | null;
}

/**
 * Đặt mật khẩu mới (kiểm độ mạnh), huỷ mọi phiên và thử thách TOTP của tài khoản. `temporary` = mật khẩu do người khác cấp: bật
 * cờ buộc đổi ở lần đăng nhập đầu; chính chủ đổi thì xoá cờ. KHÔNG tự kiểm quyền: `check:lib-writes` buộc tệp gọi phải kiểm.
 */
export async function setPassword(
  db: Queryable,
  actor: AuthActor,
  userId: string,
  password: string,
  opts: { temporary?: boolean } = {},
): Promise<void> {
  const u = await db.query<{ email: string; company_id: string }>(
    "SELECT email, company_id FROM app_user WHERE id = $1",
    [userId],
  );
  const user = u.rows[0];
  if (!user) throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThayTaiKhoan"));
  validateNewPassword(password, { email: user.email });
  await db.query(
    `UPDATE app_user SET password_hash = $2, must_change_password = $3, auth_version = auth_version + 1 WHERE id = $1`,
    [userId, await hashPassword(password), opts.temporary === true],
  );
  await destroyUserCredentials(db, userId);
  await appendAudit(db, {
    actorUserId: actor.userId,
    companyId: user.company_id,
    action: "auth.set_password",
    objectType: "app_user",
    objectId: userId,
    after: { temporary: opts.temporary === true },
    requestId: actor.requestId,
  });
}

/**
 * Vô hiệu tài khoản: có hiệu lực ngay ở request kế tiếp (R8), xoá phiên và thử thách TOTP. KHÔNG tự kiểm quyền (xem setPassword);
 * luôn giữ chốt LAST_SYSADMIN.
 */
export async function disableUser(db: Queryable, actorUserId: string | null, userId: string, reason: string) {
  const u = await db.query<{ company_id: string }>("SELECT company_id FROM app_user WHERE id = $1", [userId]);
  // AUD-SEC-010: không vô hiệu sysadmin hiệu lực cuối của công ty (cùng khoá với thu hồi grant).
  if (u.rows[0]) await assertSysadminRemains(db, u.rows[0].company_id, { userId });
  const { rows } = await db.query<{ company_id: string }>(
    "UPDATE app_user SET disabled_at = now(), auth_version = auth_version + 1 WHERE id = $1 AND disabled_at IS NULL RETURNING company_id",
    [userId],
  );
  if (!rows[0]) throw new AppError("NOT_FOUND", 404, t("err.identity.khongTimThayTaiKhoanDang"));
  await destroyUserCredentials(db, userId);
  await appendAudit(db, {
    actorUserId,
    companyId: rows[0].company_id,
    action: "user.disable",
    objectType: "app_user",
    objectId: userId,
    reason,
  });
}
