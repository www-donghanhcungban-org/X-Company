// Danh sách đọc của dự án (SPEC-work F-007/F-008). Mọi hàm nhận `projectId` đều kiểm quyền đọc trước (không có → 404); danh sách
// dự án lọc trong SQL đúng bằng luật `projectAccess().canRead`, nên phân trang không cắt nhầm dòng người dùng được xem.
import { can, type Action, type ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { BUSINESS_TZ, localDate } from "../nen/time.ts";
import { fetchLimit, MAX_PAGE, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { requireProjectRead, type ProjectAccess } from "./tasks.ts";

/** Dự án mà grant của actor mở ra cho một trong các quyền: mọi dự án của công ty, hoặc danh sách id (grant phạm vi dự án). */
export function projectScope(
  actor: ActorContext,
  actions: readonly Action[],
): { all: boolean; ids: string[] } {
  const allowed = (projectId?: string) =>
    actions.some((a) => can(actor, a, { companyId: actor.companyId, projectId }));
  const ids = actor.grants.flatMap((g) => (g.scopeType === "project" && g.scopeId ? [g.scopeId] : []));
  return { all: allowed(), ids: [...new Set(ids)].filter((id) => allowed(id)) };
}

export type ProjectStatus = "active" | "on_hold" | "closed";

export interface ProjectRow {
  id: string;
  code: string;
  name: string;
  status: ProjectStatus;
  manager_name: string;
  start_date: string | null;
  due_date: string | null;
  open_tasks: number;
}

/** Dự án actor đọc được: thành viên, quản lý, hoặc grant project.read/project.manage. Đang chạy đứng trước. */
export async function listProjects(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest = MAX_PAGE,
): Promise<Page<ProjectRow>> {
  const scope = projectScope(actor, ["project.read", "project.manage"]);
  const { rows } = await db.query<ProjectRow>(
    `SELECT p.id, p.code, p.name, p.status, e.full_name AS manager_name, p.start_date, p.due_date,
            (SELECT count(*)::int FROM task t WHERE t.project_id = p.id AND t.status NOT IN ('done', 'cancelled')) AS open_tasks
     FROM project p JOIN employee e ON e.id = p.manager_employee_id
     WHERE p.company_id = $1
       AND ($2 OR p.id = ANY($3::uuid[]) OR p.manager_employee_id = $4
            OR EXISTS (SELECT 1 FROM project_member m WHERE m.project_id = p.id AND m.employee_id = $4))
     ORDER BY p.status = 'closed', p.code, p.id LIMIT $5 OFFSET $6`,
    [actor.companyId, scope.all, scope.ids, actor.employeeId, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

/** Người không quản lý dự án nhưng đổi được quản lý: tạo được dự án trong công ty, và quản lý hiện tại đã nghỉ việc. */
export async function mayReplaceManager(
  db: Queryable,
  actor: ActorContext,
  projectId: string,
): Promise<boolean> {
  if (!can(actor, "project.create", { companyId: actor.companyId, projectId })) return false;
  const { rows } = await db.query(
    `SELECT 1 FROM project p JOIN employee e ON e.id = p.manager_employee_id
      WHERE p.company_id = $1 AND p.id = $2 AND e.terminated_on <= $3::date`,
    [actor.companyId, projectId, localDate(new Date())],
  );
  return rows.length > 0;
}

export interface ProjectDetail {
  id: string;
  code: string;
  name: string;
  status: ProjectStatus;
  managerEmployeeId: string;
  managerName: string;
  startDate: string | null;
  dueDate: string | null;
  version: number;
  access: ProjectAccess;
  /** Chỉ đổi được quản lý, vì quản lý hiện tại đã nghỉ việc. Người quản lý dự án đổi ở màn sửa dự án. */
  canReplaceManager: boolean;
}

export async function projectDetail(
  db: Queryable,
  actor: ActorContext,
  projectId: string,
): Promise<ProjectDetail> {
  const access = await requireProjectRead(db, actor, projectId);
  const { rows } = await db.query<{
    code: string;
    name: string;
    status: ProjectStatus;
    manager_employee_id: string;
    manager_name: string;
    start_date: string | null;
    due_date: string | null;
    version: number;
  }>(
    `SELECT p.code, p.name, p.status, p.manager_employee_id, e.full_name AS manager_name, p.start_date, p.due_date, p.version
     FROM project p JOIN employee e ON e.id = p.manager_employee_id WHERE p.company_id = $1 AND p.id = $2`,
    [actor.companyId, projectId],
  );
  const p = rows[0]!;
  return {
    id: projectId,
    code: p.code,
    name: p.name,
    status: p.status,
    managerEmployeeId: p.manager_employee_id,
    managerName: p.manager_name,
    startDate: p.start_date,
    dueDate: p.due_date,
    version: p.version,
    access,
    canReplaceManager: !access.canManage && (await mayReplaceManager(db, actor, projectId)),
  };
}

export interface PersonRow {
  id: string;
  code: string;
  name: string;
}

/** Thành viên dự án (kể cả người đã nghỉ việc: còn phải gỡ hoặc chuyển việc). `active` = còn làm việc. */
export async function listMembers(
  db: Queryable,
  actor: ActorContext,
  projectId: string,
  page: PageRequest = MAX_PAGE,
): Promise<Page<PersonRow & { active: boolean }>> {
  await requireProjectRead(db, actor, projectId);
  const { rows } = await db.query<PersonRow & { active: boolean }>(
    `SELECT e.id, e.code, e.full_name AS name, (e.terminated_on IS NULL OR e.terminated_on > $2::date) AS active
     FROM project_member m JOIN employee e ON e.id = m.employee_id
     WHERE m.project_id = $1 ORDER BY e.full_name, e.id LIMIT $3 OFFSET $4`,
    [projectId, localDate(new Date()), fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

/**
 * Nhân viên còn làm việc để chọn vào dự án, chính mình đứng đầu, rồi theo tên. Chỉ trả tên + mã (danh bạ công ty, `org.read` của
 * mọi vai trò); nơi gọi là màn hình đã kiểm quyền tạo/quản lý dự án. `projectId`: bỏ người đã là thành viên.
 */
export async function listPeople(
  db: Queryable,
  actor: ActorContext,
  projectId: string | null = null,
  page: PageRequest = MAX_PAGE,
): Promise<Page<PersonRow>> {
  const { rows } = await db.query<PersonRow>(
    `SELECT e.id, e.code, e.full_name AS name FROM employee e
     WHERE e.company_id = $1 AND (e.terminated_on IS NULL OR e.terminated_on > $2::date)
       AND ($3::uuid IS NULL OR NOT EXISTS (SELECT 1 FROM project_member m WHERE m.project_id = $3 AND m.employee_id = e.id))
     ORDER BY (e.id = $4) DESC NULLS LAST, e.full_name, e.id LIMIT $5 OFFSET $6`,
    [actor.companyId, localDate(new Date()), projectId, actor.employeeId, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

export interface WorkPackageRow {
  id: string;
  parentId: string | null;
  code: string;
  name: string;
  depth: number;
  leaf: boolean;
  tasks: number;
}

/** Cây hạng mục theo thứ tự duyệt (cha ngay trước con). Số hạng mục có trần `PLAN_ITEMS_MAX` nên trả trọn. */
export async function listWorkPackages(
  db: Queryable,
  actor: ActorContext,
  projectId: string,
): Promise<WorkPackageRow[]> {
  await requireProjectRead(db, actor, projectId);
  const { rows } = await db.query<{
    id: string;
    parent_id: string | null;
    code: string;
    name: string;
    tasks: number;
  }>(
    `SELECT w.id, w.parent_id, w.code, w.name,
            (SELECT count(*)::int FROM task t WHERE t.work_package_id = w.id AND t.status <> 'cancelled') AS tasks
     FROM work_package w WHERE w.project_id = $1 ORDER BY w.code, w.id`,
    [projectId],
  );
  const children = new Map<string | null, typeof rows>();
  for (const w of rows) children.set(w.parent_id, [...(children.get(w.parent_id) ?? []), w]);
  const out: WorkPackageRow[] = [];
  const visit = (parent: string | null, depth: number) => {
    for (const w of children.get(parent) ?? []) {
      const leaf = !children.has(w.id);
      out.push({ id: w.id, parentId: parent, code: w.code, name: w.name, depth, leaf, tasks: w.tasks });
      visit(w.id, depth + 1);
    }
  };
  visit(null, 0);
  return out;
}

export interface MilestoneItem {
  id: string;
  name: string;
  due_date: string;
  baseline_due_date: string | null;
  achieved: boolean;
  version: number;
}

/** Mốc bàn giao theo hạn. Số mốc có trần `PLAN_ITEMS_MAX` nên trả trọn. */
export async function listMilestones(
  db: Queryable,
  actor: ActorContext,
  projectId: string,
): Promise<MilestoneItem[]> {
  await requireProjectRead(db, actor, projectId);
  const { rows } = await db.query<MilestoneItem>(
    `SELECT id, name, due_date, baseline_due_date, achieved_at IS NOT NULL AS achieved, version
     FROM milestone WHERE project_id = $1 ORDER BY due_date, name, id`,
    [projectId],
  );
  return rows;
}

export interface BaselineRow {
  id: string;
  version: number;
  status: "proposed" | "approved" | "rejected";
  weights: Record<string, number>;
  reason: string;
  decision_note: string | null;
  proposed_by_user_id: string;
  proposed_by: string | null;
  approved_by: string | null;
  created_at: Date;
  /** Còn duyệt được: đang chờ, chưa có bản mới hơn được duyệt, mọi hạng mục có trọng số còn là lá — cùng luật với `decideBaseline`. */
  approvable: boolean;
}

export async function listBaselines(
  db: Queryable,
  actor: ActorContext,
  projectId: string,
  page: PageRequest = MAX_PAGE,
): Promise<Page<BaselineRow>> {
  await requireProjectRead(db, actor, projectId);
  const { rows } = await db.query<BaselineRow>(
    `SELECT b.id, b.version, b.status, b.weights, b.reason, b.decision_note, b.proposed_by_user_id, u.display_name AS proposed_by,
            a.display_name AS approved_by, b.created_at,
            (b.status = 'proposed'
             AND NOT EXISTS (SELECT 1 FROM plan_baseline n WHERE n.project_id = b.project_id AND n.status = 'approved' AND n.version > b.version)
             AND NOT EXISTS (SELECT 1 FROM work_package c WHERE c.project_id = b.project_id AND b.weights ? c.parent_id::text)) AS approvable
     FROM plan_baseline b LEFT JOIN app_user u ON u.id = b.proposed_by_user_id LEFT JOIN app_user a ON a.id = b.approved_by_user_id
     WHERE b.project_id = $1 ORDER BY b.version DESC LIMIT $2 OFFSET $3`,
    [projectId, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

export interface ProjectTaskRow {
  id: string;
  title: string;
  status: string;
  due_date: string | null;
  priority: number;
  reported_pct: number;
  responsible_name: string;
  /** Người thực hiện có đơn nghỉ đã duyệt trùng ngày hạn; chỉ tính cho người quản lý dự án (dữ liệu nghỉ của người khác). */
  on_leave: boolean;
}

/** Việc của dự án: việc mở trước, rồi theo hạn. */
export async function listProjectTasks(
  db: Queryable,
  actor: ActorContext,
  projectId: string,
  page: PageRequest = MAX_PAGE,
): Promise<Page<ProjectTaskRow>> {
  const a = await requireProjectRead(db, actor, projectId);
  const { rows } = await db.query<ProjectTaskRow>(
    `SELECT t.id, t.title, t.status, t.due_date, t.priority, t.reported_pct, e.full_name AS responsible_name,
            ($2 AND t.status NOT IN ('done', 'cancelled') AND EXISTS (
               SELECT 1 FROM leave_request l WHERE l.employee_id = t.responsible_employee_id AND l.status = 'approved'
                 AND tstzrange(l.start_at, l.end_at, '[)') && tstzrange(t.due_date::timestamp AT TIME ZONE $3,
                                                                       (t.due_date + 1)::timestamp AT TIME ZONE $3, '[)'))) IS TRUE AS on_leave
     FROM task t JOIN employee e ON e.id = t.responsible_employee_id
     WHERE t.project_id = $1
     ORDER BY t.status IN ('done', 'cancelled'), t.due_date NULLS LAST, t.priority, t.created_at, t.id LIMIT $4 OFFSET $5`,
    [projectId, a.canManage, BUSINESS_TZ, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}
