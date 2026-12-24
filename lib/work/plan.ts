// Kế hoạch dự án (SPEC-work §Mô hình): sửa dự án, gỡ thành viên, mốc bàn giao. Quyền theo `projectAccess` (quản lý dự án hoặc
// `project.manage`); không đọc được dự án → 404, đọc được mà không quản lý → 403.
import { appendAudit } from "../audit/index.ts";
import { can, type ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { t as tr } from "../i18n/index.ts";
import { mayReplaceManager } from "./project-read.ts";
import {
  createWorkPackage,
  requireAssignableManager,
  requireProjectManage,
  requireProjectRead,
} from "./tasks.ts";

/** Trần số mốc/hạng mục mỗi dự án: danh sách kế hoạch hiện trọn trên một trang (đề xuất trọng số cần thấy mọi hạng mục lá). */
export const PLAN_ITEMS_MAX = 200;

const conflict = (currentVersion: number) =>
  new AppError("VERSION_CONFLICT", 409, tr("err.work.duLieuDaDuocNguoiKhac"), { currentVersion });

const noManage = (projectId: string) =>
  new AppError("FORBIDDEN", 403, tr("err.shared.banKhongCoQuyenThucHien"), {
    action: "project.manage",
    object: { type: "project", id: projectId },
  });

function audit(
  tx: Queryable,
  actor: ActorContext,
  action: string,
  objectType: string,
  objectId: string,
  extra: { before?: unknown; after?: unknown; reason?: string | null } = {},
) {
  return appendAudit(tx, {
    actorUserId: actor.userId,
    companyId: actor.companyId,
    action,
    objectType,
    objectId,
    before: extra.before,
    after: extra.after,
    reason: extra.reason ?? null,
  });
}

export interface ProjectChanges {
  name: string;
  managerEmployeeId: string;
  startDate: string | null;
  dueDate: string | null;
  status: "active" | "on_hold" | "closed";
}

/** Sửa dự án (kèm phiên bản). Đóng dự án khi còn việc mở → 409: việc mở sẽ biến khỏi dashboard mà không ai xử lý. */
export async function updateProject(
  tx: Queryable,
  actor: ActorContext,
  projectId: string,
  expectedVersion: number,
  next: ProjectChanges,
  reason: string,
): Promise<number> {
  await requireProjectManage(tx, actor, projectId);
  const { rows } = await tx.query<{
    name: string;
    manager_employee_id: string;
    start_date: string | null;
    due_date: string | null;
    status: string;
    version: number;
  }>(
    "SELECT name, manager_employee_id, start_date, due_date, status, version FROM project WHERE company_id = $1 AND id = $2 FOR UPDATE",
    [actor.companyId, projectId],
  );
  const p = rows[0]!;
  if (p.version !== expectedVersion) throw conflict(p.version);
  if (next.startDate !== null && next.dueDate !== null && next.dueDate < next.startDate)
    throw new AppError("VALIDATION", 422, tr("err.work.ngayDuAnKhongHopLe"));
  if (next.status === "closed" && p.status !== "closed") {
    const open = await tx.query(
      "SELECT 1 FROM task WHERE project_id = $1 AND status NOT IN ('done', 'cancelled') LIMIT 1",
      [projectId],
    );
    if ((open.rowCount ?? 0) > 0)
      throw new AppError("PROJECT_HAS_OPEN_TASKS", 409, tr("err.work.duAnConViecMo"));
  }
  if (next.managerEmployeeId !== p.manager_employee_id) {
    await requireAssignableManager(tx, actor.companyId, next.managerEmployeeId);
    await tx.query(
      "INSERT INTO project_member (company_id, project_id, employee_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [actor.companyId, projectId, next.managerEmployeeId],
    );
  }
  const u = await tx.query<{ version: number }>(
    `UPDATE project SET name = $2, manager_employee_id = $3, start_date = $4, due_date = $5, status = $6, version = version + 1
     WHERE id = $1 RETURNING version`,
    [projectId, next.name, next.managerEmployeeId, next.startDate, next.dueDate, next.status],
  );
  await audit(tx, actor, "project.update", "project", projectId, {
    before: {
      name: p.name,
      managerEmployeeId: p.manager_employee_id,
      startDate: p.start_date,
      dueDate: p.due_date,
      status: p.status,
    },
    after: next,
    reason,
  });
  return u.rows[0]!.version;
}

/**
 * Đổi quản lý khi quản lý đã nghỉ việc (S-WK-86): ngoài người quản lý được dự án, người tạo được dự án (`project.create`) cũng làm được,
 * không thì dự án của người đã nghỉ không ai nhận nổi. Ngoại lệ chỉ đổi người, không mở các trường khác.
 */
export async function replaceProjectManager(
  tx: Queryable,
  actor: ActorContext,
  projectId: string,
  input: { managerEmployeeId: string; version: number; reason: string },
): Promise<number> {
  const a = await requireProjectRead(tx, actor, projectId);
  const { rows } = await tx.query<{ manager_employee_id: string; version: number }>(
    "SELECT manager_employee_id, version FROM project WHERE company_id = $1 AND id = $2 FOR UPDATE",
    [actor.companyId, projectId],
  );
  const p = rows[0]!;
  // Phiên bản trước quyền: người tới sau thấy "đã đổi" thay vì "không có quyền" (quản lý mới còn làm việc nên ngoại lệ đã hết).
  if (!a.canManage && !can(actor, "project.create", { companyId: actor.companyId, projectId }))
    throw noManage(projectId);
  if (p.version !== input.version) throw conflict(p.version);
  if (!a.canManage && !(await mayReplaceManager(tx, actor, projectId))) throw noManage(projectId);
  await requireAssignableManager(tx, actor.companyId, input.managerEmployeeId);
  await tx.query(
    "INSERT INTO project_member (company_id, project_id, employee_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    [actor.companyId, projectId, input.managerEmployeeId],
  );
  const u = await tx.query<{ version: number }>(
    "UPDATE project SET manager_employee_id = $2, version = version + 1 WHERE id = $1 RETURNING version",
    [projectId, input.managerEmployeeId],
  );
  await audit(tx, actor, "project.replace_manager", "project", projectId, {
    before: { managerEmployeeId: p.manager_employee_id },
    after: { managerEmployeeId: input.managerEmployeeId },
    reason: input.reason,
  });
  return u.rows[0]!.version;
}

/**
 * Gỡ thành viên: mất quyền xem dự án ngay. Chặn khi người đó là quản lý dự án hoặc còn việc mở (thực hiện, nghiệm thu, phối hợp).
 * Khoá dòng thành viên trước khi đếm: giao việc đồng thời (`requireMembers` giữ FOR SHARE) phải chờ, không lọt việc cho người đã gỡ.
 */
export async function removeMember(
  tx: Queryable,
  actor: ActorContext,
  projectId: string,
  employeeId: string,
): Promise<void> {
  const a = await requireProjectManage(tx, actor, projectId);
  const m = await tx.query(
    "SELECT 1 FROM project_member WHERE project_id = $1 AND employee_id = $2 FOR UPDATE",
    [projectId, employeeId],
  );
  if ((m.rowCount ?? 0) === 0) throw new AppError("NOT_FOUND", 404, tr("err.work.khongPhaiThanhVien"));
  if (a.managerEmployeeId === employeeId)
    throw new AppError("MEMBER_IS_MANAGER", 409, tr("err.work.khongGoQuanLyDuAn"));
  const busy = await tx.query(
    `SELECT 1 FROM task t WHERE t.project_id = $1 AND t.status NOT IN ('done', 'cancelled')
       AND (t.responsible_employee_id = $2 OR t.reviewer_employee_id = $2
            OR EXISTS (SELECT 1 FROM task_collaborator c WHERE c.task_id = t.id AND c.employee_id = $2)) LIMIT 1`,
    [projectId, employeeId],
  );
  if ((busy.rowCount ?? 0) > 0)
    throw new AppError("MEMBER_HAS_OPEN_TASKS", 409, tr("err.work.thanhVienConViecMo"));
  await tx.query("DELETE FROM project_member WHERE project_id = $1 AND employee_id = $2", [
    projectId,
    employeeId,
  ]);
  await audit(tx, actor, "project.remove_member", "project", projectId, { before: { employeeId } });
}

/** Tạo mốc; hạn đầu tiên cũng là hạn gốc (`baseline_due_date`) nên lùi hạn về sau luôn hiện số ngày trễ. */
export async function createMilestone(
  tx: Queryable,
  actor: ActorContext,
  projectId: string,
  m: { name: string; dueDate: string },
): Promise<string> {
  await requireProjectManage(tx, actor, projectId);
  await requirePlanRoom(tx, projectId, "milestone");
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO milestone (company_id, project_id, name, due_date, baseline_due_date)
     VALUES ($1, $2, $3, $4, $4) RETURNING id`,
    [actor.companyId, projectId, m.name, m.dueDate],
  );
  await audit(tx, actor, "milestone.create", "milestone", rows[0]!.id, { after: { projectId, ...m } });
  return rows[0]!.id;
}

/** Khoá dự án rồi đếm: hai người thêm cùng lúc không vượt trần. */
async function requirePlanRoom(
  tx: Queryable,
  projectId: string,
  kind: "milestone" | "work_package",
): Promise<void> {
  await tx.query("SELECT 1 FROM project WHERE id = $1 FOR UPDATE", [projectId]);
  const { rows } = await tx.query<{ n: number }>(
    kind === "milestone"
      ? "SELECT count(*)::int AS n FROM milestone WHERE project_id = $1"
      : "SELECT count(*)::int AS n FROM work_package WHERE project_id = $1",
    [projectId],
  );
  if (rows[0]!.n >= PLAN_ITEMS_MAX)
    throw new AppError("PLAN_FULL", 422, tr("err.work.keHoachDay", { max: PLAN_ITEMS_MAX }));
}

/** Thêm hạng mục (gốc hoặc con), trong trần số hạng mục của dự án. `requirePlanRoom` đã khoá dự án nên giao việc vào hạng mục cha phải chờ. */
export async function addWorkPackage(
  tx: Queryable,
  actor: ActorContext,
  projectId: string,
  w: { code: string; name: string; parentId?: string | null },
): Promise<string> {
  await requireProjectManage(tx, actor, projectId);
  await requirePlanRoom(tx, projectId, "work_package");
  return createWorkPackage(tx, actor, projectId, w);
}

/** Đổi tên, đổi hạn, đánh dấu đã đạt/chưa đạt (kèm phiên bản và lý do). Hạn gốc giữ nguyên. */
export async function updateMilestone(
  tx: Queryable,
  actor: ActorContext,
  milestoneId: string,
  expectedVersion: number,
  next: { name: string; dueDate: string; achieved: boolean },
  reason: string,
): Promise<number> {
  const { rows } = await tx.query<{
    project_id: string;
    name: string;
    due_date: string;
    achieved_at: Date | null;
    version: number;
  }>(
    "SELECT project_id, name, due_date, achieved_at, version FROM milestone WHERE company_id = $1 AND id = $2 FOR UPDATE",
    [actor.companyId, milestoneId],
  );
  const m = rows[0];
  if (!m) throw new AppError("NOT_FOUND", 404, tr("err.work.khongTimThayMoc"));
  await requireProjectManage(tx, actor, m.project_id, tr("err.work.khongTimThayMoc"));
  if (m.version !== expectedVersion) throw conflict(m.version);
  const u = await tx.query<{ version: number }>(
    `UPDATE milestone SET name = $2, due_date = $3,
       achieved_at = CASE WHEN $4 THEN COALESCE(achieved_at, now()) ELSE NULL END, version = version + 1
     WHERE id = $1 RETURNING version`,
    [milestoneId, next.name, next.dueDate, next.achieved],
  );
  await audit(tx, actor, "milestone.update", "milestone", milestoneId, {
    before: { name: m.name, dueDate: m.due_date, achieved: m.achieved_at !== null },
    after: next,
    reason,
  });
  return u.rows[0]!.version;
}
