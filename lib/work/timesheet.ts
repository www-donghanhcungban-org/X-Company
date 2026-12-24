// Giờ dự án (F-009, AT08): khai theo việc mình tham gia, quản lý dự án duyệt (≠ người khai); đối chiếu với công:
// TÁCH giờ có mặt, OT đã duyệt và giờ dự án — không ép các tổng bằng nhau (§6), chênh lệch trọng yếu cần giải trình.
import { appendAudit } from "../audit/index.ts";
import { can, type ActorContext, type Grant } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { localDate } from "../nen/time.ts";
import { fetchLimit, MAX_PAGE, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { computeLines } from "../attendance/period.ts";
import { employeeResource, notifyDecision, requireOn, scopeByDay } from "../attendance/scope.ts";
import { projectAccess } from "./tasks.ts";
import { t as tr } from "../i18n/index.ts";

/** Ngưỡng chênh lệch cần giải trình (phút) ⚙ — SPEC-work. */
export const DIFF_THRESHOLD_MINUTES = 60;

export async function logTime(
  tx: Queryable,
  actor: ActorContext,
  e: { taskId: string; businessDate: string; minutes: number; note?: string | null },
): Promise<string> {
  if (!actor.employeeId) throw new AppError("NO_EMPLOYEE", 403, tr("err.shared.taiKhoanKhongGanHoSo"));
  if (!Number.isInteger(e.minutes) || e.minutes < 1 || e.minutes > 1440)
    throw new AppError("VALIDATION", 422, tr("err.work.soPhutTu1Den1"));
  const { rows } = await tx.query<{ project_id: string; involved: boolean; status: string }>(
    `SELECT t.project_id, t.status,
            (t.responsible_employee_id = $3 OR EXISTS (SELECT 1 FROM task_collaborator c WHERE c.task_id = t.id AND c.employee_id = $3)) AS involved
     FROM task t WHERE t.company_id = $1 AND t.id = $2`,
    [actor.companyId, e.taskId, actor.employeeId],
  );
  const t = rows[0];
  if (!t) throw new AppError("NOT_FOUND", 404, tr("err.work.khongTimThayCongViec"));
  if (!t.involved)
    throw new AppError("FORBIDDEN", 403, tr("err.work.chiKhaiGioChoViecMinh"), {
      action: "timesheet.log",
      object: { type: "task", id: e.taskId },
    });
  if (t.status === "cancelled")
    throw new AppError("INVALID_STATE", 409, tr("err.work.khongKhaiGioChoViecDa"));
  // Khoá theo nhân viên + ngày: tổng giờ dự án trong ngày không vượt 24 giờ (không cộng trùng khoảng giữa hai dự án).
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('ts:' || $1 || $2, 0))", [
    actor.employeeId,
    e.businessDate,
  ]);
  const sum = await tx.query<{ m: string | null }>(
    "SELECT sum(minutes) AS m FROM timesheet_entry WHERE employee_id = $1 AND business_date = $2 AND status <> 'rejected'",
    [actor.employeeId, e.businessDate],
  );
  if (Number(sum.rows[0]?.m ?? 0) + e.minutes > 1440)
    throw new AppError("TIMESHEET_DAY_OVERFLOW", 422, tr("err.work.tongGioDuAnTrongNgay"));
  const ins = await tx.query<{ id: string }>(
    `INSERT INTO timesheet_entry (company_id, employee_id, project_id, task_id, business_date, minutes, note, created_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [
      actor.companyId,
      actor.employeeId,
      t.project_id,
      e.taskId,
      e.businessDate,
      e.minutes,
      e.note ?? null,
      actor.userId,
    ],
  );
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId: actor.companyId,
    action: "timesheet.log",
    objectType: "timesheet_entry",
    objectId: ins.rows[0]!.id,
    after: { taskId: e.taskId, businessDate: e.businessDate, minutes: e.minutes }, // không chép ghi chú tự do vào nhật ký
  });
  return ins.rows[0]!.id;
}

export interface TimesheetRow {
  id: string;
  task_id: string;
  task_title: string;
  project_name: string;
  business_date: string;
  minutes: number;
  note: string | null;
  status: "submitted" | "approved" | "rejected";
  decision_note: string | null;
}

/** Giờ dự án của chính mình, ngày mới nhất trước. */
export async function listMyTimesheets(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest = MAX_PAGE,
): Promise<Page<TimesheetRow>> {
  if (!actor.employeeId) return toPage([], page);
  const { rows } = await db.query<TimesheetRow>(
    `SELECT s.id, s.task_id, t.title AS task_title, p.name AS project_name, s.business_date, s.minutes, s.note, s.status, s.decision_note
     FROM timesheet_entry s JOIN task t ON t.id = s.task_id JOIN project p ON p.id = s.project_id
     WHERE s.company_id = $1 AND s.employee_id = $2
     ORDER BY s.business_date DESC, s.created_at DESC, s.id LIMIT $3 OFFSET $4`,
    [actor.companyId, actor.employeeId, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

/** Việc khai giờ được: mình thực hiện hoặc phối hợp, chưa huỷ (cùng luật với `logTime`). Việc đang mở trước. */
export async function loggableTasks(
  db: Queryable,
  actor: ActorContext,
): Promise<{ id: string; title: string; project_name: string }[]> {
  if (!actor.employeeId) return [];
  const { rows } = await db.query<{ id: string; title: string; project_name: string }>(
    `SELECT t.id, t.title, p.name AS project_name FROM task t JOIN project p ON p.id = t.project_id
     WHERE t.company_id = $1 AND t.status <> 'cancelled'
       AND (t.responsible_employee_id = $2
            OR EXISTS (SELECT 1 FROM task_collaborator c WHERE c.task_id = t.id AND c.employee_id = $2))
     ORDER BY t.status = 'done', t.updated_at DESC, t.id LIMIT $3`,
    [actor.companyId, actor.employeeId, MAX_PAGE.limit],
  );
  return rows;
}

const scopeIds = (actor: ActorContext, type: Grant["scopeType"], read: (id: string) => boolean): string[] =>
  actor.grants
    .filter((g) => g.scopeType === type)
    .flatMap((g) => (type === "department" ? [...(g.departmentIds ?? [])] : g.scopeId ? [g.scopeId] : []))
    .filter(read);

/**
 * Nhân viên mà actor xem được công (`attendance.read`) ở ít nhất một ngày trong khoảng (mặc định: hôm nay), theo tên — để chọn người đối
 * chiếu; `reconcile` kiểm quyền lại theo từng ngày.
 */
export async function listReconcilable(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest = MAX_PAGE,
  range: { from: string; to: string } | null = null,
): Promise<Page<{ id: string; code: string; name: string }>> {
  const today = localDate(new Date());
  const base = { companyId: actor.companyId };
  const { rows } = await db.query<{ id: string; code: string; name: string }>(
    `SELECT e.id, e.code, e.full_name AS name FROM employee e
     WHERE e.company_id = $1
       AND ($3 OR e.id = $6 OR EXISTS (
             SELECT 1 FROM employment_history h JOIN department d ON d.id = h.department_id
              WHERE h.employee_id = e.id AND h.valid_from <= $9::date AND (h.valid_to IS NULL OR h.valid_to > $2::date)
                AND (d.id = ANY($4::uuid[]) OR d.branch_id = ANY($5::uuid[]))))
     ORDER BY e.full_name, e.id LIMIT $7 OFFSET $8`,
    [
      actor.companyId,
      range?.from ?? today,
      can(actor, "attendance.read", base),
      scopeIds(actor, "department", (id) => can(actor, "attendance.read", { ...base, departmentId: id })),
      scopeIds(actor, "branch", (id) => can(actor, "attendance.read", { ...base, branchId: id })),
      actor.employeeId,
      fetchLimit(page),
      page.offset,
      range?.to ?? today,
    ],
  );
  return toPage(rows, page);
}

export async function decideTimesheet(
  tx: Queryable,
  actor: ActorContext,
  id: string,
  decision: "approve" | "reject",
  note?: string | null,
): Promise<void> {
  const { rows } = await tx.query<{
    project_id: string;
    employee_id: string;
    created_by_user_id: string;
    status: string;
  }>(
    "SELECT project_id, employee_id, created_by_user_id, status FROM timesheet_entry WHERE company_id = $1 AND id = $2 FOR UPDATE",
    [actor.companyId, id],
  );
  const e = rows[0];
  if (!e) throw new AppError("NOT_FOUND", 404, tr("err.work.khongTimThayDongGio"));
  const a = await projectAccess(tx, actor, e.project_id);
  // Chủ dòng giờ thấy dòng của mình nên nhận 403; người ngoài dự án thì không lộ dòng giờ tồn tại.
  if (!a.canRead && e.employee_id !== actor.employeeId)
    throw new AppError("NOT_FOUND", 404, tr("err.work.khongTimThayDongGio"));
  if (!a.canManage)
    throw new AppError("FORBIDDEN", 403, tr("err.work.chiQuanLyDuAnDuyet"), {
      action: "timesheet.approve",
      object: { type: "timesheet_entry", id },
    });
  if (e.created_by_user_id === actor.userId || e.employee_id === actor.employeeId)
    throw new AppError("SELF_APPROVAL", 409, tr("err.work.khongTuDuyetGioCuaMinh"));
  if (e.status !== "submitted") throw new AppError("INVALID_STATE", 409, tr("err.work.dongGioDaDuocXuLy"));
  if (decision === "reject" && !note?.trim())
    throw new AppError("VALIDATION", 422, tr("err.shared.tuChoiCanLyDo"));
  await tx.query(
    "UPDATE timesheet_entry SET status = $2, decided_by_user_id = $3, decided_at = now(), decision_note = $4 WHERE id = $1",
    [id, decision === "approve" ? "approved" : "rejected", actor.userId, note ?? null],
  );
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId: actor.companyId,
    action: `timesheet.${decision}`,
    objectType: "timesheet_entry",
    objectId: id,
    reason: note ?? null,
  });
  await notifyDecision(tx, actor, "timesheet", id, e.employee_id, decision);
}

export type ReconWarning = "PROJECT_GT_PRESENT" | "DIFF_NEEDS_REASON";

export interface DayReconciliation {
  businessDate: string;
  presentMinutes: number | null;
  otApprovedMinutes: number;
  projectApprovedMinutes: number;
  projectPendingMinutes: number;
  diffMinutes: number | null;
  note: string | null;
  warnings: ReconWarning[];
}

/**
 * Đối chiếu từng ngày trong khoảng (AT08). Quyền: chính chủ, hoặc người có attendance.read trên nhân viên Ở NGÀY ĐÓ: chỉ trả những ngày
 * nhân viên thuộc phạm vi người xem, không ngày nào thì 403.
 * Giờ dự án đã duyệt > có mặt + OT đã duyệt → PROJECT_GT_PRESENT (luôn cảnh báo); |có mặt − dự án| > ngưỡng mà chưa
 * giải trình → DIFF_NEEDS_REASON.
 */
export async function reconcile(
  db: Queryable,
  actor: ActorContext,
  employeeId: string,
  from: string,
  to: string,
): Promise<DayReconciliation[]> {
  const res = await employeeResource(db, actor.companyId, employeeId, to);
  const own = res.ownerEmployeeId === actor.employeeId;
  const scope = own ? null : await scopeByDay(db, actor, "attendance.read", from, to, employeeId);
  if (scope?.employeeIds?.length === 0)
    await requireOn(db, actor, "attendance.read", res, { type: "employee", id: employeeId });
  const lines = await computeLines(db, actor.companyId, from, to, employeeId);
  const ts = await db.query<{ d: string; approved: string; pending: string }>(
    `SELECT business_date AS d,
            COALESCE(sum(minutes) FILTER (WHERE status = 'approved'), 0) AS approved,
            COALESCE(sum(minutes) FILTER (WHERE status = 'submitted'), 0) AS pending
     FROM timesheet_entry WHERE employee_id = $1 AND business_date BETWEEN $2::date AND $3::date GROUP BY 1`,
    [employeeId, from, to],
  );
  const notes = await db.query<{ business_date: string; note: string }>(
    "SELECT business_date, note FROM reconciliation_note WHERE employee_id = $1 AND business_date BETWEEN $2::date AND $3::date",
    [employeeId, from, to],
  );
  const days = new Map<string, DayReconciliation>();
  const day = (d: string) => {
    let x = days.get(d);
    if (!x) {
      x = {
        businessDate: d,
        presentMinutes: null,
        otApprovedMinutes: 0,
        projectApprovedMinutes: 0,
        projectPendingMinutes: 0,
        diffMinutes: null,
        note: null,
        warnings: [],
      };
      days.set(d, x);
    }
    return x;
  };
  for (const l of lines) {
    const x = day(l.businessDate);
    if (l.presentMinutes !== null) x.presentMinutes = (x.presentMinutes ?? 0) + l.presentMinutes;
    x.otApprovedMinutes += l.otApprovedMinutes;
  }
  for (const r of ts.rows) {
    const x = day(r.d);
    x.projectApprovedMinutes = Number(r.approved);
    x.projectPendingMinutes = Number(r.pending);
  }
  for (const n of notes.rows) day(n.business_date).note = n.note;
  for (const x of days.values()) {
    const present = x.presentMinutes ?? 0;
    x.diffMinutes =
      x.presentMinutes === null && x.projectApprovedMinutes === 0 ? null : present - x.projectApprovedMinutes;
    if (x.projectApprovedMinutes > present + x.otApprovedMinutes) x.warnings.push("PROJECT_GT_PRESENT");
    if (x.diffMinutes !== null && Math.abs(x.diffMinutes) > DIFF_THRESHOLD_MINUTES && !x.note)
      x.warnings.push("DIFF_NEEDS_REASON");
  }
  return [...days.values()]
    .filter((x) => scope === null || scope.covers(res.ownerEmployeeId, x.businessDate))
    .sort((a, b) => (a.businessDate < b.businessDate ? -1 : 1));
}

export async function explainDay(
  tx: Queryable,
  actor: ActorContext,
  employeeId: string,
  date: string,
  note: string,
): Promise<void> {
  const res = await employeeResource(tx, actor.companyId, employeeId, date);
  // Chính chủ hoặc người quản lý công ở ngày đó (attendance.read đi kèm vai trò quản lý) giải trình.
  await requireOn(tx, actor, "attendance.read", res, { type: "employee", id: employeeId });
  if (note.trim() === "") throw new AppError("VALIDATION", 422, tr("err.shared.canNoiDungGiaiTrinh"));
  await tx.query(
    `INSERT INTO reconciliation_note (company_id, employee_id, business_date, note, created_by_user_id) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (employee_id, business_date) DO UPDATE SET note = EXCLUDED.note, created_by_user_id = EXCLUDED.created_by_user_id`,
    [actor.companyId, employeeId, date, note, actor.userId],
  );
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId: actor.companyId,
    action: "timesheet.explain",
    objectType: "employee",
    objectId: employeeId,
    reason: note,
  });
}
