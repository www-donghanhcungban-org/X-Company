// Route đơn từ + phê duyệt: GET /api/app/approvals, POST /api/app/approvals/:type/:id/:decision,
// POST /api/app/leave-requests, POST /api/app/ot-requests[/:id/consent], POST /api/app/adjustments, POST /api/app/trip-requests.
import { z } from "zod";
import * as mini from "zod/mini";
import { getPool, withTx } from "../db/index.ts";
import {
  EMPLOYEE_WRITE,
  json,
  readJson,
  withActor,
  type GuardOptions,
  type RateLimit,
} from "../http/index.ts";
import { AppError } from "../nen/app-error.ts";
import { parsePage } from "../nen/pagination.ts";
import { APPROVAL_TYPES, decide, pendingApprovalsPage, type ApprovalType } from "./approvals.ts";
import { requestLeave } from "./leave.ts";
import { giveOtConsent, requestOt } from "./ot.ts";
import { requestAdjustment } from "./period.ts";
import { AdjustmentInput, LeaveInput, OtInput } from "./request-schema.pure.ts";
import { pathId } from "./shift-routes.ts";
import { requestTrip, TRIP_KINDS } from "./trips.ts";
import { dateField } from "../nen/date-field.ts";
import { t } from "../i18n/index.ts";
import { parseUuid, uuidField } from "../nen/uuid.ts";

/** POST ghi nghiệp vụ: bắt buộc Idempotency-Key (ARC-INT-001, BE-API-008). */
const IDEMPOTENT: GuardOptions = { idempotent: true };

/** Duyệt lần lượt cả hộp đơn là việc thường ngày nên rộng hơn các route ghi khác. */
const DECISION: RateLimit = { bucket: "approvals.decide", max: 120, windowSec: 60 };

/** Thân POST /api/app/approvals/:type/:id/:decision — xuất ra cho hợp đồng OpenAPI. */
export const DecisionBody = z.object({ note: z.string().max(1000).nullish() });

// Trường chỉ server dùng khai ở đây, không ở request-schema.pure.ts, để không vào JS trình duyệt.

/** Nhân viên được tạo hộ đơn; bỏ trống = chính mình. Khác chính mình → cần `attendance.approve` trên người đó. */
const onBehalf = { employee_id: mini.nullish(uuidField(t("err.attendance.khongTimThayNhanVien"))) };
/** Thân POST /api/app/leave-requests. */
export const LeaveRequestBody = mini.extend(LeaveInput, onBehalf);
/** Thân POST /api/app/adjustments. */
export const AdjustmentBody = mini.extend(AdjustmentInput, onBehalf);
/** Thân POST /api/app/ot-requests: thêm căn cứ vượt hạn mức. */
export const OtRequestBody = mini.extend(OtInput, {
  ...onBehalf,
  exception_basis: mini.nullish(
    mini.string().check(mini.trim(), mini.maxLength(1000, t("err.attendance.lyDoQuaDai", { max: 1000 }))),
  ),
});

export const getApprovals = withActor(async (ctx) =>
  json(await pendingApprovalsPage(getPool(), ctx.actor, parsePage(new URL(ctx.req.url).searchParams))),
);

export const postDecision = withActor(
  async (ctx) => {
    const parts = new URL(ctx.req.url).pathname.split("/");
    const decision = parts.pop();
    const id = parseUuid(parts.pop());
    const type = parts.pop() as ApprovalType;
    if (id === null || !["approve", "reject"].includes(decision ?? "") || !APPROVAL_TYPES.includes(type))
      throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThay"));
    const b = DecisionBody.parse(await readJson(ctx.req));
    await withTx((tx) => decide(tx, ctx.actor, type, id, decision as "approve" | "reject", b.note));
    return json({ ok: true });
  },
  { ...IDEMPOTENT, rateLimit: DECISION },
);

export const postLeave = withActor(
  async (ctx) => {
    const b = LeaveRequestBody.parse(await readJson(ctx.req));
    const id = await withTx((tx) =>
      requestLeave(tx, ctx.actor, {
        employeeId: b.employee_id ?? undefined,
        leaveTypeId: b.leave_type_id,
        startAt: new Date(b.start_at),
        endAt: new Date(b.end_at),
        minutes: b.minutes,
        reason: b.reason,
      }),
    );
    return json({ id }, 201);
  },
  { ...IDEMPOTENT, rateLimit: EMPLOYEE_WRITE },
);

export const postOt = withActor(
  async (ctx) => {
    const b = OtRequestBody.parse(await readJson(ctx.req));
    const id = await withTx((tx) =>
      requestOt(tx, ctx.actor, {
        employeeId: b.employee_id ?? undefined,
        businessDate: b.business_date,
        minutes: b.minutes,
        reason: b.reason,
        consent: b.consent,
        exceptionBasis: b.exception_basis,
      }),
    );
    return json({ id }, 201);
  },
  { ...IDEMPOTENT, rateLimit: EMPLOYEE_WRITE },
);

export const postOtConsent = withActor(
  async (ctx) => {
    const id = pathId(ctx.req, 2);
    await withTx((tx) => giveOtConsent(tx, ctx.actor, id));
    return json({ ok: true });
  },
  { ...IDEMPOTENT, rateLimit: EMPLOYEE_WRITE },
);

export const postAdjustment = withActor(
  async (ctx) => {
    const b = AdjustmentBody.parse(await readJson(ctx.req));
    const employeeId = b.employee_id ?? ctx.actor.employeeId;
    if (!employeeId) throw new AppError("NO_EMPLOYEE", 403, t("err.shared.taiKhoanKhongGanHoSo"));
    const id = await withTx((tx) =>
      requestAdjustment(tx, ctx.actor, {
        employeeId,
        action: b.action,
        targetEventId: b.target_event_id,
        newKind: b.new_kind,
        newAt: b.new_at ? new Date(b.new_at) : undefined,
        reason: b.reason,
      }),
    );
    return json({ id }, 201);
  },
  { ...IDEMPOTENT, rateLimit: EMPLOYEE_WRITE },
);

/** Thân POST /api/app/trip-requests. */
export const TripBody = z.object({
  employee_id: uuidField(t("err.attendance.khongTimThayNhanVien")).nullish(),
  kind: z.enum(TRIP_KINDS),
  start_date: dateField(t("err.shared.ngayKhongHopLe")),
  end_date: dateField(t("err.shared.ngayKhongHopLe")),
  responsible_employee_id: uuidField(t("err.attendance.phuTrachKhongHopLe")),
  reason: z
    .string(t("err.attendance.congTacCanLyDo"))
    .trim()
    .min(1, t("err.attendance.congTacCanLyDo"))
    .max(1000, t("err.attendance.lyDoQuaDai", { max: 1000 })),
});

export const postTrip = withActor(
  async (ctx) => {
    const b = TripBody.parse(await readJson(ctx.req));
    const id = await withTx((tx) =>
      requestTrip(tx, ctx.actor, {
        employeeId: b.employee_id ?? undefined,
        kind: b.kind,
        startDate: b.start_date,
        endDate: b.end_date,
        reason: b.reason,
        responsibleEmployeeId: b.responsible_employee_id,
      }),
    );
    return json({ id }, 201);
  },
  { ...IDEMPOTENT, rateLimit: EMPLOYEE_WRITE },
);
