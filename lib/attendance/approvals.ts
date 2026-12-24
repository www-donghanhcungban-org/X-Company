// Hộp phê duyệt (§3 Webapp: Phê duyệt): đơn nghỉ, OT, sửa công, giờ dự án, công tác đang chờ mà người dùng CÓ QUYỀN duyệt (phạm vi),
// không gồm đơn của chính họ (R5). Quyết định đi qua đúng hàm nghiệp vụ (kiểm quyền + kỳ khoá ở đó).
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { formatDate, formatDateTime } from "../i18n/format.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, MAX_PAGE, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { BUSINESS_TZ, localDate } from "../nen/time.ts";
import { hoursToMs } from "../nen/units.ts";
import {
  adjustmentBlocked,
  closedTo,
  leaveBlocks,
  otBlocks,
  type BlockedReason,
  type Blocks,
} from "./approval-blocks.ts";
import type { EventKind } from "./compute.ts";
import { CLOCK_KIND_LABEL } from "./labels.ts";
import { decideLeave } from "./leave.ts";
import { decideOt } from "./ot.ts";
import { decideAdjustment } from "./period.ts";
import { actionScope } from "./scope.ts";
import { decideTrip } from "./trips.ts";
import { projectScope } from "../work/project-read.ts";
import { decideTimesheet } from "../work/timesheet.ts";
import { t } from "../i18n/index.ts";

export { BLOCKED_REASONS, type BlockedReason } from "./approval-blocks.ts";

export const APPROVAL_TYPES = ["leave", "ot", "adjustment", "timesheet", "trip"] as const;
export type ApprovalType = (typeof APPROVAL_TYPES)[number];

export interface PendingItem {
  type: ApprovalType;
  id: string;
  employeeId: string;
  employeeName: string;
  summary: string;
  createdAt: Date;
  /** Hạn xử lý; null = chưa tới lượt người duyệt (làm thêm chưa có đồng ý). Quá hạn chỉ để nhắc, đơn vẫn chờ. */
  dueAt: Date | null;
  overdue: boolean;
  /** Còn dưới 12 giờ tới hạn. */
  dueSoon: boolean;
  /** Người xem chưa duyệt được và vì sao (vẫn từ chối được); null = duyệt được. */
  blockedReason: BlockedReason | null;
}

/**
 * Số giờ người duyệt có để xử lý, theo loại đơn ⚙ (giờ đồng hồ, kể cả ngày nghỉ). Hạn chỉ để nhắc và làm nổi: hệ thống không bao giờ tự
 * duyệt hay tự từ chối. Công thức ở hàm `approval_due_at` (migration 0057).
 */
export const APPROVAL_SLA_HOURS: Record<ApprovalType, number> = {
  leave: 48,
  ot: 24,
  adjustment: 72,
  timesheet: 168,
  trip: 48,
};
/** Theo đúng thứ tự APPROVAL_TYPES: SQL đọc bằng chỉ số mảng (1 = nghỉ … 5 = công tác). */
const SLA_PARAM = APPROVAL_TYPES.map((type) => APPROVAL_SLA_HOURS[type]);

/** Còn ngần này giờ tới hạn thì hiện nhãn "sắp tới hạn". */
const DUE_SOON_HOURS = 12;

