// Xác minh lần chấm công (S-AT-63): người có `attendance.approve` trên nhân viên chấp nhận hoặc bác một sự kiện `needs_review`.
// Thứ tự khoá: nhân viên (`att:`) → kỳ công → dòng sự kiện → audit, khớp recordEvent và decideAdjustment.
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { BUSINESS_TZ, localDate } from "../nen/time.ts";
import { secondsToMs } from "../nen/units.ts";
import { clockBlocked, closedTo, type LockReach } from "./approval-blocks.ts";
import type { EventKind } from "./compute.ts";
import { findAssignment } from "./events.ts";
import { guardPeriodChange } from "./period.ts";
import { policyAt } from "./policy.ts";
import { actionScope, auditDecision, employeeResource, requireNotSelf, requireOn } from "./scope.ts";
import { lockEmployees } from "./shifts.ts";

export interface ReviewItem {
  id: string;
  employeeName: string;
  kind: EventKind;
  deviceTime: Date;
  receivedAt: Date;
  /** Mã lý do nối bằng dấu phẩy; đổi ra chữ bằng `reviewReasonText`. */
  reason: string;
  /**
   * Kỳ công đã khoá mà người xem không có quyền quản lý: `own` = ngày của chính lần chấm (không chấp nhận, không bác được);
   * `adjacent` = chỉ ca liền kề bị đổi số khi chấp nhận (vẫn bác được); null = làm được cả hai.
   */
  lockedToMe: LockReach | null;
}

/** Lần chấm chờ xác minh của nhân viên trong phạm vi (phòng ban ở ngày công, cùng ngày xét với `reviewEvent`), cũ nhất trước; không gồm của mình. */
export async function listReviews(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
): Promise<Page<ReviewItem>> {
  const s = actionScope(actor, "attendance.approve");
  const { rows } = await db.query<{
    id: string;
    employee_id: string;
    full_name: string;
    kind: EventKind;
    device_time: Date;
    device: string | null;
    server_received_at: Date;
    review_reason: string;
  }>(
    `SELECT v.id, v.employee_id, e.full_name, v.kind, v.device_time, v.device, v.server_received_at, v.review_reason
     FROM attendance_event v JOIN employee e ON e.id = v.employee_id
     LEFT JOIN shift_assignment a ON a.id = v.shift_assignment_id AND a.company_id = v.company_id
     LEFT JOIN employment_history h ON h.employee_id = v.employee_id
       AND h.valid_from <= COALESCE(a.business_date, (v.device_time AT TIME ZONE $2)::date)
       AND (h.valid_to IS NULL OR h.valid_to > COALESCE(a.business_date, (v.device_time AT TIME ZONE $2)::date))
     LEFT JOIN department d ON d.id = h.department_id
     WHERE v.company_id = $1 AND v.status = 'needs_review' AND v.voided_by_adjustment_id IS NULL
       AND v.employee_id IS DISTINCT FROM $3::uuid
       AND ($4 OR d.id = ANY($5::uuid[]) OR d.branch_id = ANY($6::uuid[]))
     ORDER BY v.device_time, v.id LIMIT $7 OFFSET $8`,
    [
      actor.companyId,
      BUSINESS_TZ,
      actor.employeeId,
      s.company,
      s.departmentIds,
      s.branchIds,
      fetchLimit(page),
      page.offset,
    ],
  );
  const closed = await closedTo(db, actor);
  const items: ReviewItem[] = [];
  for (const r of rows)
    items.push({
      id: r.id,
      employeeName: r.full_name,
      kind: r.kind,
      deviceTime: r.device_time,
      receivedAt: r.server_received_at,
      reason: r.review_reason,
      lockedToMe: await clockBlocked(
        db,
        closed,
        { companyId: actor.companyId, employeeId: r.employee_id, kind: r.kind, at: r.device_time },
        { eventId: r.id, device: r.device },
        async () => ({ kind: r.kind, at: r.device_time, device: r.device }),
      ),
    });
  return toPage(items, page);
}

/**
 * Chấp nhận (tính vào công) hoặc bác (không tính, giữ lý do để điều tra). Ngày thuộc kỳ đã khoá → chỉ `period.manage`; chấp nhận thì
 * phát hành phiên bản mới của mọi kỳ đã khoá bị đổi số. Bác không đổi số nào nên không phát hành.
 */
export async function reviewEvent(
  tx: Queryable,
  actor: ActorContext,
  id: string,
  decision: "accept" | "reject",
  note: string,
): Promise<void> {
  // Chủ, loại, giờ và thiết bị của sự kiện gốc không đổi được (trigger ở DB) nên đọc trước khi khoá là đủ để xét quyền và kỳ.
  const { rows } = await tx.query<{
    employee_id: string;
    kind: EventKind;
    device_time: Date;
    device: string | null;
    business_date: string;
  }>(
    `SELECT v.employee_id, v.kind, v.device_time, v.device,
            COALESCE(a.business_date, (v.device_time AT TIME ZONE $3)::date) AS business_date
       FROM attendance_event v LEFT JOIN shift_assignment a ON a.id = v.shift_assignment_id AND a.company_id = v.company_id
      WHERE v.company_id = $1 AND v.id = $2`,
    [actor.companyId, id, BUSINESS_TZ],
  );
  const e = rows[0];
  if (!e) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayLanCham"));
  const res = await employeeResource(tx, actor.companyId, e.employee_id, e.business_date);
  await requireOn(tx, actor, "attendance.approve", res, { type: "attendance_event", id });
  requireNotSelf(actor, null, e.employee_id);
  if (note.trim() === "") throw new AppError("VALIDATION", 422, t("err.attendance.xacMinhCanLyDo"));

  await lockEmployees(tx, [e.employee_id]);
  const mark = { eventId: id, device: e.device };
  const a = await findAssignment(tx, actor.companyId, e.employee_id, e.device_time, e.kind, mark);
  const guard = await guardPeriodChange(
    tx,
    actor,
    e.employee_id,
    a?.business_date ?? localDate(e.device_time),
    t("msg.attendance.reviewPeriodRef", { id }),
    decision === "accept" ? a?.groupDates : [],
  );
  const cur = await tx.query<{ status: string; review_reason: string | null; voided: boolean }>(
    `SELECT status, review_reason, voided_by_adjustment_id IS NOT NULL AS voided FROM attendance_event
     WHERE id = $1 FOR UPDATE`,
    [id],
  );
  const now = cur.rows[0]!;
  if (now.status !== "needs_review" || now.voided)
    throw new AppError("INVALID_STATE", 409, t("err.attendance.lanChamDaDuocXuLy"));
  if (decision === "accept") {
    const { futureToleranceSec } = await policyAt(tx, actor.companyId, new Date());
    if (e.device_time.getTime() > Date.now() + secondsToMs(futureToleranceSec))
      throw new AppError("VALIDATION", 422, t("err.attendance.khongNhanGioTuongLai"));
  }
  const status = decision === "accept" ? "accepted" : "rejected";
  await tx.query("UPDATE attendance_event SET status = $2, review_reason = $3 WHERE id = $1", [
    id,
    status,
    decision === "accept" ? null : now.review_reason,
  ]);
  if (decision === "accept") await guard.finish();
  await auditDecision(tx, actor, "attendance.review", "attendance_event", id, {
    before: { status: now.status, reviewReason: now.review_reason },
    after: { status },
    reason: note,
  });
}
