// Làm thêm giờ (F-005, AT07): đơn OT, đồng ý của người lao động ghi riêng (BLLĐ Điều 107), hạn mức ngày/tháng/năm
// kiểm ĐỒNG THỜI theo ot_policy có hiệu lực; vượt cần căn cứ + quyền attendance.ot_exception. Không tự duyệt.
import type { ActorContext } from "../authz/index.ts";
import { can } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { LABOR_RULES_V1, otDayCapMinutes } from "./labor-rules.ts";
import { guardPeriodChange } from "./period.ts";
import {
  auditDecision,
  employeeResource,
  notifyDecision,
  requireNotSelf,
  requireOn,
  requirePendingRoom,
} from "./scope.ts";
import { t } from "../i18n/index.ts";

export interface OtPolicy {
  id: string | null;
  maxOtDay: number;
  maxTotalDay: number;
  maxMonth: number;
  maxYear: number;
}

/** Mặc định theo luật (D-031): lấy từ labor-rules.ts để một nguồn; HR đổi bằng bản ghi ot_policy có ngày hiệu lực. */
export const DEFAULT_OT_POLICY: OtPolicy = {
  id: null,
  maxOtDay: otDayCapMinutes(LABOR_RULES_V1, LABOR_RULES_V1.normalMinutesDay),
  maxTotalDay: LABOR_RULES_V1.totalMaxMinutesDay,
  maxMonth: LABOR_RULES_V1.otMaxMinutesMonth,
  maxYear: LABOR_RULES_V1.otMaxMinutesYear,
};

/** Hạn mức theo ngày của công ty; đọc một lần cho nhiều ngày. */
export async function otPolicies(db: Queryable, companyId: string): Promise<(date: string) => OtPolicy> {
  const { rows } = await db.query<{
    id: string;
    valid_from: string;
    max_ot_day_minutes: number;
    max_total_day_minutes: number;
    max_month_minutes: number;
    max_year_minutes: number;
  }>("SELECT * FROM ot_policy WHERE company_id = $1 ORDER BY valid_from DESC", [companyId]);
  return (date) => {
    const r = rows.find((x) => x.valid_from <= date);
    return r
      ? {
          id: r.id,
          maxOtDay: r.max_ot_day_minutes,
          maxTotalDay: r.max_total_day_minutes,
          maxMonth: r.max_month_minutes,
          maxYear: r.max_year_minutes,
        }
      : DEFAULT_OT_POLICY;
  };
}

export async function otPolicyAt(db: Queryable, companyId: string, date: string): Promise<OtPolicy> {
  return (await otPolicies(db, companyId))(date);
}

export interface LimitCheck {
  code: "OT_LIMIT_DAY" | "OT_LIMIT_TOTAL_DAY" | "OT_LIMIT_MONTH" | "OT_LIMIT_YEAR";
  limit: number;
  total: number;
}

export interface OtCase {
  employeeId: string;
  date: string;
  minutes: number;
  policy: OtPolicy;
  /** Đơn đang xét, không cộng chính nó. */
  requestId?: string | null;
}

/**
 * Với mỗi trường hợp: mọi hạn mức bị vượt nếu thêm `minutes` OT đã duyệt vào ngày `date` (kiểm đồng thời — không dừng ở cái đầu).
 * Một truy vấn cho cả lô; giờ theo ca = thời lượng ca được giao trong ngày nghiệp vụ − nghỉ.
 */