/**
 * Đơn của mọi loại mà người xem duyệt được; mọi chuỗi ghép vào là hằng trong hàm này. Lọc quyền NGAY TRONG SQL, cùng quyết định với hàm
 * duyệt: nghỉ và công tác theo phòng ban hôm nay ($8), làm thêm và sửa công theo ngày công (AUD-CODE-009), giờ dự án theo quyền quản lý
 * dự án (`projectAccess().canManage`).
 *  $1 công ty · $2 quản lý mọi dự án · $3 id dự án theo grant · $4 nhân viên của người xem · $5/$6/$7 phạm vi `attendance.approve`: cả công
 *  ty, phòng ban (đã gồm cây con), chi nhánh · $8 hôm nay · $9 chỉ một loại đơn (NULL = mọi loại) · $10 múi giờ.
 *  pending: $11 người xem (không duyệt đơn mình tạo, R5) · $12 số giờ hạn theo loại.
 *  decided: $11/$12 khoảng ngày quyết (NULL = không giới hạn). Đơn nghỉ duyệt rồi bị huỷ: `decided_at`, `decided_by_user_id` là lúc và
 *  người HUỶ; `approved_at`, `approved_by_user_id` là lần duyệt trước đó. Đơn do ứng dụng bản trước huỷ không có `cancelled_at`: xếp và lọc
 *  theo lúc duyệt nhưng `settled_known` = false để không hiện lúc duyệt thành lúc huỷ.
 * Cột `at_from`/`at_to`/`kind` để người duyệt thấy NGÀY của đơn nghỉ và LOẠI/GIỜ của lần chấm muốn thêm hoặc huỷ (`action`;
 * `target_event_id` và `device` là lần chấm bị huỷ).
 */
