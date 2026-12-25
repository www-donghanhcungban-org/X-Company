// Route nội bộ DSAR (T-040): GET/POST /api/app/privacy/requests, POST /api/app/privacy/requests/:id/:action
// (start | respond | extend | complete | reject), GET /api/app/privacy/requests/:id/export (xuất dữ liệu cho yêu cầu truy cập).
// Quyền `privacy.manage` (HR) kiểm ở server; ghi nghiệp vụ bắt buộc Idempotency-Key. Xuất dữ liệu là GET (không lưu bản
// phản hồi chứa PII vào idempotency_record). POST /api/app/me/delete: nhân viên tự xoá tài khoản (T-121, D-075).
import { z } from "zod";
import { getPool, withTx } from "../db/index.ts";
import {
  authorize,
  clientIp,
  EMPLOYEE_WRITE,
  json,
  readJson,
  sessionCookie,
  withActor,
  type ActorRequestContext,
} from "../http/index.ts";
import { withReauth } from "../identity/account.ts";
import { AppError } from "../nen/app-error.ts";
import { parsePage } from "../nen/pagination.ts";
import { kb } from "../nen/units.ts";
import {
  completeRequest,
  createRequest,
  CreateRequestInput,
  exportSubject,
  extendRequest,
  listRequestsPage,
  rejectRequest,
  respondRequest,
  startRequest,
  type PrivacyActor,
} from "./index.ts";
import { t } from "../i18n/index.ts";
import { phoneRe } from "../inquiry/schema.pure.ts";
import { setGeoConsent } from "./consent.ts";
import { rectifySubject } from "./rectify.ts";
import { SELF_DELETE_CONFIRM } from "./self-delete.pure.ts";
import { deleteOwnAccount } from "./self-service.ts";
import { parseUuid } from "../nen/uuid.ts";

export const STATUSES = ["received", "in_progress", "done", "rejected"] as const;
export const ACTIONS = ["start", "respond", "extend", "complete", "reject"] as const;
type Action = (typeof ACTIONS)[number];

const guard = (ctx: ActorRequestContext) =>
  authorize(ctx, "privacy.manage", { companyId: ctx.actor.companyId }, { type: "data_subject_request" });

const actorOf = (ctx: ActorRequestContext): PrivacyActor => ({
  userId: ctx.actor.userId,
  companyId: ctx.actor.companyId,
  requestId: ctx.requestId,
});

export const getRequests = withActor(async (ctx) => {
  await guard(ctx);
  const q = new URL(ctx.req.url).searchParams;
  const status = q.get("status");
  if (status !== null && !(STATUSES as readonly string[]).includes(status))
    throw new AppError("VALIDATION", 400, t("err.privacy.statusKhongHopLe"));
  const page = await listRequestsPage(getPool(), ctx.actor.companyId, {
    status: (status as (typeof STATUSES)[number] | null) ?? undefined,
    overdueOnly: q.get("overdue") === "1",
    page: parsePage(q),
  });
  return json(page);
});

export const postRequest = withActor(
  async (ctx) => {
    await guard(ctx);
    const input = CreateRequestInput.parse(await readJson(ctx.req));
    const row = await withTx((tx) => createRequest(tx, actorOf(ctx), input));
    return json({ request: row }, 201);
  },
  { idempotent: true },
);

function idAndAction(req: Request): { id: string; action: string } {
  const parts = new URL(req.url).pathname.split("/");
  const action = parts.pop() ?? "";
  const id = parseUuid(parts.pop());
  if (id === null) throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThay"));
  return { id, action };
}

export const ActionBody = z.object({ reason: z.string().trim().max(1000).nullish() });

export const postRequestAction = withActor(
  async (ctx) => {
    const { id, action } = idAndAction(ctx.req);
    if (!(ACTIONS as readonly string[]).includes(action as Action))
      throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThay"));
    await guard(ctx);
    const body = ActionBody.parse(await readJson(ctx.req));
    const actor = actorOf(ctx);
    const row = await withTx((tx) => {
      if (action === "start") return startRequest(tx, actor, id);
      if (action === "respond") return respondRequest(tx, actor, id);
      if (action === "complete") return completeRequest(tx, actor, id);
      if (action === "extend") return extendRequest(tx, actor, id, body.reason ?? "");
      if (!body.reason) throw new AppError("VALIDATION", 422, t("err.privacy.canNeuCanCuTuChoi2"));
      return rejectRequest(tx, actor, id, body.reason);
    });
    return json({ request: row });
  },
  { idempotent: true },
);

