// Đơn công tác, làm từ xa (S-AT-65, S-AT-66). Đơn đã duyệt không đổi số công: nó chỉ làm lần chấm trong các ngày đó không bị nghi sai
// địa điểm hay thiếu bằng chứng vị trí. Thứ tự khoá: nhân viên (`att:`) → kỳ công → đơn → audit.
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { localDate } from "../nen/time.ts";
import { MS_PER_DAY } from "../nen/units.ts";
import {
  auditDecision,
  employeeResource,
  notifyDecision,
  requireNotSelf,
  requireOn,
  requirePendingRoom,
} from "./scope.ts";
import { lockEmployees } from "./shifts.ts";

export const TRIP_KINDS = ["business_trip", "remote"] as const;
export type TripKind = (typeof TRIP_KINDS)[number];
/** Số ngày tối đa của một đơn, tính cả ngày đầu và ngày cuối (cùng số với CHECK ở migration 0052). */
export const TRIP_MAX_DAYS = 31;

const invalid = (message: string) => new AppError("VALIDATION", 422, message);
const overlap = () => new AppError("TRIP_OVERLAP", 409, t("err.attendance.donCongTacChongNgay"));

export interface TripInput {
  /** Bỏ trống = chính mình; người khác → cần `attendance.approve` trên người đó. */
  employeeId?: string;
  kind: TripKind;
  startDate: string;
  endDate: string;
  reason: string;
  responsibleEmployeeId: string;
}

export async function requestTrip(tx: Queryable, actor: ActorContext, r: TripInput): Promise<string> {
  const employeeId = r.employeeId ?? actor.employeeId;
  if (!employeeId) throw new AppError("NO_EMPLOYEE", 403, t("err.shared.taiKhoanKhongGanHoSo"));
  const res = await employeeResource(tx, actor.companyId, employeeId);
  await requireOn(tx, actor, employeeId === actor.employeeId ? "trip.request" : "attendance.approve", res, {
    type: "employee",
    id: employeeId,
  });
  await requirePendingRoom(tx, actor.companyId, employeeId);
  const span = (Date.parse(r.endDate) - Date.parse(r.startDate)) / MS_PER_DAY;
  if (!(span >= 0)) throw invalid(t("err.attendance.khoangNgayNguoc"));
  if (span >= TRIP_MAX_DAYS) throw invalid(t("err.attendance.khoangNgayQuaDai", { max: TRIP_MAX_DAYS }));
  if (r.reason.trim() === "") throw invalid(t("err.attendance.congTacCanLyDo"));
  if (r.responsibleEmployeeId === employeeId) throw invalid(t("err.attendance.phuTrachLaChinhMinh"));
  const responsible = await tx.query(
    "SELECT 1 FROM employee WHERE company_id = $1 AND id = $2 AND (terminated_on IS NULL OR terminated_on > $3::date)",
    [actor.companyId, r.responsibleEmployeeId, localDate(new Date())],
  );
  if (responsible.rows.length === 0) throw invalid(t("err.attendance.phuTrachKhongHopLe"));

  await lockEmployees(tx, [employeeId]);
  // FOR SHARE: kỳ ĐANG khoá thì chờ xong rồi mới đọc trạng thái.
  const periods = await tx.query<{ code: string; status: string }>(
    `SELECT code, status FROM attendance_period
     WHERE company_id = $1 AND start_date <= $3::date AND end_date >= $2::date ORDER BY start_date FOR SHARE`,
    [actor.companyId, r.startDate, r.endDate],
  );
  const locked = periods.rows.find((p) => p.status === "locked");
  if (locked)
    throw new AppError("PERIOD_LOCKED", 422, t("err.attendance.congTacKyDaKhoa", { code: locked.code }));
  const clash = await tx.query(
    `SELECT 1 FROM attendance_trip WHERE employee_id = $1 AND status IN ('pending', 'approved')
       AND start_date <= $3::date AND end_date >= $2::date LIMIT 1`,
    [employeeId, r.startDate, r.endDate],
  );
  if (clash.rows.length > 0) throw overlap();
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO attendance_trip (company_id, employee_id, kind, start_date, end_date, reason, responsible_employee_id, created_by_user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [
      actor.companyId,
      employeeId,
      r.kind,
      r.startDate,
      r.endDate,
      r.reason,
      r.responsibleEmployeeId,
      actor.userId,
    ],
  );
  const id = rows[0]!.id;
  // Lý do là văn bản tự do, nằm ở đơn (xoá được theo thời hạn giữ); audit là sổ chỉ thêm nên không chép.
  const { kind, startDate, endDate, responsibleEmployeeId } = r;
  await auditDecision(tx, actor, "trip.request", "attendance_trip", id, {
    after: { employeeId, kind, startDate, endDate, responsibleEmployeeId },
  });
  return id;
}