function requestsSql(state: "pending" | "decided"): string {
  const pending = state === "pending";
  // Các hàm dưới nhận bí danh bảng, biểu thức ngày, loại đơn: đều là hằng viết ngay trong hàm này.
  /** Đơn còn chờ và người xem không phải người tạo (R5); `open` = trạng thái chờ duyệt của loại đó. */
  const waiting = (x: string, open: string) =>
    // sql-interp-allow: bí danh bảng và trạng thái là hằng.
    `${x}.status = '${open}' AND ${x}.created_by_user_id <> $11::uuid`;
  /** Lúc quyết định sau cùng; chỉ đơn nghỉ huỷ được sau khi duyệt. */
  const settledAt = (x: string, type: ApprovalType) =>
    type === "leave" ? `COALESCE(${x}.cancelled_at, ${x}.decided_at)` : `${x}.decided_at`;
  const settled = (x: string, type: ApprovalType) =>
    // sql-interp-allow: bí danh bảng và biểu thức thời điểm là hằng.
    `${x}.decided_at IS NOT NULL
         AND ($11::date IS NULL OR ${settledAt(x, type)} >= $11::date::timestamp AT TIME ZONE $10)
         AND ($12::date IS NULL OR ${settledAt(x, type)} < ($12::date + 1)::timestamp AT TIME ZONE $10)`;
  const where = (x: string, type: ApprovalType, open = "pending") =>
    // sql-interp-allow: bí danh bảng, loại đơn là hằng; điều kiện trạng thái là hai mảnh ngay trên.
    `${x}.company_id = $1 AND ($9::text IS NULL OR $9 = '${type}') AND ${x}.employee_id IS DISTINCT FROM $4::uuid
         AND ${pending ? waiting(x, open) : settled(x, type)}`;
  /** Phòng ban của chủ đơn ở ngày `on`. */
  const placed = (x: string, on: string) =>
    // sql-interp-allow: bí danh bảng và biểu thức ngày là hằng.
    `LEFT JOIN employment_history h ON h.employee_id = ${x}.employee_id
         AND h.valid_from <= ${on} AND (h.valid_to IS NULL OR h.valid_to > ${on})
       LEFT JOIN department d ON d.id = h.department_id`;
  const inScope = "($5::boolean OR d.id = ANY($6::uuid[]) OR d.branch_id = ANY($7::uuid[]))";
  /** Cột đuôi giống nhau ở mọi loại: hạn (chỉ đơn chờ), trạng thái, ai quyết. */
  const tail = (x: string, type: ApprovalType, since: string, starts: string) => {
    const sla = `($12::int[])[${APPROVAL_TYPES.indexOf(type) + 1}]`;
    const due = pending ? `approval_due_at(${since}, ${starts}, ${sla})` : "NULL::timestamptz";
    const undone = !pending && type === "leave";
    const who = undone
      ? `CASE WHEN ${x}.status = 'cancelled' THEN ${x}.cancelled_by_user_id ELSE ${x}.decided_by_user_id END`
      : `${x}.decided_by_user_id`;
    const approved = (column: string, cast: string) =>
      undone ? `CASE WHEN ${x}.status = 'cancelled' THEN ${x}.${column} END` : `NULL::${cast}`;
    return `${due} AS due_at,
         ${x}.status, ${settledAt(x, type)} AS decided_at, ${who} AS decided_by_user_id, ${x}.decision_note, ${x}.created_at,
         ${x}.created_by_user_id, ${approved("decided_at", "timestamptz")} AS approved_at,
         ${approved("decided_by_user_id", "uuid")} AS approved_by_user_id,
         ${undone ? `(${x}.status <> 'cancelled' OR ${x}.cancelled_at IS NOT NULL)` : "true"} AS settled_known`;
  };
  // sql-interp-allow: mọi mảnh ghép là hằng dựng ở trên; giá trị đi qua $n.
  return `SELECT 'leave' AS type, r.id, r.employee_id, e.full_name, t.name AS label, r.minutes AS minutes, false AS awaiting_consent,
         r.start_at AS at_from, r.end_at AS at_to, NULL::text AS kind, NULL::text AS action, NULL::text AS reason, NULL::text AS responsible,
         NULL::uuid AS target_event_id, NULL::text AS device, h.department_id, d.branch_id, ${tail("r", "leave", "r.created_at", "r.start_at")}
       FROM leave_request r JOIN employee e ON e.id = r.employee_id JOIN leave_type t ON t.id = r.leave_type_id ${placed("r", "$8::date")}
       WHERE ${where("r", "leave")} AND ${inScope}
     UNION ALL
     SELECT 'ot', o.id, o.employee_id, e.full_name, o.business_date::text, o.minutes, o.employee_consent_at IS NULL AND o.status = 'pending',
         NULL::timestamptz, NULL::timestamptz, o.exception_basis, NULL::text, o.reason, NULL::text,
         NULL::uuid, NULL::text, h.department_id, d.branch_id, ${tail("o", "ot", "o.employee_consent_at", "NULL")}
       FROM ot_request o JOIN employee e ON e.id = o.employee_id ${placed("o", "o.business_date")}
       WHERE ${where("o", "ot")} AND ${inScope}
     UNION ALL
     SELECT 'adjustment', a.id, a.employee_id, e.full_name, a.reason, NULL::int, false,
         COALESCE(a.new_at, v.device_time), NULL::timestamptz, COALESCE(a.new_kind, v.kind), a.action, NULL::text, NULL::text,
         a.target_event_id, v.device, h.department_id, d.branch_id, ${tail("a", "adjustment", "a.created_at", "NULL")}
       FROM attendance_adjustment a JOIN employee e ON e.id = a.employee_id LEFT JOIN attendance_event v ON v.id = a.target_event_id
       ${placed("a", "COALESCE(a.scope_date, $8::date)")}
       WHERE ${where("a", "adjustment")} AND ${inScope}
     UNION ALL
     SELECT 'timesheet', s.id, s.employee_id, e.full_name, p.name || ' · ' || k.title, s.minutes, false,
         s.business_date::timestamptz, NULL::timestamptz, s.note, NULL::text, NULL::text, NULL::text,
         NULL::uuid, NULL::text, NULL::uuid, NULL::uuid, ${tail("s", "timesheet", "s.created_at", "NULL")}
       FROM timesheet_entry s JOIN employee e ON e.id = s.employee_id JOIN project p ON p.id = s.project_id JOIN task k ON k.id = s.task_id
       WHERE ${where("s", "timesheet", "submitted")} AND ($2::boolean OR p.id = ANY($3::uuid[]) OR p.manager_employee_id = $4::uuid)
     UNION ALL
     SELECT 'trip', c.id, c.employee_id, e.full_name, c.reason, NULL::int, false,
         c.start_date::timestamptz, c.end_date::timestamptz, c.kind, NULL::text, NULL::text, m.full_name,
         NULL::uuid, NULL::text, h.department_id, d.branch_id,
         ${tail("c", "trip", "c.created_at", "c.start_date::timestamp AT TIME ZONE $10")}
       FROM attendance_trip c JOIN employee e ON e.id = c.employee_id JOIN employee m ON m.id = c.responsible_employee_id ${placed("c", "$8::date")}
       WHERE ${where("c", "trip")} AND ${inScope}`;
}

