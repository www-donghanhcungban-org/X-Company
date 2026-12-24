// Hộp phê duyệt (§3 Webapp: Phê duyệt): đơn nghỉ, OT, sửa công, giờ dự án, công tác đang chờ mà người dùng CÓ QUYỀN duyệt (phạm vi),
// không gồm đơn của chính họ (R5). Quyết định đi qua đúng hàm nghiệp vụ (kiểm quyền + kỳ khoá ở đó).
import { can, type ActorContext, type Resource } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { formatDate, formatDateTime } from "../i18n/format.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, MAX_PAGE, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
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
import { employeeResource } from "./scope.ts";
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
  /** Người xem chưa duyệt được và vì sao (vẫn từ chối được); null = duyệt được. */
  blockedReason: BlockedReason | null;
}

/** Số dòng mỗi lần lấy (keyset theo created_at, id). Lọc quyền chạy SAU SQL nên phải lấy tiếp tới khi đủ/hết, không cắt cứng. */
const BATCH = 500; // khớp `LIMIT 500` trong PENDING_APPROVALS_SQL

/**
 * Truy vấn lõi hàng chờ duyệt — xuất ra để test EXPLAIN (DB-PERF-001). $2/$3 = con trỏ keyset (created_at, id) của dòng cuối
 * lô trước (NULL = lô đầu). Cột `at_from`/`at_to`/`kind` để người duyệt thấy NGÀY của đơn nghỉ và LOẠI/GIỜ của lần chấm muốn thêm
 * hoặc huỷ (`action`; `target_event_id` và `device` là lần chấm bị huỷ).
 * Giờ dự án do quản lý DỰ ÁN duyệt nên lọc quyền ngay trong SQL: $4 = quản lý mọi dự án, $5 = id dự án theo grant, $6 = nhân viên
 * của người duyệt (quản lý dự án theo quan hệ) — đúng luật `projectAccess().canManage`.
 */
export const PENDING_APPROVALS_SQL = `SELECT 'leave' AS type, r.id, r.employee_id, e.full_name, t.name AS label, r.minutes AS minutes, false AS awaiting_consent,
         r.start_at AS at_from, r.end_at AS at_to, NULL::text AS kind, NULL::text AS action, r.created_at, r.created_at::text AS cursor_at, r.created_by_user_id, NULL::text AS responsible, NULL::uuid AS target_event_id, NULL::text AS device
       FROM leave_request r JOIN employee e ON e.id = r.employee_id JOIN leave_type t ON t.id = r.leave_type_id
       WHERE r.company_id = $1 AND r.status = 'pending' AND ($2::timestamptz IS NULL OR (r.created_at, r.id) > ($2::timestamptz, $3::uuid))
     UNION ALL
     SELECT 'ot', o.id, o.employee_id, e.full_name, o.business_date::text, o.minutes, o.employee_consent_at IS NULL,
         NULL::timestamptz, NULL::timestamptz, o.exception_basis, NULL::text, o.created_at, o.created_at::text, o.created_by_user_id, NULL::text, NULL::uuid, NULL::text
       FROM ot_request o JOIN employee e ON e.id = o.employee_id
       WHERE o.company_id = $1 AND o.status = 'pending' AND ($2::timestamptz IS NULL OR (o.created_at, o.id) > ($2::timestamptz, $3::uuid))
     UNION ALL
     SELECT 'adjustment', a.id, a.employee_id, e.full_name, a.reason, NULL::int, false,
         COALESCE(a.new_at, v.device_time), NULL::timestamptz, COALESCE(a.new_kind, v.kind), a.action, a.created_at, a.created_at::text, a.created_by_user_id, NULL::text, a.target_event_id, v.device
       FROM attendance_adjustment a JOIN employee e ON e.id = a.employee_id LEFT JOIN attendance_event v ON v.id = a.target_event_id
       WHERE a.company_id = $1 AND a.status = 'pending' AND ($2::timestamptz IS NULL OR (a.created_at, a.id) > ($2::timestamptz, $3::uuid))
     UNION ALL
     SELECT 'timesheet', s.id, s.employee_id, e.full_name, p.name || ' · ' || k.title, s.minutes, false,
         s.business_date::timestamptz, NULL::timestamptz, s.note, NULL::text, s.created_at, s.created_at::text, s.created_by_user_id, NULL::text, NULL::uuid, NULL::text
       FROM timesheet_entry s JOIN employee e ON e.id = s.employee_id JOIN project p ON p.id = s.project_id JOIN task k ON k.id = s.task_id
       WHERE s.company_id = $1 AND s.status = 'submitted' AND ($4::boolean OR p.id = ANY($5::uuid[]) OR p.manager_employee_id = $6::uuid)
         AND ($2::timestamptz IS NULL OR (s.created_at, s.id) > ($2::timestamptz, $3::uuid))
     UNION ALL
     SELECT 'trip', c.id, c.employee_id, e.full_name, c.reason, NULL::int, false,
         c.start_date::timestamptz, c.end_date::timestamptz, c.kind, NULL::text, c.created_at, c.created_at::text, c.created_by_user_id, m.full_name, NULL::uuid, NULL::text
       FROM attendance_trip c JOIN employee e ON e.id = c.employee_id JOIN employee m ON m.id = c.responsible_employee_id
       WHERE c.company_id = $1 AND c.status = 'pending' AND ($2::timestamptz IS NULL OR (c.created_at, c.id) > ($2::timestamptz, $3::uuid))
     ORDER BY created_at, id LIMIT 500`; // 500 = BATCH (viết thẳng: không nội suy vào SQL)

