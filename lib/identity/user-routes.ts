// Route tài khoản (F-001, bao-mat-2): /api/app/users (tạo), /users/:id/{disable,reset-password}, /grants, /grants/:id/revoke và
// /api/app/me/password (tự đổi). Quyền kiểm trong ./users.ts. Mật khẩu tạm chỉ có trong phản hồi lần đầu: `oneTimeFields` làm bản
// lưu của lớp idempotency mang null; json() đặt no-store; log/audit chỉ có id.
import { z } from "zod";
import { endGrant } from "../authz/grants.ts";
import { ROLES } from "../authz/index.ts";
import { getPool, withTx } from "../db/index.ts";
import {
  clientIp,
  json,
  readJson,
  sessionCookie,
  withActor,
  type ActorRequestContext,
} from "../http/index.ts";
import { AppError } from "../nen/app-error.ts";
import { dateField } from "../nen/date-field.ts";
import { logSecurityEvent } from "../nen/security-event.ts";
import { kb, msToSeconds } from "../nen/units.ts";
import { t } from "../i18n/index.ts";
import { withReauth } from "./account.ts";
import { cancelTermination, terminateEmployee } from "./offboarding.ts";
import { ABSOLUTE_MS, csrfTokenFor } from "./session.ts";
import {
  addGrant,
  changeOwnPassword,
  createUser,
  disableAccount,
  removeGrant,
  requireReset,
  resetPassword,
  type UserActor,
} from "./users.ts";
import { parseUuid, uuidField } from "../nen/uuid.ts";

const text = (max: number, missing: string) =>
  z.string({ error: missing }).trim().min(1, missing).max(max, t("validation.admin.tooLong", { max }));
const reason = text(500, t("validation.admin.reason"));
/** Xác thực lại: mật khẩu của CHÍNH người đang thao tác + mã TOTP khi đã bật. */
const reauth = {
  current_password: z
    .string({ error: t("validation.admin.currentPassword") })
    .min(1, t("validation.admin.currentPassword"))
    .max(256, t("err.identity.matKhauQuaDai")),
  totp: z
    .string({ error: t("validation.admin.totp") })
    .trim()
    .max(16, t("validation.admin.totp"))
    .nullish(),
};

export const CreateUserBody = z.object({
  email: z
    .string({ error: t("validation.admin.email") })
    .trim()
    .max(254, t("validation.admin.tooLong", { max: 254 }))
    .pipe(z.email({ error: t("validation.admin.email") })),
  display_name: text(200, t("validation.admin.displayName")),
  employee_code: z
    .string({ error: t("validation.admin.text") })
    .trim()
    .max(50, t("validation.admin.tooLong", { max: 50 }))
    .nullish()
    .transform((v) => (v === undefined || v === "" ? null : v)),
});
export const ReasonBody = z.object({ reason });
export const ResetPasswordBody = z.object(reauth);
/** `company`, `self` (chỉ dữ liệu của chính người đó) hoặc `<branch|department|project>:<id>`. */
const SCOPE_RE = /^(?:company|self|(?:branch|department|project):[0-9a-f-]{36})$/;
export const GrantBody = z.object({
  user_id: uuidField(t("validation.admin.user")),
  role: z.enum(ROLES, { error: t("validation.admin.role") }),
  scope: z.string({ error: t("validation.admin.scope") }).regex(SCOPE_RE, t("validation.admin.scope")),
  valid_to: z.iso.datetime({ offset: true, error: t("validation.admin.datetime") }).nullish(),
});
export const GrantEndBody = z.strictObject({
  /** Thời điểm hết hạn, ở tương lai và sớm hơn hạn đang có. */
  valid_to: z.iso.datetime({ offset: true, error: t("validation.admin.datetime") }),
  reason,
});
export const ChangePasswordBody = z
  .object({
    ...reauth,
    new_password: z
      .string({ error: t("validation.admin.newPassword") })
      .min(1, t("validation.admin.newPassword"))
      .max(256, t("err.identity.matKhauQuaDai")),
    confirm_password: z.string({ error: t("validation.admin.confirmPassword") }),
  })
  .refine((v) => v.new_password === v.confirm_password, {
    path: ["confirm_password"],
    message: t("validation.admin.confirmPassword"),
  });