const blankToNull = (v: string | null | undefined) => (v === undefined || v === "" ? null : v);
/** Dữ liệu ĐÚNG của khách liên hệ/ứng viên: gửi đủ mọi trường (biểu mẫu nạp sẵn), không vá từng phần. */
export const RectifyBody = z.strictObject({
  version: z.int({ error: t("validation.admin.version") }).positive(t("validation.admin.version")),
  name: z
    .string({ error: t("validation.inquiry.name") })
    .trim()
    .min(1, t("validation.inquiry.name"))
    .max(120, t("err.shared.quaDai", { max: 120 })),
  email: z
    .email({ error: t("validation.inquiry.emailInvalid") })
    .max(254, t("err.shared.quaDai", { max: 254 }))
    .nullable(),
  phone: z
    .string({ error: t("validation.inquiry.phoneInvalid") })
    .trim()
    .regex(phoneRe, t("validation.inquiry.phoneInvalid"))
    .nullable(),
  /** Nhu cầu (liên hệ, tối đa 4000) hoặc thư ứng tuyển (ứng viên, tối đa 8000). */
  text: z
    .string({ error: t("err.shared.giaTriKhongHopLe") })
    .trim()
    .max(8000, t("err.shared.quaDai", { max: 8000 }))
    .nullable()
    .transform(blankToNull),
});

/** Sửa dữ liệu khách liên hệ/ứng viên của một yêu cầu chỉnh sửa đang mở. Phản hồi chỉ có tên trường (bản lưu idempotency không có PII). */
export const postRectify = withActor(
  async (ctx) => {
    const { id } = idAndAction(ctx.req);
    await guard(ctx);
    const { version, ...fields } = RectifyBody.parse(await readJson(ctx.req, kb(48)));
    const corrected = await withTx((tx) => rectifySubject(tx, actorOf(ctx), id, version, fields));
    return json({ corrected_fields: corrected });
  },
  { idempotent: true },
);

/**
 * Thân POST /api/app/me/delete — xuất ra cho hợp đồng OpenAPI. Thiếu/sai `confirm` → 400 trước khi kiểm mật khẩu. Nghiêm:
 * khoá lạ (vd id chủ thể/tài khoản) → 400 — chủ thể luôn lấy từ phiên.
 */
export const DeleteOwnAccountBody = z.strictObject({
  password: z.string().min(1).max(256),
  totp: z.string().trim().max(16).nullish(),
  confirm: z.literal(SELF_DELETE_CONFIRM, {
    error: t("err.privacy.confirmPhrase", { phrase: SELF_DELETE_CONFIRM }),
  }),
});

/**
 * Xoá tài khoản TỰ PHỤC VỤ (T-121, D-075): `account.delete_own` (chính nhân viên của phiên) → xác thực lại trong request
 * (mật khẩu + TOTP nếu đã bật; sai tính vào bộ đếm đăng nhập/TOTP) → tạo + hoàn tất yêu cầu xoá cho chính mình trong CÙNG
 * giao dịch với bước xác thực lại. Thành công: phiên đã bị thu hồi → xoá cookie + dữ liệu PWA như đăng xuất.
 */
export const postDeleteOwnAccount = withActor(
  async (ctx) => {
    const { actor } = ctx;
    await authorize(
      ctx,
      "account.delete_own",
      { companyId: actor.companyId, ownerEmployeeId: actor.employeeId },
      { type: "app_user", id: actor.userId },
    );
    const employeeId = actor.employeeId;
    if (employeeId === null) throw new AppError("FORBIDDEN", 403, t("err.shared.banKhongCoQuyenThucHien"));
    const body = DeleteOwnAccountBody.parse(await readJson(ctx.req, kb(4)));
    const row = await withReauth(
      getPool(),
      {
        userId: actor.userId,
        companyId: actor.companyId,
        ip: clientIp(ctx.req),
        userAgent: ctx.req.headers.get("user-agent"),
        requestId: ctx.requestId,
      },
      { password: body.password, totp: body.totp },
      (tx) => deleteOwnAccount(tx, actorOf(ctx), employeeId),
    );
    return json({ request: row }, 200, {
      "set-cookie": sessionCookie(null, 0),
      "clear-site-data": '"cache", "storage"',
    });
  },
  { idempotent: true },
);

/** `seen`: trạng thái màn hình đang hiện; server không dùng, chỉ để mỗi lần đổi là một thân (khoá Idempotency) khác. */
export const GeoConsentBody = z.object({ consent: z.boolean(), seen: z.string().max(40).optional() });

/** POST /api/app/me/geo-consent: cấp/rút đồng ý vị trí của CHÍNH người gọi (không có tham số chủ thể). */
export const postGeoConsent = withActor(
  async (ctx) => {
    const { consent } = GeoConsentBody.parse(await readJson(ctx.req, kb(1)));
    const { actor } = ctx;
    await withTx((tx) => setGeoConsent(tx, { ...actorOf(ctx), employeeId: actor.employeeId }, consent));
    return json({ ok: true });
  },
  { idempotent: true, rateLimit: EMPLOYEE_WRITE },
);

export const getRequestExport = withActor(async (ctx) => {
  const { id, action } = idAndAction(ctx.req);
  if (action !== "export") throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThay"));
  await guard(ctx);
  return json(await withTx((tx) => exportSubject(tx, actorOf(ctx), id)));
});
