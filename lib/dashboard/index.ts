// Dashboard ngoại lệ (SPEC-work F-012, §7 "Cảnh báo và báo cáo quản lý"): mỗi cảnh báo có NGƯỜI XỬ LÝ và HÀNH ĐỘNG
// TIẾP THEO; chỉ trong phạm vi người xem được. Bảng mốc bàn giao luôn tách riêng (tiến độ tổng không che mốc trễ).
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { reviewReasonText } from "../attendance/labels.ts";
import { computeLines } from "../attendance/period.ts";
import { scopeByDay } from "../attendance/scope.ts";
import { countPendingApprovals } from "../attendance/approvals.ts";
import { addDays } from "../attendance/compute.ts";
import { formatDate } from "../i18n/format.ts";
import { BUSINESS_TZ } from "../nen/time.ts";
import { projectProgress } from "../work/progress.ts";
import { projectAccess } from "../work/tasks.ts";
import { MS_PER_DAY } from "../nen/units.ts";
import { t as tr } from "../i18n/index.ts";

export const MILESTONE_RISK_POINTS = 10; // ⚙ chênh kế hoạch − nghiệm thu (điểm %)
export const MILESTONE_HORIZON_DAYS = 7; // ⚙
export const BLOCKED_DAYS = 3; // ⚙
const REVIEW_DAYS = 30; // ⚙ lần chấm cần xác minh cũ hơn không lên Tổng quan

export type AlertCode =
  | "TASK_OVERDUE"
  | "TASK_BLOCKED_LONG"
  | "MILESTONE_AT_RISK"
  | "ATTENDANCE_NEEDS_REVIEW"
  | "MISSING_CHECKOUT"
  | "MISSING_CHECKIN"
  | "APPROVAL_OVERDUE";

export interface Alert {
  code: AlertCode;
  objectType: "task" | "milestone" | "attendance_event" | "employee" | "approval";
  objectId: string;
  title: string;
  ownerEmployeeId: string | null;
  nextAction: string;
  since: string | null;
  /** Màn hình xử lý, luôn là trang người xem mở được. */
  href: string;
}

/** Tiến độ một dự án, cùng cách tính với trang dự án (`projectProgress`); chưa có baseline → ba con số null. */
export interface ProgressRow {
  projectId: string;
  projectName: string;
  plannedPct: number | null;
  reportedPct: number | null;
  acceptedPct: number | null;
  tasksOutside: number;
}

export interface MilestoneRow {
  id: string;
  projectId: string;
  projectName: string;
  name: string;
  dueDate: string;
  baselineDueDate: string | null;
  achieved: boolean;
  slipDays: number | null;
}

/** Dự án người xem đọc được (thành viên, quản lý hoặc grant project.read). */
async function readableProjects(
  db: Queryable,
  actor: ActorContext,
): Promise<{ id: string; name: string; manager: string }[]> {
  const { rows } = await db.query<{ id: string; name: string; manager_employee_id: string }>(
    "SELECT id, name, manager_employee_id FROM project WHERE company_id = $1 AND status = 'active' ORDER BY code",
    [actor.companyId],
  );
  const out = [];
  for (const p of rows)
    if ((await projectAccess(db, actor, p.id)).canRead)
      out.push({ id: p.id, name: p.name, manager: p.manager_employee_id });
  return out;
}

