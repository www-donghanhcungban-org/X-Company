// Vì sao người xem chưa duyệt được một đơn trong hộp Phê duyệt (S-AT-62). Chỉ để giao diện không mời bấm nút chắc chắn bị từ chối;
// quyết định vẫn ở hàm duyệt (`decideOt`, `decideLeave`, `decideAdjustment`), nên luật ở đây phải khớp với chúng.
import { can, type ActorContext, type Resource } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { localDate } from "../nen/time.ts";
import { addDays, type EventKind } from "./compute.ts";
import {
  changesDates,
  findAssignment,
  manualEventDevice,
  type AssignedShift,
  type ClockChange,
  type EventMark,
} from "./events.ts";

/** Chờ người lao động đồng ý làm thêm · cần quyền duyệt vượt hạn mức · ngày thuộc kỳ công đã khoá. Từ chối thì luôn được. */
export type BlockedReason = "awaiting_consent" | "needs_ot_exception" | "locked_period";

export interface LockedRange {
  start_date: string;
  end_date: string;
}

/** Các kỳ đã khoá mà người xem không tự duyệt thay đổi được; người có `period.manage` → rỗng. */
export async function closedTo(db: Queryable, actor: ActorContext): Promise<LockedRange[]> {
  if (can(actor, "period.manage", { companyId: actor.companyId })) return [];
  const { rows } = await db.query<LockedRange>(
    "SELECT start_date, end_date FROM attendance_period WHERE company_id = $1 AND status = 'locked'",
    [actor.companyId],
  );
  return rows;
}

const within = (closed: readonly LockedRange[], date: string) =>
  closed.some((p) => date >= p.start_date && date <= p.end_date);

export function otBlocked(
  actor: ActorContext,
  scope: Resource,
  closed: readonly LockedRange[],
  o: { date: string; awaitingConsent: boolean; hasBasis: boolean },
): BlockedReason | null {
  if (o.awaitingConsent) return "awaiting_consent";
  if (o.hasBasis && !can(actor, "attendance.ot_exception", scope)) return "needs_ot_exception";
  return within(closed, o.date) ? "locked_period" : null;
}

/** Phút phép tính vào ngày (giờ VN) bắt đầu đơn (D-012). */
export const leaveBlocked = (closed: readonly LockedRange[], startAt: Date): BlockedReason | null =>
  within(closed, localDate(startAt)) ? "locked_period" : null;

/**
 * Lần chấm thuộc ngày của kỳ đã khoá, hoặc thay đổi (`change`: thêm hay huỷ nó) làm đổi số của ca liền kề thuộc kỳ đã khoá — cùng luật
 * với `guardPeriodChange`.
 */
export async function clockBlocked(
  db: Queryable,
  closed: readonly LockedRange[],
  e: { companyId: string; employeeId: string; kind: EventKind; at: Date },
  mark: EventMark,
  change: (a: AssignedShift) => Promise<ClockChange>,
): Promise<boolean> {
  const day = localDate(e.at);
  // Ca và nhóm ca liền kề chỉ lấy trong một ngày mỗi bên (`findAssignment`): xa kỳ khoá hơn thì khỏi tính.
  if (![-1, 0, 1].some((n) => within(closed, addDays(day, n)))) return false;
  const a = await findAssignment(db, e.companyId, e.employeeId, e.at, e.kind, mark);
  if (within(closed, a?.business_date ?? day)) return true;
  const dates = new Set(a?.groupDates.filter((d) => within(closed, d)));
  return a !== null && dates.size > 0 && changesDates(db, e.employeeId, a, dates, await change(a));
}

/** Đơn sửa công còn chờ: xét như lúc duyệt. */
export async function adjustmentBlocked(
  db: Queryable,
  closed: readonly LockedRange[],
  id: string,
): Promise<BlockedReason | null> {
  if (closed.length === 0) return null;
  const { rows } = await db.query<{
    company_id: string;
    employee_id: string;
    target_event_id: string | null;
    kind: EventKind;
    at: Date;
    device: string | null;
  }>(
    `SELECT j.company_id, j.employee_id, j.target_event_id, COALESCE(j.new_kind, e.kind) AS kind,
            COALESCE(j.new_at, e.device_time) AS at, e.device
     FROM attendance_adjustment j LEFT JOIN attendance_event e ON e.id = j.target_event_id WHERE j.id = $1`,
    [id],
  );
  const j = rows[0];
  if (!j) return null;
  const target = j.target_event_id;
  const blocked = await clockBlocked(
    db,
    closed,
    { companyId: j.company_id, employeeId: j.employee_id, kind: j.kind, at: j.at },
    target ? { eventId: target, device: j.device } : {},
    async (a) =>
      target
        ? { voidedId: target }
        : { kind: j.kind, at: j.at, device: await manualEventDevice(db, j.employee_id, a, j.kind, j.at) },
  );
  return blocked ? "locked_period" : null;
}