const actorOf = (ctx: ActorRequestContext): UserActor => ({ ...ctx.actor, requestId: ctx.requestId });
const reauthOf = (ctx: ActorRequestContext) => ({
  userId: ctx.actor.userId,
  companyId: ctx.actor.companyId,
  ip: clientIp(ctx.req),
  userAgent: ctx.req.headers.get("user-agent"),
  requestId: ctx.requestId,
});

function idFromPath(req: Request): string {
  const v = parseUuid(new URL(req.url).pathname.split("/").at(-2));
  if (v === null) throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThay"));
  return v;
}

/** Dòng log bảo mật cho thay đổi tài khoản/vai trò (audit có chi tiết; ở đây chỉ id và tên hành động). */
const logAccount = (id: string, action: string, type = "app_user") =>
  logSecurityEvent({
    event: "account.changed",
    outcome: "success",
    target: { type, id },
    detail: { action },
  });

export const postUser = withActor(
  async (ctx) => {
    const b = CreateUserBody.parse(await readJson(ctx.req, kb(4)));
    const r = await withTx((tx) =>
      createUser(tx, actorOf(ctx), {
        email: b.email,
        displayName: b.display_name,
        employeeCode: b.employee_code,
      }),
    );
    logAccount(r.id, "create");
    return json({ id: r.id, temporary_password: r.temporaryPassword }, 201);
  },
  { idempotent: true, oneTimeFields: ["temporary_password"] },
);

export const postUserDisable = withActor(
  async (ctx) => {
    const id = idFromPath(ctx.req);
    const b = ReasonBody.parse(await readJson(ctx.req, kb(4)));
    await withTx((tx) => disableAccount(tx, actorOf(ctx), id, b.reason));
    logAccount(id, "disable");
    return json({ ok: true });
  },
  { idempotent: true },
);

export const postUserReset = withActor(
  async (ctx) => {
    const id = idFromPath(ctx.req);
    const actor = actorOf(ctx);
    const b = ResetPasswordBody.parse(await readJson(ctx.req, kb(4)));
    await withTx((tx) => requireReset(tx, actor, id));
    // Quyền kiểm lại trong giao dịch của withReauth: vai trò của đích có thể vừa đổi trong lúc băm mật khẩu.
    const password = await withReauth(
      getPool(),
      reauthOf(ctx),
      { password: b.current_password, totp: b.totp },
      (tx) => resetPassword(tx, actor, id),
    );
    logSecurityEvent({
      event: "auth.password_changed",
      outcome: "success",
      target: { type: "app_user", id },
      detail: { temporary: true },
    });
    return json({ temporary_password: password });
  },
  { idempotent: true, oneTimeFields: ["temporary_password"] },
);

export const postGrant = withActor(
  async (ctx) => {
    const b = GrantBody.parse(await readJson(ctx.req, kb(4)));
    const [scopeType, scopeId] = b.scope.split(":") as [
      "company" | "self" | "branch" | "department" | "project",
      string?,
    ];
    const validTo = b.valid_to ? new Date(b.valid_to) : null;
    if (validTo && validTo.getTime() <= Date.now())
      throw new AppError("VALIDATION", 422, t("err.authz.hetHanPhaiOTuongLai"));
    const id = await withTx((tx) =>
      addGrant(tx, actorOf(ctx), {
        userId: b.user_id,
        role: b.role,
        scopeType,
        scopeId: scopeId ?? null,
        validTo,
      }),
    );
    logAccount(id, "grant", "role_grant");
    return json({ id }, 201);
  },
  { idempotent: true },
);

export const postGrantRevoke = withActor(
  async (ctx) => {
    const id = idFromPath(ctx.req);
    const b = ReasonBody.parse(await readJson(ctx.req, kb(4)));
    await withTx((tx) => removeGrant(tx, actorOf(ctx), id, b.reason));
    logAccount(id, "revoke", "role_grant");
    return json({ ok: true });
  },
  { idempotent: true },
);