export async function checkOtLimitsFor(db: Queryable, cases: readonly OtCase[]): Promise<LimitCheck[][]> {
  if (cases.length === 0) return [];
  const { rows } = await db.query<{ day: string; month: string; year: string; scheduled: string }>(
    `SELECT o.day, o.month, o.year, w.scheduled
     FROM unnest($1::uuid[], $2::date[], $3::uuid[]) WITH ORDINALITY AS q(employee_id, date, request_id, n)
     CROSS JOIN LATERAL (
       SELECT COALESCE(sum(r.minutes) FILTER (WHERE r.business_date = q.date), 0) AS day,
              COALESCE(sum(r.minutes) FILTER (WHERE date_trunc('month', r.business_date) = date_trunc('month', q.date)), 0) AS month,
              COALESCE(sum(r.minutes) FILTER (WHERE date_trunc('year', r.business_date) = date_trunc('year', q.date)), 0) AS year
       FROM ot_request r WHERE r.employee_id = q.employee_id AND r.status = 'approved' AND r.id IS DISTINCT FROM q.request_id
     ) o
     CROSS JOIN LATERAL (
       SELECT COALESCE(sum(
         (EXTRACT(EPOCH FROM (CASE WHEN s.end_time > s.start_time THEN s.end_time - s.start_time
                                 ELSE s.end_time - s.start_time + interval '24 hours' END)) / 60)::int - s.break_minutes
       ), 0) AS scheduled
       FROM shift_assignment a JOIN shift_template s ON s.id = a.shift_template_id
       WHERE a.employee_id = q.employee_id AND a.business_date = q.date
     ) w
     ORDER BY q.n`,
    [cases.map((c) => c.employeeId), cases.map((c) => c.date), cases.map((c) => c.requestId ?? null)],
  );
  return cases.map(({ minutes, policy }, i) => {
    const r = rows[i]!;
    const day = Number(r.day) + minutes;
    const month = Number(r.month) + minutes;
    const year = Number(r.year) + minutes;
    const total = Number(r.scheduled) + day;
    const out: LimitCheck[] = [];
    if (day > policy.maxOtDay) out.push({ code: "OT_LIMIT_DAY", limit: policy.maxOtDay, total: day });
    if (total > policy.maxTotalDay)
      out.push({ code: "OT_LIMIT_TOTAL_DAY", limit: policy.maxTotalDay, total });
    if (month > policy.maxMonth) out.push({ code: "OT_LIMIT_MONTH", limit: policy.maxMonth, total: month });
    if (year > policy.maxYear) out.push({ code: "OT_LIMIT_YEAR", limit: policy.maxYear, total: year });
    return out;
  });
}

export async function checkOtLimits(
  db: Queryable,
  employeeId: string,
  date: string,
  minutes: number,
  policy: OtPolicy,
  requestId: string | null = null,
): Promise<LimitCheck[]> {
  return (await checkOtLimitsFor(db, [{ employeeId, date, minutes, policy, requestId }]))[0]!;
}

function limitError(v: LimitCheck[], message = t("err.attendance.vuotHanMucLamThemGio")): AppError {
  return new AppError(v[0]!.code, 422, message, { violations: v });
}

export async function requestOt(
  tx: Queryable,
  actor: ActorContext,
  r: {
    employeeId?: string;
    businessDate: string;
    minutes: number;
    reason: string;
    consent?: boolean;
    exceptionBasis?: string | null;
  },
): Promise<string> {
  const employeeId = r.employeeId ?? actor.employeeId;
  if (!employeeId) throw new AppError("NO_EMPLOYEE", 403, t("err.shared.taiKhoanKhongGanHoSo"));
  const self = employeeId === actor.employeeId;
  const res = await employeeResource(tx, actor.companyId, employeeId, r.businessDate);
  await requireOn(tx, actor, self ? "ot.request" : "attendance.approve", res, {
    type: "employee",
    id: employeeId,
  });
  await requirePendingRoom(tx, actor.companyId, employeeId);
  // Đồng ý làm thêm chỉ do chính người lao động đưa ra: tạo hộ thì đơn chờ người đó đồng ý.
  if (!self && r.consent) throw new AppError("VALIDATION", 422, t("err.attendance.khongDongYThay"));
  if (r.reason.trim() === "") throw new AppError("VALIDATION", 422, t("err.attendance.canLyDoLamThem"));
  // Căn cứ là văn bản tự do, nằm ở đơn (xoá được theo yêu cầu dữ liệu); audit chỉ ghi có hay không.
  const { exceptionBasis, ...audited } = r;
  const basis = exceptionBasis?.trim() ?? "";
  const policy = await otPolicyAt(tx, actor.companyId, r.businessDate);
  const v = await checkOtLimits(tx, employeeId, r.businessDate, r.minutes, policy);
  if (v.length > 0 && basis === "") throw limitError(v, t("err.attendance.vuotHanMucGuiCanCu"));
  const consentAt = r.consent ? new Date() : null;
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO ot_request (company_id, employee_id, business_date, minutes, reason, employee_consent_at, exception_basis,
       policy_id, created_by_user_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [
      actor.companyId,
      employeeId,
      r.businessDate,
      r.minutes,
      r.reason,
      consentAt,
      basis === "" ? null : basis,
      policy.id,
      actor.userId,
    ],
  );
  const id = rows[0]!.id;
  await auditDecision(tx, actor, "ot.request", "ot_request", id, {
    after: { ...audited, employeeId, violations: v, hasExceptionBasis: basis !== "" },
  });
  return id;
}

