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
import { checkOtLimitsFor, otPolicies } from "./ot.ts";

/** Từ chối thì luôn được, dù chưa duyệt được vì lý do nào dưới đây. */
export const BLOCKED_REASONS = [
  "awaiting_consent", // người lao động chưa đồng ý làm thêm
  "needs_ot_exception", // vượt hạn mức, có căn cứ, người xem không có quyền duyệt vượt
  "ot_limit_no_basis", // vượt hạn mức mà đơn không có căn cứ: không ai duyệt được
  "leave_balance", // số dư phép không đủ
  "leave_overlap", // trùng thời gian với đơn nghỉ đã duyệt
  "locked_period", // đổi số của kỳ công đã khoá
] as const;
export type BlockedReason = (typeof BLOCKED_REASONS)[number];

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

/** Lý do theo id đơn; đơn vắng mặt trong kết quả = duyệt được. */
export type Blocks = Map<string, BlockedReason>;

/** Đơn làm thêm, xét cùng thứ tự với `decideOt`: đồng ý → hạn mức của lúc này → kỳ công. */
export async function otBlocks(
  db: Queryable,
  actor: ActorContext,
  closed: readonly LockedRange[],
  requests: readonly {
    id: string;
    employeeId: string;
    date: string;
    minutes: number;
    awaitingConsent: boolean;
    hasBasis: boolean;
    scope: Resource;
  }[],
): Promise<Blocks> {
  const out: Blocks = new Map();
  if (requests.length === 0) return out;
  const agreed = requests.filter((r) => !r.awaitingConsent);
  const policyAt = await otPolicies(db, actor.companyId);
  const over = await checkOtLimitsFor(
    db,
    agreed.map((r) => ({ ...r, requestId: r.id, policy: policyAt(r.date) })),
  );
  for (const r of requests) if (r.awaitingConsent) out.set(r.id, "awaiting_consent");
  agreed.forEach((r, i) => {
    if (over[i]!.length > 0 && !r.hasBasis) out.set(r.id, "ot_limit_no_basis");
    else if (over[i]!.length > 0 && !can(actor, "attendance.ot_exception", r.scope))
      out.set(r.id, "needs_ot_exception");
    else if (within(closed, r.date)) out.set(r.id, "locked_period");
  });
  return out;
}

/** Đơn nghỉ, xét cùng thứ tự với `decideLeave`: trùng đơn đã duyệt → kỳ công (theo ngày bắt đầu, giờ VN, D-012) → số dư. */
export async function leaveBlocks(
  db: Queryable,
  companyId: string,
  closed: readonly LockedRange[],
  ids: readonly string[],
): Promise<Blocks> {
  const out: Blocks = new Map();
  if (ids.length === 0) return out;
  const { rows } = await db.query<{ id: string; start_at: Date; overlap: boolean; short: boolean }>(
    `SELECT r.id, r.start_at,
            EXISTS (SELECT 1 FROM leave_request o WHERE o.employee_id = r.employee_id AND o.status = 'approved' AND o.id <> r.id
                      AND tstzrange(o.start_at, o.end_at, '[)') && tstzrange(r.start_at, r.end_at, '[)')) AS overlap,
            t.requires_balance AND r.minutes > COALESCE((SELECT sum(l.minutes) FROM leave_ledger l
                      WHERE l.employee_id = r.employee_id AND l.leave_type_id = r.leave_type_id), 0) AS short
     FROM leave_request r JOIN leave_type t ON t.id = r.leave_type_id WHERE r.company_id = $1 AND r.id = ANY($2::uuid[])`,
    [companyId, ids],
  );
  for (const r of rows) {
    if (r.overlap) out.set(r.id, "leave_overlap");
    else if (within(closed, localDate(r.start_at))) out.set(r.id, "locked_period");
    else if (r.short) out.set(r.id, "leave_balance");
  }
  return out;
}

/** Kỳ đã khoá chứa ngày của chính lần chấm (`own`), hay chỉ chứa ca liền kề bị lần chấm đó đổi số (`adjacent`). */
export type LockReach = "own" | "adjacent";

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
): Promise<LockReach | null> {
  const day = localDate(e.at);
  // Ca và nhóm ca liền kề chỉ lấy trong một ngày mỗi bên (`findAssignment`): xa kỳ khoá hơn thì khỏi tính.
  if (![-1, 0, 1].some((n) => within(closed, addDays(day, n)))) return null;
  const a = await findAssignment(db, e.companyId, e.employeeId, e.at, e.kind, mark);
  if (within(closed, a?.business_date ?? day)) return "own";
  const dates = new Set(a?.groupDates.filter((d) => within(closed, d)));
  const changed =
    a !== null && dates.size > 0 && (await changesDates(db, e.employeeId, a, dates, await change(a)));
  return changed ? "adjacent" : null;
}

/** Đơn sửa công còn chờ: xét như lúc duyệt. `targetEventId` có giá trị = đơn huỷ lần chấm đó. */
export async function adjustmentBlocked(
  db: Queryable,
  closed: readonly LockedRange[],
  j: {
    companyId: string;
    employeeId: string;
    kind: EventKind;
    at: Date;
    targetEventId: string | null;
    device: string | null;
  },
): Promise<BlockedReason | null> {
  const target = j.targetEventId;
  const lock = await clockBlocked(
    db,
    closed,
    j,
    target ? { eventId: target, device: j.device } : {},
    async (a) =>
      target
        ? { voidedId: target }
        : { kind: j.kind, at: j.at, device: await manualEventDevice(db, j.employeeId, a, j.kind, j.at) },
  );
  return lock === null ? null : "locked_period";
}