export async function dashboard(
  db: Queryable,
  actor: ActorContext,
  today: string,
  now: Date = new Date(),
): Promise<{ alerts: Alert[]; milestones: MilestoneRow[]; progress: ProgressRow[] }> {
  const alerts: Alert[] = [];
  const projects = await readableProjects(db, actor);
  const ids = projects.map((p) => p.id);
  const managerOf = new Map(projects.map((p) => [p.id, p.manager]));
  const progressOf = new Map<string, Awaited<ReturnType<typeof projectProgress>>>();
  for (const id of ids) progressOf.set(id, await projectProgress(db, id, today));

  if (ids.length > 0) {
    const overdue = await db.query<{
      id: string;
      title: string;
      due_date: string;
      responsible_employee_id: string;
    }>(
      `SELECT id, title, due_date, responsible_employee_id FROM task
       WHERE project_id = ANY($1::uuid[]) AND due_date < $2::date AND status NOT IN ('done', 'cancelled') ORDER BY due_date`,
      [ids, today],
    );
    for (const t of overdue.rows)
      alerts.push({
        code: "TASK_OVERDUE",
        objectType: "task",
        objectId: t.id,
        title: tr("msg.dashboard.overdue", { title: t.title }),
        ownerEmployeeId: t.responsible_employee_id,
        nextAction: tr("msg.dashboard.overdueNext"),
        since: t.due_date,
        href: `/app/tasks/${t.id}`,
      });
    const blocked = await db.query<{
      id: string;
      title: string;
      project_id: string;
      blocked_at: Date;
      blocked_reason: string;
    }>(
      `SELECT id, title, project_id, blocked_at, blocked_reason FROM task
       WHERE project_id = ANY($1::uuid[]) AND status = 'blocked'
         AND blocked_at < ($2::date - make_interval(days => $3))::timestamp AT TIME ZONE $4`,
      [ids, today, BLOCKED_DAYS, BUSINESS_TZ],
    );
    for (const t of blocked.rows)
      alerts.push({
        code: "TASK_BLOCKED_LONG",
        objectType: "task",
        objectId: t.id,
        title: tr("msg.dashboard.blocked", { days: BLOCKED_DAYS, title: t.title, reason: t.blocked_reason }),
        ownerEmployeeId: managerOf.get(t.project_id) ?? null,
        nextAction: tr("msg.dashboard.blockedNext"),
        since: t.blocked_at.toISOString(),
        href: `/app/tasks/${t.id}`,
      });
  }

  const milestones: MilestoneRow[] = [];
  if (ids.length > 0) {
    const ms = await db.query<{
      id: string;
      project_id: string;
      name: string;
      due_date: string;
      baseline_due_date: string | null;
      achieved_at: Date | null;
    }>("SELECT * FROM milestone WHERE project_id = ANY($1::uuid[]) ORDER BY due_date", [ids]);
    for (const m of ms.rows) {
      const p = projects.find((x) => x.id === m.project_id)!;
      const slip = m.baseline_due_date
        ? Math.round((Date.parse(m.due_date) - Date.parse(m.baseline_due_date)) / MS_PER_DAY)
        : null;
      milestones.push({
        id: m.id,
        projectId: m.project_id,
        projectName: p.name,
        name: m.name,
        dueDate: m.due_date,
        baselineDueDate: m.baseline_due_date,
        achieved: !!m.achieved_at,
        slipDays: slip,
      });
      if (m.achieved_at || m.due_date > addDays(today, MILESTONE_HORIZON_DAYS)) continue;
      const pr = progressOf.get(m.project_id)!;
      const gap = pr.plannedPct !== null && pr.acceptedPct !== null ? pr.plannedPct - pr.acceptedPct : null;
      if (m.due_date < today || (gap !== null && gap > MILESTONE_RISK_POINTS))
        alerts.push({
          code: "MILESTONE_AT_RISK",
          objectType: "milestone",
          objectId: m.id,
          title:
            m.due_date < today
              ? tr("msg.dashboard.milestoneLate", { name: m.name, project: p.name })
              : tr("msg.dashboard.milestoneAtRisk", {
                  name: m.name,
                  project: p.name,
                  planned: pr.plannedPct ?? 0, // nhánh này chỉ chạy khi gap != null (cả hai khác null)
                  accepted: pr.acceptedPct ?? 0,
                }),
          ownerEmployeeId: p.manager,
          nextAction: tr("msg.dashboard.milestoneNext"),
          since: m.due_date,
          href: `/app/du-an/${m.project_id}/ke-hoach`,
        });
    }
  }

  const waiting = await countPendingApprovals(db, actor);
  if (waiting.overdue > 0)
    alerts.push({
      code: "APPROVAL_OVERDUE",
      objectType: "approval",
      objectId: actor.userId,
      title: tr("msg.dashboard.approvalOverdue", { count: waiting.overdue }),
      ownerEmployeeId: actor.employeeId,
      nextAction: tr("msg.dashboard.approvalOverdueNext"),
      since: null,
      href: "/app/approvals",
    });

  // Ngoại lệ chấm công mà người xem có quyền duyệt (trưởng nhóm, HR), theo phòng ban của nhân viên ở NGÀY CÔNG. Không có quyền ở đâu thì
  // không truy vấn; có thì chỉ tính công của người trong phạm vi.
  const reviewFrom = addDays(today, -REVIEW_DAYS);
  const scope = await scopeByDay(db, actor, "attendance.approve", reviewFrom, today);
  const inScope = (employeeId: string, date: string) =>
    employeeId !== actor.employeeId && scope.covers(employeeId, date);
  const none = scope.employeeIds?.length === 0;
  const reviews = none
    ? []
    : (
        await db.query<{
          id: string;
          employee_id: string;
          code: string;
          full_name: string;
          review_reason: string;
          device_time: Date;
          business_date: string;
        }>(
          `SELECT a.id, a.employee_id, e.code, e.full_name, a.review_reason, a.device_time,
                  COALESCE(s.business_date, (a.device_time AT TIME ZONE $3)::date) AS business_date
             FROM attendance_event a JOIN employee e ON e.id = a.employee_id
             LEFT JOIN shift_assignment s ON s.id = a.shift_assignment_id AND s.company_id = a.company_id
            WHERE a.company_id = $1 AND a.status = 'needs_review' AND a.voided_by_adjustment_id IS NULL
              AND a.device_time > $2::date::timestamp AT TIME ZONE $3 AND ($4::uuid[] IS NULL OR a.employee_id = ANY($4::uuid[]))
            ORDER BY a.device_time`,
          [actor.companyId, reviewFrom, BUSINESS_TZ, scope.employeeIds ?? null],
        )
      ).rows;
  for (const r of reviews)
    if (inScope(r.employee_id, r.business_date))
      alerts.push({
        code: "ATTENDANCE_NEEDS_REVIEW",
        objectType: "attendance_event",
        objectId: r.id,
        title: tr("msg.dashboard.attendanceReview", {
          name: r.full_name,
          code: r.code,
          reason: reviewReasonText(r.review_reason),
        }),
        ownerEmployeeId: actor.employeeId,
        nextAction: tr("msg.dashboard.attendanceNext"),
        since: r.device_time.toISOString(),
        href: "/app/approvals#can-xac-minh",
      });
  const lines = none
    ? []
    : await computeLines(db, actor.companyId, addDays(today, -7), addDays(today, -1), scope.employeeIds);
  const missing = lines.filter((l) => l.status === "incomplete" && inScope(l.employeeId, l.businessDate));
  const names = new Map(
    missing.length === 0
      ? []
      : (
          await db.query<{ id: string; code: string; full_name: string }>(
            "SELECT id, code, full_name FROM employee WHERE company_id = $1 AND id = ANY($2::uuid[])",
            [actor.companyId, [...new Set(missing.map((l) => l.employeeId))]],
          )
        ).rows.map((e) => [e.id, e] as const),
  );
  for (const l of missing) {
    // Ca đêm hôm qua còn trong cửa sổ chấm công: nhân viên đang làm, chưa phải thiếu giờ.
    if (l.windowEnd && now <= l.windowEnd) continue;
    const checkin = l.missing === "checkin";
    const who = names.get(l.employeeId);
    const at = { name: who?.full_name ?? "", code: who?.code ?? "", date: formatDate(l.businessDate) };
    alerts.push({
      code: checkin ? "MISSING_CHECKIN" : "MISSING_CHECKOUT",
      objectType: "employee",
      objectId: l.employeeId,
      title: checkin ? tr("msg.dashboard.missingCheckin", at) : tr("msg.dashboard.missingCheckout", at),
      ownerEmployeeId: l.employeeId,
      nextAction: tr("msg.dashboard.missingCheckoutNext"),
      since: l.businessDate,
      // Người có quyền duyệt công cũng có quyền giao ca (cùng vai trò, cùng phạm vi): lịch ca đúng tuần đó.
      href: `/app/quan-ly/ca?tuan=${l.businessDate}`,
    });
  }

  const progress = projects.map((p) => {
    const { plannedPct, reportedPct, acceptedPct, tasksOutside } = progressOf.get(p.id)!;
    return { projectId: p.id, projectName: p.name, plannedPct, reportedPct, acceptedPct, tasksOutside };
  });
  return { alerts, milestones, progress };
}