/** Người lao động đồng ý cho đơn làm thêm của CHÍNH MÌNH còn chờ duyệt; đơn người khác, đã đồng ý hoặc đã xử lý → 404. */
export async function giveOtConsent(tx: Queryable, actor: ActorContext, requestId: string): Promise<void> {
  if (
    !actor.employeeId ||
    !can(actor, "ot.request", { companyId: actor.companyId, ownerEmployeeId: actor.employeeId })
  )
    throw new AppError("NO_EMPLOYEE", 403, t("err.shared.taiKhoanKhongGanHoSo"));
  const r = await tx.query(
    `UPDATE ot_request SET employee_consent_at = now()
     WHERE company_id = $1 AND id = $2 AND employee_id = $3 AND status = 'pending' AND employee_consent_at IS NULL`,
    [actor.companyId, requestId, actor.employeeId],
  );
  if (r.rowCount === 0) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongCoDonChoDongY"));
  await auditDecision(tx, actor, "ot.consent", "ot_request", requestId);
}

export async function decideOt(
  tx: Queryable,
  actor: ActorContext,
  requestId: string,
  decision: "approve" | "reject",
  note?: string | null,
): Promise<void> {
  const { rows } = await tx.query<{
    employee_id: string;
    business_date: string;
    minutes: number;
    status: string;
    created_by_user_id: string;
    employee_consent_at: Date | null;
    exception_basis: string | null;
  }>("SELECT * FROM ot_request WHERE company_id = $1 AND id = $2 FOR UPDATE", [actor.companyId, requestId]);
  const req = rows[0];
  if (!req) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayDon"));
  const res = await employeeResource(tx, actor.companyId, req.employee_id, req.business_date);
  await requireOn(tx, actor, "attendance.approve", res, { type: "ot_request", id: requestId });
  requireNotSelf(actor, req.created_by_user_id, req.employee_id);
  if (req.status !== "pending") throw new AppError("INVALID_STATE", 409, t("err.attendance.donDaDuocXuLy"));
  if (decision === "approve") {
    if (!req.employee_consent_at)
      throw new AppError("OT_CONSENT_REQUIRED", 422, t("err.attendance.canSuDongYCuaNguoi"));
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('ot:' || $1, 0))", [req.employee_id]);
    const policy = await otPolicyAt(tx, actor.companyId, req.business_date);
    const v = await checkOtLimits(tx, req.employee_id, req.business_date, req.minutes, policy, requestId);
    if (v.length > 0) {
      if (!req.exception_basis?.trim()) throw limitError(v);
      if (!can(actor, "attendance.ot_exception", res))
        throw new AppError("FORBIDDEN", 403, t("err.attendance.vuotHanMucCanQuyenDuyet"), {
          action: "attendance.ot_exception",
          object: { type: "ot_request", id: requestId },
        });
    }
  } else if (!note?.trim()) throw new AppError("VALIDATION", 422, t("err.shared.tuChoiCanLyDo"));
  const guard =
    decision === "approve"
      ? await guardPeriodChange(tx, actor, req.employee_id, req.business_date, `OT ${requestId}`)
      : null;
  await tx.query(
    "UPDATE ot_request SET status = $2, decided_by_user_id = $3, decided_at = now(), decision_note = $4 WHERE id = $1",
    [requestId, decision === "approve" ? "approved" : "rejected", actor.userId, note ?? null],
  );
  await guard?.finish();
  await notifyDecision(tx, actor, "ot", requestId, req.employee_id, decision);
  await auditDecision(tx, actor, `ot.${decision}`, "ot_request", requestId, { reason: note ?? null });
}
