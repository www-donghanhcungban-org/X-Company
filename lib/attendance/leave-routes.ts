// Route nghỉ phép: POST /api/app/leave-types[/:id], POST /api/app/leave-ledger, GET /api/app/me/requests,
// POST /api/app/me/requests/:type/:id/cancel, POST /api/app/leave-requests/:id/cancel (huỷ đơn đã duyệt).
import { z } from "zod";
import { getPool, withTx } from "../db/index.ts";
import {
  EMPLOYEE_WRITE,
  json,
  readJson,
  withActor,
  type GuardOptions,
  type RateLimit,
} from "../http/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { parsePage } from "../nen/pagination.ts";
import { createLeaveType, LEDGER_MAX_EMPLOYEES, postLedgerBatch, updateLeaveType } from "./leave-admin.ts";
import { cancelApprovedLeave } from "./leave.ts";
import { cancelMyRequest, listMyRequests, myBalances, REQUEST_TYPES } from "./my-requests.ts";
import { CodeField, NameField, pathId, VersionField } from "./shift-routes.ts";
import { uuidField } from "../nen/uuid.ts";

const IDEMPOTENT: GuardOptions = { idempotent: true };
/** Mỗi lần ghi sổ phép tới hàng trăm người. */
const LEDGER: RateLimit = { bucket: "leave.ledger", max: 30, windowSec: 60 };
const flag = z.boolean({ error: t("err.shared.thieuLuaChon") });

export const LeaveTypeBody = z.object({
  code: CodeField,
  name: NameField,
  paid: flag,
  requires_balance: flag,
});
export const LeaveTypeUpdateBody = z.object({
  version: VersionField,
  name: NameField,
  paid: flag,
  requires_balance: flag,
  active: flag,
});

/** Trần số phút mỗi bút toán: một năm lịch — chặn gõ thừa số 0, không phải quy tắc phép. */
const LEDGER_MAX_MINUTES = 366 * 24 * 60;
const soPhut = t("err.attendance.soPhutButToan", { max: LEDGER_MAX_MINUTES });
export const LeaveLedgerBody = z.object({
  employee_ids: z
    .array(uuidField(t("err.shared.chonNhanVien")), { error: t("err.shared.chonNhanVien") })
    .min(1, t("err.shared.chonNhanVien"))
    .max(LEDGER_MAX_EMPLOYEES, t("err.shared.quaNhieuNhanVien", { max: LEDGER_MAX_EMPLOYEES })),
  leave_type_id: uuidField(t("err.attendance.loaiPhepKhongTonTai")),
  entry_type: z.enum(["accrual", "adjustment"], t("err.attendance.chonLoaiButToan")),
  /** Dương = cộng, âm = trừ (chỉ với điều chỉnh). */
  minutes: z
    .number({ error: soPhut })
    .int(soPhut)
    .min(-LEDGER_MAX_MINUTES, soPhut)
    .max(LEDGER_MAX_MINUTES, soPhut)
    .refine((n) => n !== 0, soPhut),
  reason: z
    .string({ error: t("err.attendance.dieuChinhCanLyDo") })
    .trim()
    .min(1, t("err.attendance.dieuChinhCanLyDo"))
    .max(500, t("err.attendance.lyDoQuaDai", { max: 500 })),
});

export const LeaveCancelBody = z.strictObject({
  reason: z
    .string({ error: t("err.attendance.huyCanLyDo") })
    .trim()
    .min(1, t("err.attendance.huyCanLyDo"))
    .max(500, t("err.attendance.lyDoQuaDai", { max: 500 })),
});

export const postLeaveType = withActor(async (ctx) => {
  const b = LeaveTypeBody.parse(await readJson(ctx.req));
  const id = await withTx((tx) =>
    createLeaveType(tx, ctx.actor, {
      code: b.code,
      name: b.name,
      paid: b.paid,
      requiresBalance: b.requires_balance,
    }),
  );
  return json({ id }, 201);
}, IDEMPOTENT);

export const postLeaveTypeUpdate = withActor(async (ctx) => {
  const id = pathId(ctx.req, 1);
  const b = LeaveTypeUpdateBody.parse(await readJson(ctx.req));
  const version = await withTx((tx) =>
    updateLeaveType(tx, ctx.actor, id, b.version, {
      name: b.name,
      paid: b.paid,
      requiresBalance: b.requires_balance,
      active: b.active,
    }),
  );
  return json({ id, version });
}, IDEMPOTENT);

export const postLeaveLedger = withActor(
  async (ctx) => {
    const b = LeaveLedgerBody.parse(await readJson(ctx.req));
    const posted = await withTx((tx) =>
      postLedgerBatch(tx, ctx.actor, {
        employeeIds: b.employee_ids,
        leaveTypeId: b.leave_type_id,
        entryType: b.entry_type,
        minutes: b.minutes,
        reason: b.reason,
      }),
    );
    return json({ posted }, 201);
  },
  { ...IDEMPOTENT, rateLimit: LEDGER },
);

export const postCancelApprovedLeave = withActor(async (ctx) => {
  const id = pathId(ctx.req, 2);
  const b = LeaveCancelBody.parse(await readJson(ctx.req));
  await withTx((tx) => cancelApprovedLeave(tx, ctx.actor, id, b.reason));
  return json({ ok: true });
}, IDEMPOTENT);

export const getMyRequests = withActor(async (ctx) => {
  const page = parsePage(new URL(ctx.req.url).searchParams);
  const [p, balances] = await Promise.all([
    listMyRequests(getPool(), ctx.actor, page),
    myBalances(getPool(), ctx.actor),
  ]);
  return json({ ...p, balances });
});

export const postCancelMyRequest = withActor(
  async (ctx) => {
    const id = pathId(ctx.req, 2);
    const raw = new URL(ctx.req.url).pathname.split("/").at(-3);
    const type = REQUEST_TYPES.find((x) => x === raw);
    if (type === undefined) throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThay"));
    await withTx((tx) => cancelMyRequest(tx, ctx.actor, type, id));
    return json({ ok: true });
  },
  { ...IDEMPOTENT, rateLimit: EMPLOYEE_WRITE },
);