export async function decideTrip(
  tx: Queryable,
  actor: ActorContext,
  id: string,
  decision: "approve" | "reject",
  note?: string | null,
): Promise<void> {
  const { rows } = await tx.query<{ employee_id: string; created_by_user_id: string; status: string }>(
    "SELECT employee_id, created_by_user_id, status FROM attendance_trip WHERE company_id = $1 AND id = $2 FOR UPDATE",
    [actor.companyId, id],
  );
  const trip = rows[0];
  if (!trip) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayDon"));
  const res = await employeeResource(tx, actor.companyId, trip.employee_id);
  await requireOn(tx, actor, "attendance.approve", res, { type: "attendance_trip", id });
  requireNotSelf(actor, trip.created_by_user_id, trip.employee_id);
  if (trip.status !== "pending") throw new AppError("INVALID_STATE", 409, t("err.attendance.donDaDuocXuLy"));
  if (decision === "reject" && !note?.trim()) throw invalid(t("err.shared.tuChoiCanLyDo"));
  await tx.query(
    `UPDATE attendance_trip SET status = $2, decided_by_user_id = $3, decided_at = clock_timestamp(), decision_note = $4 WHERE id = $1`,
    [id, decision === "approve" ? "approved" : "rejected", actor.userId, note ?? null],
  );
  await notifyDecision(tx, actor, "trip", id, trip.employee_id, decision);
  await auditDecision(tx, actor, `trip.${decision}`, "attendance_trip", id, { reason: note ?? null });
}

/** Ngày nghiệp vụ nằm trong đơn ĐÃ duyệt trước lúc máy chủ nhận lần chấm (`receivedAt`); duyệt sau thì không hồi tố. */
export async function onApprovedTrip(
  db: Queryable,
  employeeId: string,
  businessDate: string,
  receivedAt: Date,
): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM attendance_trip WHERE employee_id = $1 AND status = 'approved' AND decided_at < $3
       AND $2::date BETWEEN start_date AND end_date LIMIT 1`,
    [employeeId, businessDate, receivedAt],
  );
  return rows.length > 0;
}

/**
 * Người phụ trách gợi ý cho đơn của chính mình: quản lý trực tiếp, người cùng phòng ban hoặc phòng ban cấp trên, đang làm việc. Nhân viên
 * thường không xem được danh bạ cả công ty nên không liệt kê rộng hơn.
 */
export async function tripResponsibles(
  db: Queryable,
  actor: ActorContext,
): Promise<{ id: string; code: string; fullName: string }[]> {
  if (!actor.employeeId) return [];
  const { rows } = await db.query<{ id: string; code: string; full_name: string }>(
    `WITH RECURSIVE me AS (
       SELECT department_id, manager_employee_id FROM employment_history
        WHERE company_id = $1 AND employee_id = $2 AND valid_from <= $3::date AND (valid_to IS NULL OR valid_to > $3::date)
     ), up AS (
       SELECT d.id, d.parent_id FROM department d JOIN me ON me.department_id = d.id
       UNION SELECT d.id, d.parent_id FROM department d JOIN up ON up.parent_id = d.id
     )
     SELECT e.id, e.code, e.full_name FROM employee e
     WHERE e.company_id = $1 AND e.id <> $2 AND (e.terminated_on IS NULL OR e.terminated_on > $3::date)
       AND (e.id IN (SELECT manager_employee_id FROM me)
         OR EXISTS (SELECT 1 FROM employment_history h JOIN up ON up.id = h.department_id
              WHERE h.employee_id = e.id AND h.valid_from <= $3::date AND (h.valid_to IS NULL OR h.valid_to > $3::date)))
     ORDER BY e.id IN (SELECT manager_employee_id FROM me WHERE manager_employee_id IS NOT NULL) DESC, e.code, e.id LIMIT 200`,
    [actor.companyId, actor.employeeId, localDate(new Date())],
  );
  return rows.map((r) => ({ id: r.id, code: r.code, fullName: r.full_name }));
}