const PENDING_SQL = requestsSql("pending");
/** Hàng chờ duyệt, hạn gần nhất trước — xuất ra để test EXPLAIN (DB-PERF-001). $13 số dòng (NULL = hết), $14 bỏ qua. */
// sql-interp-allow: PENDING_SQL dựng từ hằng trong tệp này, không chứa đầu vào.
export const PENDING_APPROVALS_SQL = `${PENDING_SQL} ORDER BY due_at NULLS LAST, created_at, id LIMIT $13 OFFSET $14`;
// sql-interp-allow: như trên.
const COUNT_PENDING_SQL = `SELECT count(*)::int AS total, (count(*) FILTER (WHERE q.due_at <= now()))::int AS overdue FROM (${PENDING_SQL}) q`;
// sql-interp-allow: requestsSql chỉ ghép hằng.
const DECIDED_SQL = `SELECT q.*, u.display_name AS decided_by, a.display_name AS approved_by FROM (${requestsSql("decided")}) q
   LEFT JOIN app_user u ON u.id = q.decided_by_user_id LEFT JOIN app_user a ON a.id = q.approved_by_user_id ORDER BY q.decided_at DESC, q.id LIMIT $13 OFFSET $14`;

/** $1..$10 của `requestsSql`. */
function scopeParams(actor: ActorContext, type: ApprovalType | null): unknown[] {
  const projects = projectScope(actor, ["project.manage"]);
  const s = actionScope(actor, "attendance.approve");
  return [
    actor.companyId,
    projects.all,
    projects.ids,
    actor.employeeId,
    s.company,
    s.departmentIds,
    s.branchIds,
    localDate(new Date()),
    type,
    BUSINESS_TZ,
  ];
}

interface RequestRow {
  type: ApprovalType;
  id: string;
  employee_id: string;
  full_name: string;
  label: string;
  minutes: number | null;
  awaiting_consent: boolean;
  at_from: Date | null;
  at_to: Date | null;
  /** Loại lần chấm (sửa công) · ghi chú (giờ dự án) · căn cứ vượt hạn mức (làm thêm) · công tác hay từ xa. */
  kind: string | null;
  /** Sửa công: thêm hay huỷ lần chấm. */
  action: "add_event" | "void_event" | null;
  /** Lý do làm thêm (loại khác: lý do nằm ở `label`, hoặc không cho người duyệt thấy như lý do nghỉ). */
  reason: string | null;
  /** Công tác: họ tên người phụ trách. */
  responsible: string | null;
  /** Đơn huỷ lần chấm: lần chấm bị huỷ và thiết bị của nó. */
  target_event_id: string | null;
  device: string | null;
  /** Nơi làm việc ở ngày xét phạm vi; null với giờ dự án. */
  department_id: string | null;
  branch_id: string | null;
  due_at: Date | null;
  created_at: Date;
}