interface PendingRow {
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
  created_at: Date;
  /** created_at dạng chuỗi đủ độ chính xác micro giây — Date của JS chỉ tới mili giây, làm con trỏ keyset lặp lại dòng cuối lô. */
  cursor_at: string;
  created_by_user_id: string;
  /** Công tác: họ tên người phụ trách. */
  responsible: string | null;
  /** Đơn huỷ lần chấm: lần chấm bị huỷ và thiết bị của nó. */
  target_event_id: string | null;
  device: string | null;
}

/** Đơn người xem được quyết, kèm phạm vi đã xét (null = giờ dự án, quyền đã lọc trong SQL). */
interface Candidate {
  row: PendingRow;
  scope: Resource | null;
}

/** Tóm tắt hiển thị dựng ở TS (không nhúng chữ vào SQL) từ cột thô: nhãn/ngày/lý do, số phút, cờ chờ đồng ý. */
function summarize(r: PendingRow): string {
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
    const text = r.awaiting_consent
      ? t("msg.approvals.summaryOtAwaitingConsent", { date: r.label, minutes })
      : t("msg.approvals.summaryOt", { date: r.label, minutes });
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
  list: readonly Candidate[],
): Promise<Blocks> {
  const rowsOf = (type: ApprovalType) => list.flatMap((c) => (c.row.type === type ? [c.row] : []));
  const closed = await closedTo(db, actor);
  const ot = list.flatMap(({ row: r, scope }) =>
    r.type === "ot" && scope
      ? [
          {
            id: r.id,
            employeeId: r.employee_id,
            date: r.label,
            minutes: r.minutes!,
            awaitingConsent: r.awaiting_consent,
            hasBasis: !!r.kind?.trim(),
            scope,
          },
        ]
      : [],
  );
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
  list: readonly Candidate[],
): Promise<PendingItem[]> {
  if (list.length === 0) return [];
  const why = await blockedReasons(db, actor, list);
  return list.map(({ row: r }) => ({
    type: r.type,
    id: r.id,
    employeeId: r.employee_id,
    employeeName: r.full_name,
    summary: summarize(r),
    createdAt: r.created_at,
    blockedReason: why.get(r.id) ?? null,
  }));
}

/**
 * Đơn chờ người dùng CÓ QUYỀN duyệt, cũ nhất trước. Lọc quyền sau SQL nên lấy theo lô keyset tới khi đủ `want` mục (hoặc hết đơn) —
 * trước đây cắt cứng 500 đơn đầu của cả công ty rồi mới lọc, đơn của phòng khác đứng trước làm hộp trống (AUD-CODE-008).
 */
async function candidates(
  db: Queryable,
  actor: ActorContext,
  want = Number.POSITIVE_INFINITY,
): Promise<Candidate[]> {
  const out: Candidate[] = [];
  const projects = projectScope(actor, ["project.manage"]);
  const resources = new Map<string, Awaited<ReturnType<typeof employeeResource>>>();
  let curAt: string | null = null;
  let curId: string | null = null;
  while (out.length < want) {
    const res: { rows: PendingRow[] } = await db.query<PendingRow>(PENDING_APPROVALS_SQL, [
      actor.companyId,
      curAt,
      curId,
      projects.all,
      projects.ids,
      actor.employeeId,
    ]);
    const rows = res.rows;
    for (const r of rows) {
      if (r.created_by_user_id === actor.userId || r.employee_id === actor.employeeId) continue; // R5
      // Cùng ngày xét phạm vi với hàm quyết định (AUD-CODE-009): OT theo business_date (`decideOt`), nghỉ/sửa công theo hôm
      // nay (`decideLeave`/`decideAdjustment`) — lệch ngày thì người thấy đơn bị 403 còn người duyệt được lại không thấy.
      if (r.type === "timesheet") {
        out.push({ row: r, scope: null }); // quyền đã lọc trong SQL
        continue;
      }
      const date = r.type === "ot" ? r.label : undefined;
      const key = `${r.employee_id}|${date ?? ""}`;
      let scope = resources.get(key);
      if (scope === undefined) {
        scope = await employeeResource(db, actor.companyId, r.employee_id, date);
        resources.set(key, scope);
      }
      if (!can(actor, "attendance.approve", scope)) continue;
      out.push({ row: r, scope });
    }
    const last: PendingRow | undefined = rows[rows.length - 1];
    if (rows.length < BATCH || last === undefined) break;
    curAt = last.cursor_at;
    curId = last.id;
  }
  return out;
}

export async function pendingApprovals(db: Queryable, actor: ActorContext): Promise<PendingItem[]> {
  return withReasons(db, actor, await candidates(db, actor));
}

/** Số đơn chờ người dùng quyết; không xét từng đơn duyệt được hay chưa. */
export async function countPendingApprovals(db: Queryable, actor: ActorContext): Promise<number> {
  return (await candidates(db, actor)).length;
}

/**
 * Một trang hộp duyệt (XC-PERF-006). Lọc quyền chạy sau SQL (trần 500 ứng viên) nên phân trang cắt trên kết quả đã lọc,
 * thứ tự ổn định (created_at, id).
 */
export async function pendingApprovalsPage(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest = MAX_PAGE,
): Promise<Page<PendingItem>> {
  const all = await candidates(db, actor, page.offset + fetchLimit(page));
  return toPage(await withReasons(db, actor, all.slice(page.offset, page.offset + fetchLimit(page))), page);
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