/** Hẹn vai trò hết hạn (chỉ rút ngắn); quyền `access.manage` kiểm trong endGrant. */
export const postGrantEnd = withActor(
  async (ctx) => {
    const id = idFromPath(ctx.req);
    const b = GrantEndBody.parse(await readJson(ctx.req, kb(4)));
    await withTx((tx) => endGrant(tx, actorOf(ctx), ctx.actor.companyId, id, new Date(b.valid_to), b.reason));
    logAccount(id, "grant_end", "role_grant");
    return json({ ok: true });
  },
  { idempotent: true },
);

/**
 * Tự đổi mật khẩu (kể cả đổi mật khẩu tạm lần đầu): chủ thể luôn lấy từ phiên. Mọi phiên và thử thách TOTP cũ bị huỷ trong cùng
 * giao dịch, rồi cấp phiên MỚI cho đúng thiết bị này — đã qua mật khẩu + TOTP (nếu bật) ngay trong request.
 */
export const postOwnPassword = withActor(
  async (ctx) => {
    const { actor, session } = ctx;
    const b = ChangePasswordBody.parse(await readJson(ctx.req, kb(4)));
    if (b.new_password === b.current_password)
      throw new AppError("SAME_PASSWORD", 422, t("err.identity.matKhauMoiTrungCu"));
    const token = await withReauth(
      getPool(),
      reauthOf(ctx),
      { password: b.current_password, totp: b.totp },
      (tx) =>
        changeOwnPassword(tx, actorOf(ctx), b.new_password, {
          userAgent: ctx.req.headers.get("user-agent"),
          ip: clientIp(ctx.req),
          // Từ phiên đang dùng ở server, không nhận từ thân request.
          shared: session.shared,
          sharedUntil: session.expiresAt,
        }),
    );
    logSecurityEvent({
      event: "auth.password_changed",
      outcome: "success",
      target: { type: "app_user", id: actor.userId },
      detail: { temporary: false },
    });
    const lifeMs = session.shared ? Math.max(0, session.expiresAt.getTime() - Date.now()) : ABSOLUTE_MS;
    return json({ csrf_token: csrfTokenFor(token) }, 200, {
      "set-cookie": sessionCookie(token, Math.floor(msToSeconds(lifeMs))),
    });
  },
  // csrf_token gắn với phiên mới: không lưu vào bảng idempotency (bản phát lại cũng không có cookie phiên).
  { idempotent: true, allowPendingPassword: true, oneTimeFields: ["csrf_token"] },
);

const version = z.int({ error: t("validation.admin.version") }).positive(t("validation.admin.version"));
export const TerminateBody = z.strictObject({
  /** Ngày đầu tiên không còn làm việc (giờ Việt Nam). */
  terminated_on: dateField(t("validation.admin.terminatedOn")),
  reason,
  version,
});
export const TerminateCancelBody = z.strictObject({ reason, version });

/** Đặt ngày nghỉ việc. `closed`: ngày đã tới nên tài khoản đóng ngay; false = hẹn tới ngày. */
export const postEmployeeTerminate = withActor(
  async (ctx) => {
    const id = idFromPath(ctx.req);
    const b = TerminateBody.parse(await readJson(ctx.req, kb(4)));
    const r = await withTx((tx) =>
      terminateEmployee(tx, actorOf(ctx), id, {
        date: b.terminated_on,
        reason: b.reason,
        version: b.version,
      }),
    );
    logAccount(id, "terminate", "employee");
    return json({ closed: r.closed });
  },
  { idempotent: true },
);

export const postEmployeeTerminateCancel = withActor(
  async (ctx) => {
    const id = idFromPath(ctx.req);
    const b = TerminateCancelBody.parse(await readJson(ctx.req, kb(4)));
    await withTx((tx) => cancelTermination(tx, actorOf(ctx), id, b));
    logAccount(id, "terminate_cancel", "employee");
    return json({ ok: true });
  },
  { idempotent: true },
);