/** Tóm tắt hiển thị dựng ở TS (không nhúng chữ vào SQL) từ cột thô: nhãn/ngày/lý do, số phút, cờ chờ đồng ý. */
function summarize(r: RequestRow): string {
  const minutes = r.minutes ?? 0;
  if (r.type === "timesheet") {
    const p = { work: r.label, date: r.at_from ? formatDate(r.at_from) : "", minutes };
    return r.kind
      ? t("msg.approvals.summaryTimesheetNote", { ...p, note: r.kind })
      : t("msg.approvals.summaryTimesheet", p);
  }
  if (r.type === "leave")
    return t("msg.approvals.summaryLeave", {
      name: r.label,
      from: r.at_from ? formatDate(r.at_from) : "",
      to: r.at_to ? formatDate(r.at_to) : "",
      minutes,
    });
  if (r.type === "trip")
    return t("msg.approvals.summaryTrip", {
      kind: r.kind === "remote" ? t("trips.kind.remote") : t("trips.kind.business_trip"),
      from: r.at_from ? formatDate(r.at_from) : "",
      to: r.at_to ? formatDate(r.at_to) : "",
      responsible: r.responsible ?? "",
      reason: r.label,
    });
  if (r.type === "ot") {
    const p = { date: formatDate(r.label), minutes, reason: r.reason ?? "" };
    const text = r.awaiting_consent
      ? t("msg.approvals.summaryOtAwaitingConsent", p)
      : t("msg.approvals.summaryOt", p);
    return r.kind ? t("msg.approvals.summaryOtException", { text, basis: r.kind }) : text;
  }
  if (r.kind !== null && r.at_from !== null) {
    const p = {
      kind: CLOCK_KIND_LABEL[r.kind] ?? r.kind,
      at: formatDateTime(r.at_from),
      reason: r.label,
    };
    return r.action === "void_event"
      ? t("msg.approvals.summaryAdjustmentVoid", p)
      : t("msg.approvals.summaryAdjustmentAdd", p);
  }
  return t("msg.approvals.summaryAdjustment", { reason: r.label });
}

/** Vì sao chưa duyệt được, theo id đơn. Xét cả lô; đơn sửa công chỉ cần truy vấn riêng khi sát kỳ đã khoá. */
async function blockedReasons(
  db: Queryable,
  actor: ActorContext,
  list: readonly RequestRow[],
): Promise<Blocks> {
  const rowsOf = (type: ApprovalType) => list.filter((r) => r.type === type);
  const closed = await closedTo(db, actor);
  const ot = rowsOf("ot").map((r) => ({
    id: r.id,
    employeeId: r.employee_id,
    date: r.label,
    minutes: r.minutes!,
    awaitingConsent: r.awaiting_consent,
    hasBasis: !!r.kind?.trim(),
    scope: {
      companyId: actor.companyId,
      ownerEmployeeId: r.employee_id,
      departmentId: r.department_id,
      branchId: r.branch_id,
    },
  }));
  const leave = rowsOf("leave").map((r) => r.id);
  const out: Blocks = new Map([
    ...(await otBlocks(db, actor, closed, ot)),
    ...(await leaveBlocks(db, actor.companyId, closed, leave)),
  ]);
  for (const r of rowsOf("adjustment")) {
    const why = await adjustmentBlocked(db, closed, {
      companyId: actor.companyId,
      employeeId: r.employee_id,
      kind: r.kind as EventKind,
      at: r.at_from!,
      targetEventId: r.target_event_id,
      device: r.device,
    });
    if (why !== null) out.set(r.id, why);
  }
  return out; // công tác không đổi số công nên kỳ đã khoá không chặn
}

async function withReasons(
  db: Queryable,
  actor: ActorContext,
  list: readonly RequestRow[],
): Promise<PendingItem[]> {
  if (list.length === 0) return [];
  const why = await blockedReasons(db, actor, list);
  const now = Date.now();
  return list.map((r) => ({
    type: r.type,
    id: r.id,
    employeeId: r.employee_id,
    employeeName: r.full_name,
    summary: summarize(r),
    createdAt: r.created_at,
    dueAt: r.due_at,
    overdue: r.due_at !== null && r.due_at.getTime() <= now,
    dueSoon:
      r.due_at !== null && r.due_at.getTime() > now && r.due_at.getTime() - now <= hoursToMs(DUE_SOON_HOURS),
    blockedReason: why.get(r.id) ?? null,
  }));
}

/** Đơn chờ người dùng CÓ QUYỀN duyệt, hạn gần nhất trước. `limit` null = mọi đơn. */
async function pendingRows(
  db: Queryable,
  actor: ActorContext,
  type: ApprovalType | null,
  limit: number | null,
  offset: number,
): Promise<RequestRow[]> {
  const { rows } = await db.query<RequestRow>(PENDING_APPROVALS_SQL, [
    ...scopeParams(actor, type),
    actor.userId,
    SLA_PARAM,
    limit,
    offset,
  ]);
  return rows;
}

