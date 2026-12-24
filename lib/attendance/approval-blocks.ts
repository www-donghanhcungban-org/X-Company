// Vì sao người xem chưa duyệt được một đơn trong hộp Phê duyệt (S-AT-62). Chỉ để giao diện không mời bấm nút chắc chắn bị từ chối;
// quyết định vẫn ở hàm duyệt (`decideOt`, `decideLeave`, `decideAdjustment`), nên luật ở đây phải khớp với chúng.
import { can, type ActorContext, type Resource } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { localDate } from "../nen/time.ts";
import { addDays, type EventKind } from "./compute.ts";
import { changesDates, findAssignment, manualEventDevice, type EventMark } from "./events.ts";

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

/** Ngày của lần chấm thuộc kỳ đã khoá, hoặc thay đổi làm đổi số của ca liền kề thuộc kỳ đã khoá. */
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
  const day = localDate(j.at);
  // Ca và nhóm ca liền kề chỉ lấy trong một ngày mỗi bên (`findAssignment`): xa kỳ khoá hơn thì khỏi tính.
  if (![-1, 0, 1].some((n) => within(closed, addDays(day, n)))) return null;
  const mark: EventMark = j.target_event_id ? { eventId: j.target_event_id, device: j.device } : {};
  const a = await findAssignment(db, j.company_id, j.employee_id, j.at, j.kind, mark);
  if (within(closed, a?.business_date ?? day)) return "locked_period";
  const dates = new Set(a?.groupDates.filter((d) => within(closed, d)));
  if (!a || dates.size === 0) return null;
  const change = j.target_event_id
    ? { voidedId: j.target_event_id }
    : { kind: j.kind, at: j.at, device: await manualEventDevice(db, j.employee_id, a, j.kind, j.at) };
  return (await changesDates(db, j.employee_id, a, dates, change)) ? "locked_period" : null;
}
