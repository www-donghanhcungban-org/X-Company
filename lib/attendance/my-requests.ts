// Đơn của tôi (F-005): nhân viên xem số dư phép, trạng thái đơn nghỉ/OT/sửa công/công tác của CHÍNH MÌNH và huỷ đơn còn chờ duyệt.
// Mọi truy vấn lọc theo hồ sơ của actor. Lý do nghỉ (mã hoá lúc lưu) không đọc ra ở đây.
import { can, type Action, type ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import type { ApprovalType } from "./approvals.ts";
import { auditDecision } from "./scope.ts";
import type { TripKind } from "./trips.ts";

/** Loại đơn ở màn hình "Đơn của tôi"; giờ dự án có màn hình riêng (/app/gio-du-an). */
export const REQUEST_TYPES = ["leave", "ot", "adjustment", "trip"] as const satisfies readonly ApprovalType[];
export type MyRequestType = (typeof REQUEST_TYPES)[number];
export const REQUEST_STATUSES = ["pending", "approved", "rejected", "cancelled"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export interface MyRequest {
  type: MyRequestType;
  id: string;
  /** Tên loại nghỉ; null với OT/sửa công. */
  leave_type: string | null;
  /** Nghỉ: từ lúc; sửa công: giờ sự kiện muốn thêm hoặc huỷ; null với OT. */
  start_at: Date | null;
  /** Nghỉ: đến lúc. */
  end_at: Date | null;
  /** Ngày nghiệp vụ của đơn OT; ngày đầu của đơn công tác, làm từ xa. */
  business_date: string | null;
  /** Ngày cuối của đơn công tác, làm từ xa. */
  end_date: string | null;
  trip_kind: TripKind | null;
  /** Loại sự kiện (sửa công). */
  event_kind: string | null;
  /** Sửa công: thêm hay huỷ lần chấm; null với nghỉ/OT. */
  action: "add_event" | "void_event" | null;
  minutes: number | null;
  /** Đơn làm thêm còn chờ duyệt mà nhân viên chưa đồng ý: chưa duyệt được. */
  awaiting_consent: boolean;
  status: RequestStatus;
  /** Ghi chú của người duyệt (bắt buộc khi từ chối). */
  decision_note: string | null;
  created_at: Date;
}

/** Một trang đơn của tôi, mới gửi trước. */
export async function listMyRequests(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
): Promise<Page<MyRequest>> {
  if (!actor.employeeId) return toPage([], page);
  const { rows } = await db.query<MyRequest>(
    `SELECT 'leave' AS type, r.id, lt.name AS leave_type, r.start_at, r.end_at, NULL::date AS business_date, NULL::text AS event_kind,
            NULL::text AS action, r.minutes, false AS awaiting_consent, r.status, r.decision_note, r.created_at,
            NULL::date AS end_date, NULL::text AS trip_kind
       FROM leave_request r JOIN leave_type lt ON lt.id = r.leave_type_id WHERE r.employee_id = $1 AND r.company_id = $2
     UNION ALL
     SELECT 'ot', o.id, NULL, NULL, NULL, o.business_date, NULL, NULL, o.minutes,
            o.employee_consent_at IS NULL AND o.status = 'pending', o.status, o.decision_note, o.created_at, NULL, NULL
       FROM ot_request o WHERE o.employee_id = $1 AND o.company_id = $2
     UNION ALL
     SELECT 'adjustment', a.id, NULL, COALESCE(a.new_at, v.device_time), NULL, NULL, COALESCE(a.new_kind, v.kind), a.action, NULL, false, a.status,
            a.decision_note, a.created_at, NULL, NULL
       FROM attendance_adjustment a LEFT JOIN attendance_event v ON v.id = a.target_event_id
      WHERE a.employee_id = $1 AND a.company_id = $2
     UNION ALL
     SELECT 'trip', c.id, NULL, NULL, NULL, c.start_date, NULL, NULL, NULL, false, c.status, c.decision_note, c.created_at, c.end_date, c.kind
       FROM attendance_trip c WHERE c.employee_id = $1 AND c.company_id = $2
     ORDER BY created_at DESC, id LIMIT $3 OFFSET $4`,
    [actor.employeeId, actor.companyId, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

export interface MyBalance {
  leave_type_id: string;
  name: string;
  /** Tổng sổ (phút). */
  minutes: number;
  /** Phút trong đơn còn chờ duyệt (chưa trừ). */
  pending_minutes: number;
}

/** Số dư từng loại nghỉ có quản số dư: loại đang dùng, và loại đã ngừng mà còn số dư. */
export async function myBalances(db: Queryable, actor: ActorContext): Promise<MyBalance[]> {
  if (!actor.employeeId) return [];
  const { rows } = await db.query<{ id: string; name: string; minutes: string; pending: string }>(
    `SELECT * FROM (
       SELECT lt.id, lt.name, lt.active,
         COALESCE((SELECT sum(l.minutes) FROM leave_ledger l WHERE l.employee_id = $1 AND l.leave_type_id = lt.id), 0) AS minutes,
         COALESCE((SELECT sum(r.minutes) FROM leave_request r WHERE r.employee_id = $1 AND r.company_id = $2
           AND r.leave_type_id = lt.id AND r.status = 'pending'), 0) AS pending
       FROM leave_type lt WHERE lt.company_id = $2 AND lt.requires_balance) b
     WHERE b.active OR b.minutes <> 0 ORDER BY b.name, b.id LIMIT 100`,
    [actor.employeeId, actor.companyId],
  );
  return rows.map((r) => ({
    leave_type_id: r.id,
    name: r.name,
    minutes: Number(r.minutes),
    pending_minutes: Number(r.pending),
  }));
}

const OWN: Record<
  MyRequestType,
  { action: Action; objectType: string; select: string; cancel: string; audit: string }
> = {
  leave: {
    action: "leave.request",
    objectType: "leave_request",
    select:
      "SELECT status FROM leave_request WHERE company_id = $1 AND id = $2 AND employee_id = $3 FOR UPDATE",
    cancel: "UPDATE leave_request SET status = 'cancelled' WHERE id = $1",
    audit: "leave.cancel_own",
  },
  ot: {
    action: "ot.request",
    objectType: "ot_request",
    select: "SELECT status FROM ot_request WHERE company_id = $1 AND id = $2 AND employee_id = $3 FOR UPDATE",
    cancel: "UPDATE ot_request SET status = 'cancelled' WHERE id = $1",
    audit: "ot.cancel_own",
  },
  adjustment: {
    action: "adjustment.request_own",
    objectType: "attendance_adjustment",
    select:
      "SELECT status FROM attendance_adjustment WHERE company_id = $1 AND id = $2 AND employee_id = $3 FOR UPDATE",
    cancel: "UPDATE attendance_adjustment SET status = 'cancelled' WHERE id = $1",
    audit: "adjustment.cancel_own",
  },
  trip: {
    action: "trip.request",
    objectType: "attendance_trip",
    select:
      "SELECT status FROM attendance_trip WHERE company_id = $1 AND id = $2 AND employee_id = $3 FOR UPDATE",
    cancel: "UPDATE attendance_trip SET status = 'cancelled' WHERE id = $1",
    audit: "trip.cancel_own",
  },
};

/**
 * Huỷ đơn của chính mình khi còn chờ duyệt. Đơn người khác/không tồn tại → 404; đã xử lý → 409. Khoá dòng như hàm duyệt, nên huỷ và
 * duyệt cùng lúc chỉ một bên thắng. Đơn nghỉ đã duyệt phải do người duyệt huỷ (hoàn phép).
 */
export async function cancelMyRequest(
  tx: Queryable,
  actor: ActorContext,
  type: MyRequestType,
  id: string,
): Promise<void> {
  const own = OWN[type];
  if (
    !actor.employeeId ||
    !can(actor, own.action, { companyId: actor.companyId, ownerEmployeeId: actor.employeeId })
  )
    throw new AppError("NO_EMPLOYEE", 403, t("err.shared.taiKhoanKhongGanHoSo"));
  const { rows } = await tx.query<{ status: RequestStatus }>(own.select, [
    actor.companyId,
    id,
    actor.employeeId,
  ]);
  if (!rows[0]) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayDon"));
  if (rows[0].status !== "pending")
    throw new AppError("INVALID_STATE", 409, t("err.attendance.donDaDuocXuLy"));
  await tx.query(own.cancel, [id]);
  await auditDecision(tx, actor, own.audit, own.objectType, id, {
    before: { status: "pending" },
    after: { status: "cancelled" },
  });
}