export async function pendingApprovals(db: Queryable, actor: ActorContext): Promise<PendingItem[]> {
  return withReasons(db, actor, await pendingRows(db, actor, null, null, 0));
}

/** Số đơn chờ người dùng quyết và số đã quá hạn; một câu SQL, không xét từng đơn duyệt được hay chưa. */
export async function countPendingApprovals(
  db: Queryable,
  actor: ActorContext,
): Promise<{ total: number; overdue: number }> {
  const { rows } = await db.query<{ total: number; overdue: number }>(COUNT_PENDING_SQL, [
    ...scopeParams(actor, null),
    actor.userId,
    SLA_PARAM,
  ]);
  return rows[0]!;
}

/** Một trang hộp duyệt (XC-PERF-006), có thể chỉ một loại đơn; quyền và phân trang đều nằm trong SQL, thứ tự ổn định. */
export async function pendingApprovalsPage(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest = MAX_PAGE,
  type: ApprovalType | null = null,
): Promise<Page<PendingItem>> {
  const rows = toPage(await pendingRows(db, actor, type, fetchLimit(page), page.offset), page);
  return { ...rows, items: await withReasons(db, actor, rows.items) };
}

export interface DecidedItem {
  type: ApprovalType;
  id: string;
  employeeName: string;
  summary: string;
  /** `cancelled` = đơn nghỉ đã duyệt rồi bị huỷ; ghi chú khi đó là lý do huỷ. */
  status: "approved" | "rejected" | "cancelled";
  /** Lúc và người của quyết định sau cùng (đơn bị huỷ: lúc và người huỷ; null = ứng dụng bản trước huỷ, không ghi lại). */
  decidedAt: Date | null;
  decidedBy: string | null;
  /** Lần duyệt trước khi bị huỷ; null với đơn không bị huỷ. */
  approvedAt: Date | null;
  approvedBy: string | null;
  note: string | null;
}

/**
 * Lịch sử quyết định, mới nhất trước: mọi đơn đã duyệt hoặc từ chối mà người xem CÓ QUYỀN duyệt, không gồm đơn của chính họ (xem ở Đơn của
 * tôi). `from`/`to` là ngày quyết theo giờ Việt Nam, tính cả hai đầu.
 */
export async function decidedApprovals(
  db: Queryable,
  actor: ActorContext,
  filter: { type?: ApprovalType | null; from?: string | null; to?: string | null },
  page: PageRequest,
): Promise<Page<DecidedItem>> {
  const { rows } = await db.query<
    RequestRow & {
      status: DecidedItem["status"];
      decided_at: Date;
      decided_by: string | null;
      settled_known: boolean;
      approved_at: Date | null;
      approved_by: string | null;
      decision_note: string | null;
    }
  >(DECIDED_SQL, [
    ...scopeParams(actor, filter.type ?? null),
    filter.from ?? null,
    filter.to ?? null,
    fetchLimit(page),
    page.offset,
  ]);
  return toPage(
    rows.map((r) => ({
      type: r.type,
      id: r.id,
      employeeName: r.full_name,
      summary: summarize(r),
      status: r.status,
      decidedAt: r.settled_known ? r.decided_at : null,
      decidedBy: r.decided_by,
      approvedAt: r.approved_at,
      approvedBy: r.approved_by,
      note: r.decision_note,
    })),
    page,
  );
}

export async function decide(
  tx: Queryable,
  actor: ActorContext,
  type: ApprovalType,
  id: string,
  decision: "approve" | "reject",
  note?: string | null,
): Promise<void> {
  if (type === "leave") return decideLeave(tx, actor, id, decision, note);
  if (type === "ot") return decideOt(tx, actor, id, decision, note);
  if (type === "adjustment") {
    await decideAdjustment(tx, actor, id, decision, note);
    return;
  }
  if (type === "trip") return decideTrip(tx, actor, id, decision, note);
  if (type === "timesheet") return decideTimesheet(tx, actor, id, decision, note);
  throw new AppError("NOT_FOUND", 404, t("err.attendance.loaiDonKhongHopLe"));
}
