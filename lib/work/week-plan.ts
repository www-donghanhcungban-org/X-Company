// Kế hoạch tuần (SPEC-work §Kế hoạch tuần): không có bảng riêng — việc có hạn trong tuần, đọc cùng mốc, ca và nghỉ đã duyệt. Giao và
// đổi việc đi qua createTask/updateTask. Ca và nghỉ của người khác xét theo TỪNG NGÀY: có `attendance.read` trên phòng ban của họ
// ngày đó thì thấy ca và giờ nghỉ; chỉ quản lý dự án của họ thì chỉ thấy "có nghỉ đã duyệt" (cùng mức với S-WK-04, R4).
import { shiftMinutes } from "../attendance/shifts.ts";
import { canSomewhere, scopeFilterOf, type ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, MAX_PAGE, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { BUSINESS_TZ, localDate } from "../nen/time.ts";
import { t as tr } from "../i18n/index.ts";
import { projectScope, type PersonRow } from "./project-read.ts";
import type { FeedbackKind } from "./schemas.ts";
import { history, notify, requireTaskWorker, type TaskStatus } from "./tasks.ts";

/** Tuần Thứ Hai → Chủ nhật, dạng YYYY-MM-DD. */
export interface PlanWeek {
  from: string;
  to: string;
}

// ---- Phản hồi của người làm --------------------------------------------------------------------------------------------

/** Báo quá tải/thiếu điều kiện: một dòng lịch sử + báo quản lý dự án. Không đổi việc nên không tăng `version`. */
export async function sendFeedback(
  tx: Queryable,
  actor: ActorContext,
  taskId: string,
  f: { version: number; kind: FeedbackKind; reason: string },
): Promise<void> {
  const { task, access } = await requireTaskWorker(tx, actor, taskId, "task.feedback");
  if (task.version !== f.version)
    throw new AppError("VERSION_CONFLICT", 409, tr("err.work.congViecDaDuocNguoiKhac"), {
      currentVersion: task.version,
    });
  await history(tx, actor, taskId, "feedback", task.status, task.status, { kind: f.kind }, f.reason);
  await notify(tx, actor, taskId, [access.managerEmployeeId], "task.feedback");
}

export interface PlanFeedback {
  id: string;
  task_id: string;
  task_title: string;
  project_name: string;
  kind: FeedbackKind;
  reason: string;
  by: string | null;
  at: Date;
}

/** Phản hồi còn chờ xử lý (mới trước): từ lúc phản hồi việc chưa được sửa và chưa đóng lần nào. `userId`: chỉ của người đó. */
async function pendingFeedback(
  db: Queryable,
  f: { taskIds: readonly string[] | null; projectIds: readonly string[] | null; userId: string | null },
): Promise<Page<PlanFeedback>> {
  const page: PageRequest = { limit: 50, offset: 0 };
  const { rows } = await db.query<PlanFeedback>(
    `SELECT h.id, h.task_id, t.title AS task_title, p.name AS project_name, h.changes->>'kind' AS kind, h.reason,
            u.display_name AS by, h.at
     FROM task t JOIN project p ON p.id = t.project_id JOIN task_history h ON h.task_id = t.id AND h.company_id = t.company_id
     LEFT JOIN app_user u ON u.id = h.actor_user_id
     WHERE t.status NOT IN ('done', 'cancelled') AND h.action = 'feedback'
       AND ($1::uuid[] IS NULL OR t.id = ANY($1::uuid[])) AND ($2::uuid[] IS NULL OR t.project_id = ANY($2::uuid[]))
       AND ($3::uuid IS NULL OR h.actor_user_id = $3)
       AND NOT EXISTS (SELECT 1 FROM task_history n WHERE n.task_id = h.task_id AND n.id > h.id AND (
                         n.to_status IN ('done', 'cancelled') OR (n.action = 'update'
                           AND (n.changes->'before' <> '{}'::jsonb OR n.changes->'after' ? 'descriptionChanged'))))
     ORDER BY h.id DESC LIMIT $4`,
    [f.taskIds, f.projectIds, f.userId, fetchLimit(page)],
  );
  return toPage(rows, page);
}

// ---- Ca và nghỉ --------------------------------------------------------------------------------------------------------

export interface PlanShift {
  date: string;
  name: string;
  start: string;
  end: string;
  /** Số phút ca đã trừ nghỉ giữa ca và phần trùng đơn nghỉ đã duyệt; không âm. */
  minutes: number;
}
export interface PlanLeave {
  date: string;
  /** Giờ nghỉ trong ngày; null = người xem chỉ được biết ngày đó có nghỉ. */
  hours: {
    from: string;
    /** null = tới hết ngày. */
    to: string | null;
    allDay: boolean;
  } | null;
}
export interface Availability {
  shifts: PlanShift[];
  leaves: PlanLeave[];
}

/** `memberIds`: thành viên dự án mà actor quản lý — được biết NGÀY nghỉ kể cả khi actor không có `attendance.read` trên họ. */
async function availability(
  db: Queryable,
  actor: ActorContext,
  employeeIds: readonly string[],
  memberIds: readonly string[],
  week: PlanWeek,
): Promise<Map<string, Availability>> {
  const out = new Map(employeeIds.map((id) => [id, { shifts: [], leaves: [] } as Availability]));
  const s = scopeFilterOf(actor, "attendance.read");
  const scope = [actor.employeeId, s.all, s.departmentIds, s.branchIds];
  const shifts = await db.query<{
    employee_id: string;
    date: string;
    name: string;
    start: string;
    end: string;
    break_minutes: number;
    leave_minutes: number;
  }>(
    `SELECT a.employee_id, a.business_date AS date, x.name, to_char(x.start_time, 'HH24:MI') AS start,
            to_char(x.end_time, 'HH24:MI') AS end, x.break_minutes, o.leave_minutes
     FROM shift_assignment a JOIN shift_template x ON x.id = a.shift_template_id
     LEFT JOIN employment_history h ON h.employee_id = a.employee_id AND h.valid_from <= a.business_date
       AND (h.valid_to IS NULL OR h.valid_to > a.business_date)
     LEFT JOIN department d ON d.id = h.department_id
     CROSS JOIN LATERAL (SELECT (a.business_date + x.start_time) AT TIME ZONE x.tz AS lo,
         (a.business_date + CASE WHEN x.end_time > x.start_time THEN 0 ELSE 1 END + x.end_time) AT TIME ZONE x.tz AS hi) w
     CROSS JOIN LATERAL (
       SELECT COALESCE(sum(EXTRACT(EPOCH FROM least(l.end_at, w.hi) - greatest(l.start_at, w.lo))) / 60, 0)::int AS leave_minutes
       FROM leave_request l
       WHERE l.employee_id = a.employee_id AND l.status = 'approved' AND l.start_at < w.hi AND l.end_at > w.lo) o
     WHERE a.company_id = $1 AND a.employee_id = ANY($2::uuid[]) AND a.business_date BETWEEN $3::date AND $4::date
       AND (a.employee_id = $5 OR $6 OR d.id = ANY($7::uuid[]) OR d.branch_id = ANY($8::uuid[]))
       AND NOT EXISTS (SELECT 1 FROM employee g WHERE g.id = a.employee_id AND g.terminated_on <= a.business_date)
     ORDER BY a.business_date, x.start_time, a.id`,
    [actor.companyId, employeeIds, week.from, week.to, ...scope],
  );
  for (const r of shifts.rows)
    out.get(r.employee_id)?.shifts.push({
      date: r.date,
      name: r.name,
      start: r.start,
      end: r.end,
      minutes: Math.max(0, shiftMinutes(r.start, r.end) - r.break_minutes - r.leave_minutes),
    });
  const leaves = await db.query<{
    employee_id: string;
    date: string;
    visible: boolean;
    from: string;
    to: string | null;
    all_day: boolean;
  }>(
    `SELECT l.employee_id, d.day AS date, v.visible, to_char(greatest(l.start_at, d.lo) AT TIME ZONE $10, 'HH24:MI') AS "from",
            CASE WHEN l.end_at < d.hi THEN to_char(l.end_at AT TIME ZONE $10, 'HH24:MI') END AS "to", (l.start_at <= d.lo AND l.end_at >= d.hi) AS all_day
     FROM leave_request l
     JOIN (SELECT g::date AS day, g::date::timestamp AT TIME ZONE $10 AS lo, (g::date + 1)::timestamp AT TIME ZONE $10 AS hi
           FROM generate_series($3::date::timestamp, $4::date::timestamp, interval '1 day') g) d
       ON l.start_at < d.hi AND l.end_at > d.lo
     CROSS JOIN LATERAL (SELECT (l.employee_id = $5 OR $6 OR EXISTS (
         SELECT 1 FROM employment_history h JOIN department p ON p.id = h.department_id
         WHERE h.employee_id = l.employee_id AND h.valid_from <= d.day AND (h.valid_to IS NULL OR h.valid_to > d.day)
           AND (p.id = ANY($7::uuid[]) OR p.branch_id = ANY($8::uuid[])))) IS TRUE AS visible) v
     WHERE l.company_id = $1 AND l.employee_id = ANY($2::uuid[]) AND l.status = 'approved'
       AND (v.visible OR l.employee_id = ANY($9::uuid[]))
     ORDER BY d.day, l.start_at, l.id`,
    [actor.companyId, employeeIds, week.from, week.to, ...scope, memberIds, BUSINESS_TZ],
  );
  for (const r of leaves.rows)
    out.get(r.employee_id)?.leaves.push({
      date: r.date,
      hours: r.visible ? { from: r.from, to: r.to, allDay: r.all_day } : null,
    });
  return out;
}

// ---- Việc --------------------------------------------------------------------------------------------------------------

export interface PlanTask {
  id: string;
  title: string;
  status: TaskStatus;
  version: number;
  priority: number;
  due_date: string | null;
  estimate_minutes: number | null;
  project_id: string;
  project_name: string;
  responsible_employee_id: string;
  responsible_name: string;
  acceptance_criteria: string | null;
  requires_acceptance: boolean;
}

/** `from`…`to`: hạn trong khoảng, trừ việc đã huỷ. `backlogBefore`: việc mở có hạn trước ngày này hoặc chưa có hạn. */
type PlanRange = PlanWeek | { backlogBefore: string };

/**
 * Việc trong kế hoạch, theo hạn. Mọi bộ lọc là tham số (null = không lọc). `worker`: việc người đó thực hiện hoặc phối hợp, ở dự án
 * người đó còn đọc được (cùng luật với `listProjects`).
 */
async function planTasks(
  db: Queryable,
  actor: ActorContext,
  range: PlanRange,
  f: {
    worker?: string;
    projectIds?: readonly string[];
    responsibleIds?: readonly string[];
    /** Chỉ việc còn mở của người KHÔNG thuộc danh sách này. */
    openOutside?: readonly string[];
  },
  page: PageRequest,
): Promise<Page<PlanTask>> {
  const read = projectScope(actor, ["project.read", "project.manage"]);
  const backlog = "backlogBefore" in range;
  const { rows } = await db.query<PlanTask>(
    `SELECT t.id, t.title, t.status, t.version, t.priority, t.due_date, t.estimate_minutes, t.project_id, p.name AS project_name,
            t.responsible_employee_id, r.full_name AS responsible_name, t.acceptance_criteria, t.requires_acceptance
     FROM task t JOIN project p ON p.id = t.project_id JOIN employee r ON r.id = t.responsible_employee_id
     WHERE t.company_id = $1 AND t.status <> 'cancelled'
       AND (($2 AND t.status <> 'done' AND (t.due_date IS NULL OR t.due_date < $3::date))
            OR (NOT $2 AND t.due_date BETWEEN $3::date AND $4::date))
       AND ($5::uuid IS NULL OR (
         (t.responsible_employee_id = $5 OR EXISTS (SELECT 1 FROM task_collaborator c WHERE c.task_id = t.id AND c.employee_id = $5))
         AND ($6 OR t.project_id = ANY($7::uuid[]) OR p.manager_employee_id = $5
              OR EXISTS (SELECT 1 FROM project_member m WHERE m.project_id = t.project_id AND m.employee_id = $5))))
       AND ($8::uuid[] IS NULL OR t.project_id = ANY($8::uuid[]))
       AND ($9::uuid[] IS NULL OR t.responsible_employee_id = ANY($9::uuid[]))
       AND ($10::uuid[] IS NULL OR (t.status <> 'done' AND t.responsible_employee_id <> ALL($10::uuid[])))
     ORDER BY t.due_date NULLS LAST, t.priority, t.id LIMIT $11 OFFSET $12`,
    [
      actor.companyId,
      backlog,
      backlog ? range.backlogBefore : range.from,
      backlog ? null : range.to,
      f.worker ?? null,
      read.all,
      read.ids,
      f.projectIds ?? null,
      f.responsibleIds ?? null,
      f.openOutside ?? null,
      fetchLimit(page),
      page.offset,
    ],
  );
  return toPage(rows, page);
}

export interface Workload {
  /** Tổng ước lượng của việc còn mở, hạn trong tuần, mà người đó THỰC HIỆN (không tính việc phối hợp). */
  estimateMinutes: number;
  /** Giờ ca nhìn thấy, đã trừ nghỉ giữa ca và nghỉ đã duyệt. */
  shiftMinutes: number;
  overload: boolean;
}

/** Tính ở CSDL trên mọi dự án trong `projectIds` (null = mọi dự án), không theo bộ lọc hay trần dòng của danh sách đang hiện. */
async function estimates(
  db: Queryable,
  companyId: string,
  week: PlanWeek,
  employeeIds: readonly string[],
  projectIds: readonly string[] | null,
): Promise<Map<string, number>> {
  const { rows } = await db.query<{ id: string; minutes: number }>(
    `SELECT responsible_employee_id AS id, sum(estimate_minutes)::int AS minutes FROM task
     WHERE company_id = $1 AND responsible_employee_id = ANY($2::uuid[]) AND status NOT IN ('done', 'cancelled')
       AND due_date BETWEEN $3::date AND $4::date AND estimate_minutes IS NOT NULL
       AND ($5::uuid[] IS NULL OR project_id = ANY($5::uuid[]))
     GROUP BY responsible_employee_id`,
    [companyId, employeeIds, week.from, week.to, projectIds],
  );
  return new Map(rows.map((r) => [r.id, r.minutes]));
}

/** Không có ca, hoặc không được xem ca → không kết luận quá tải. Có ca mà nghỉ hết → mọi việc còn lại đều là quá tải. */
function workload(estimateMinutes: number, a: Availability): Workload {
  const shift = a.shifts.reduce((s, x) => s + x.minutes, 0);
  return { estimateMinutes, shiftMinutes: shift, overload: a.shifts.length > 0 && estimateMinutes > shift };
}

export interface MyWeek extends Availability, Workload {
  /** Việc có hạn trong tuần (trừ việc đã huỷ). */
  tasks: Page<PlanTask>;
  /** Việc tồn: đang mở, hạn trước tuần hoặc chưa có hạn. */
  backlog: Page<PlanTask>;
  /** Phản hồi của chính mình còn chờ xử lý. */
  feedback: PlanFeedback[];
}

/** Kế hoạch tuần của chính actor: việc mình thực hiện hoặc phối hợp. Tài khoản không gắn hồ sơ nhân viên → null. */
export async function myWeek(db: Queryable, actor: ActorContext, week: PlanWeek): Promise<MyWeek | null> {
  const me = actor.employeeId;
  if (!me) return null;
  const tasks = await planTasks(db, actor, week, { worker: me }, MAX_PAGE);
  const backlog = await planTasks(db, actor, { backlogBefore: week.from }, { worker: me }, MAX_PAGE);
  const a = (await availability(db, actor, [me], [], week)).get(me)!;
  const feedback = await pendingFeedback(db, {
    taskIds: [...tasks.items, ...backlog.items].map((x) => x.id),
    projectIds: null,
    userId: actor.userId,
  });
  const estimate = (await estimates(db, actor.companyId, week, [me], null)).get(me) ?? 0;
  return { ...a, ...workload(estimate, a), tasks, backlog, feedback: feedback.items };
}

// ---- Của nhóm ----------------------------------------------------------------------------------------------------------

export interface PlanProject {
  id: string;
  code: string;
  name: string;
  can_manage: boolean;
}
export interface PlanMilestone {
  id: string;
  name: string;
  due_date: string;
  project_id: string;
  project_name: string;
}
export interface PlanPerson extends PersonRow, Availability, Workload {
  /** Ngày đầu tiên không còn làm việc, nếu đã hẹn nghỉ. */
  terminatedOn: string | null;
  tasks: PlanTask[];
}
export interface TeamWeek {
  /** Dự án đang lọc; null = mọi dự án đọc được. */
  project: PlanProject | null;
  managed: PlanProject[];
  milestones: Page<PlanMilestone>;
  backlog: Page<PlanTask>;
  people: Page<PlanPerson>;
  /** Việc trong tuần của những người đang hiện vượt trần truy vấn: danh sách chưa đủ (tổng ước lượng vẫn đủ). */
  tasksCut: boolean;
  /** Việc mở, hạn trong tuần, của người không thuộc `people` ở mọi trang (đã nghỉ việc, ngoài phạm vi): không được biến mất im lặng. */
  unlisted: Page<PlanTask>;
  feedback: Page<PlanFeedback>;
  /** Người giao được theo dự án, cho các việc tồn và việc `unlisted` đang hiện ở dự án mình quản lý. */
  assignable: Map<string, PersonRow[]>;
}

/** Dự án chưa đóng mà actor đọc được (cùng luật với `listProjects`), kèm có quản lý hay không. Id dùng để lọc nên trả trọn. */
async function planProjects(db: Queryable, actor: ActorContext): Promise<PlanProject[]> {
  const read = projectScope(actor, ["project.read", "project.manage"]);
  const manage = projectScope(actor, ["project.manage"]);
  const { rows } = await db.query<PlanProject>(
    `SELECT p.id, p.code, p.name, ($5 OR p.id = ANY($6::uuid[]) OR p.manager_employee_id = $4) IS TRUE AS can_manage
     FROM project p WHERE p.company_id = $1 AND p.status <> 'closed'
       AND ($2 OR p.id = ANY($3::uuid[]) OR p.manager_employee_id = $4
            OR EXISTS (SELECT 1 FROM project_member m WHERE m.project_id = p.id AND m.employee_id = $4))
     ORDER BY p.code, p.id`,
    [actor.companyId, read.all, read.ids, actor.employeeId, manage.all, manage.ids],
  );
  return rows;
}

/** Vai trò mở được kế hoạch tuần của nhóm, chưa xét người chỉ quản lý một dự án cụ thể (cần đọc CSDL: `canOpenTeamPlan`). */
export const teamPlanByRole = (actor: ActorContext): boolean =>
  canSomewhere(actor, "project.manage") ||
  (canSomewhere(actor, "attendance.read") && canSomewhere(actor, "project.read"));

const opensTeamPlan = (actor: ActorContext, projects: readonly PlanProject[]): boolean =>
  teamPlanByRole(actor) || projects.some((p) => p.can_manage);

/** Có mở được kế hoạch tuần của nhóm không (để hiện liên kết; `teamWeek` tự kiểm lại). */
export async function canOpenTeamPlan(db: Queryable, actor: ActorContext): Promise<boolean> {
  return opensTeamPlan(actor, await planProjects(db, actor));
}

export async function teamWeek(
  db: Queryable,
  actor: ActorContext,
  week: PlanWeek,
  opts: { projectId?: string | null; backlog: PageRequest; people: PageRequest },
): Promise<TeamWeek> {
  const projects = await planProjects(db, actor);
  const project = opts.projectId ? (projects.find((p) => p.id === opts.projectId) ?? null) : null;
  if (!opensTeamPlan(actor, projects) || (opts.projectId && !project))
    throw new AppError("NOT_FOUND", 404, tr("err.work.khongTimThayDuAn"));
  const shown = (project ? [project] : projects).map((p) => p.id);
  const managed = projects.filter((p) => p.can_manage);
  const managedIds = managed.map((p) => p.id);
  const c = actor.companyId;

  const fifty: PageRequest = { limit: 50, offset: 0 };
  const milestones = await db.query<PlanMilestone>(
    `SELECT m.id, m.name, m.due_date, m.project_id, p.name AS project_name FROM milestone m JOIN project p ON p.id = m.project_id
     WHERE m.company_id = $1 AND m.project_id = ANY($2::uuid[]) AND m.achieved_at IS NULL AND m.due_date <= $3::date
     ORDER BY m.due_date, m.name, m.id LIMIT $4`,
    [c, shown, week.to, fetchLimit(fifty)],
  );
  const backlog = await planTasks(
    db,
    actor,
    { backlogBefore: week.from },
    { projectIds: shown },
    opts.backlog,
  );

  // Đọc trọn (id, tên) rồi cắt trang ở đây: cần đủ danh sách để biết việc nào thuộc người không có trong đó.
  const s = scopeFilterOf(actor, "attendance.read");
  const today = localDate(new Date());
  const peopleRows = await db.query<PersonRow & { member: boolean; terminated_on: string | null }>(
    `SELECT e.id, e.code, e.full_name AS name, m.member, e.terminated_on FROM employee e
     CROSS JOIN LATERAL (SELECT EXISTS (
       SELECT 1 FROM project_member x WHERE x.employee_id = e.id AND x.project_id = ANY($4::uuid[])) AS member) m
     WHERE e.company_id = $1 AND (e.terminated_on IS NULL OR e.terminated_on > greatest($2::date, $9::date))
       AND (m.member OR $5 OR EXISTS (
         SELECT 1 FROM employment_history h JOIN department d ON d.id = h.department_id
         WHERE h.employee_id = e.id AND h.valid_from <= $3::date AND (h.valid_to IS NULL OR h.valid_to > $2::date)
           AND (d.id = ANY($6::uuid[]) OR d.branch_id = ANY($7::uuid[]))))
       AND ($8::uuid IS NULL OR EXISTS (SELECT 1 FROM project_member y WHERE y.employee_id = e.id AND y.project_id = $8))
     ORDER BY e.full_name, e.id`,
    [c, week.from, week.to, managedIds, s.all, s.departmentIds, s.branchIds, project?.id ?? null, today],
  );
  const { offset } = opts.people;
  const people = toPage(peopleRows.rows.slice(offset, offset + fetchLimit(opts.people)), opts.people);
  const ids = people.items.map((p) => p.id);
  const members = people.items.filter((p) => p.member).map((p) => p.id);
  const free = await availability(db, actor, ids, members, week);
  const due = await planTasks(db, actor, week, { projectIds: shown, responsibleIds: ids }, MAX_PAGE);
  // Tải việc tính trên mọi dự án đọc được, kể cả khi đang lọc một dự án: lọc chỉ để hiển thị.
  const estimate = await estimates(
    db,
    c,
    week,
    ids,
    projects.map((p) => p.id),
  );
  const unlisted = await planTasks(
    db,
    actor,
    week,
    { projectIds: shown, openOutside: peopleRows.rows.map((p) => p.id) },
    fifty,
  );
  const feedback = await pendingFeedback(db, {
    taskIds: null,
    projectIds: managedIds.filter((id) => shown.includes(id)),
    userId: null,
  });

  const assignable = new Map<string, PersonRow[]>();
  const candidates = await db.query<PersonRow & { project_id: string }>(
    `SELECT x.project_id, x.id, x.code, x.name FROM (
       SELECT m.project_id, e.id, e.code, e.full_name AS name,
              row_number() OVER (PARTITION BY m.project_id ORDER BY e.full_name, e.id) AS rn
       FROM project_member m JOIN employee e ON e.id = m.employee_id
       WHERE m.project_id = ANY($1::uuid[]) AND (e.terminated_on IS NULL OR e.terminated_on > $2::date)) x
     WHERE x.rn <= $3 ORDER BY x.project_id, x.rn`,
    [
      managedIds.filter((id) => [...backlog.items, ...unlisted.items].some((t) => t.project_id === id)),
      today,
      MAX_PAGE.limit,
    ],
  );
  for (const { project_id, ...p } of candidates.rows)
    assignable.set(project_id, [...(assignable.get(project_id) ?? []), p]);

  return {
    project,
    managed,
    milestones: toPage(milestones.rows, fifty),
    backlog,
    people: {
      ...people,
      items: people.items.map(({ id, code, name, terminated_on }) => {
        const a = free.get(id)!;
        const tasks = due.items.filter((x) => x.responsible_employee_id === id);
        const load = workload(estimate.get(id) ?? 0, a);
        return { id, code, name, terminatedOn: terminated_on, ...a, tasks, ...load };
      }),
    },
    tasksCut: due.next_offset !== null,
    unlisted,
    feedback,
    assignable,
  };
}
