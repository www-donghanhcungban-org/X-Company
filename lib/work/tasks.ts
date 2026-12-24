// Công việc (SPEC-work W1–W5): quyền theo QUAN HỆ với dự án/việc (quản lý dự án, người chịu trách nhiệm, người
// nghiệm thu) cộng grant `project.*`; mọi thay đổi có lịch sử + thông báo người bị ảnh hưởng; khoá lạc quan `version`.
import { appendAudit } from "../audit/index.ts";
import { can, type ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { localDate } from "../nen/time.ts";
import { enqueue } from "../outbox/index.ts";
import { t as tr } from "../i18n/index.ts";

export type TaskStatus = "todo" | "in_progress" | "blocked" | "awaiting_acceptance" | "done" | "cancelled";
export type TaskAction = "start" | "submit" | "block" | "unblock" | "accept" | "return" | "reopen" | "cancel";

const forbidden = (action: string, type: string, id: string) =>
  new AppError("FORBIDDEN", 403, tr("err.shared.banKhongCoQuyenThucHien"), {
    action,
    object: { type, id },
  });

export interface ProjectAccess {
  projectId: string;
  managerEmployeeId: string;
  isManager: boolean;
  isMember: boolean;
  canManage: boolean;
  canRead: boolean;
}

export async function projectAccess(
  db: Queryable,
  actor: ActorContext,
  projectId: string,
): Promise<ProjectAccess> {
  const { rows } = await db.query<{ manager_employee_id: string; member: boolean }>(
    `SELECT p.manager_employee_id,
            EXISTS (SELECT 1 FROM project_member m WHERE m.project_id = p.id AND m.employee_id = $3) AS member
     FROM project p WHERE p.company_id = $1 AND p.id = $2`,
    [actor.companyId, projectId, actor.employeeId],
  );
  const p = rows[0];
  if (!p) throw new AppError("NOT_FOUND", 404, tr("err.work.khongTimThayDuAn"));
  const res = { companyId: actor.companyId, projectId };
  const isManager = !!actor.employeeId && p.manager_employee_id === actor.employeeId;
  const canManage = isManager || can(actor, "project.manage", res);
  return {
    projectId,
    managerEmployeeId: p.manager_employee_id,
    isManager,
    isMember: p.member,
    canManage,
    // Thành viên thấy dự án của mình; grant đọc theo phạm vi (vd lãnh đạo) cũng thấy.
    canRead: canManage || p.member || can(actor, "project.read", res),
  };
}

export async function requireProjectRead(
  db: Queryable,
  actor: ActorContext,
  projectId: string,
): Promise<ProjectAccess> {
  const a = await projectAccess(db, actor, projectId);
  // Không lộ dự án tồn tại hay không với người ngoài (API-CONTRACT: 404 khi không có quyền đọc).
  if (!a.canRead) throw new AppError("NOT_FOUND", 404, tr("err.work.khongTimThayDuAn"));
  return a;
}

/** Quyền quản lý dự án: không đọc được → 404 (`notFound` = thông điệp theo đối tượng đang gọi), đọc được mà không quản lý → 403. */
export async function requireProjectManage(
  db: Queryable,
  actor: ActorContext,
  projectId: string,
  notFound = tr("err.work.khongTimThayDuAn"),
): Promise<ProjectAccess> {
  const a = await projectAccess(db, actor, projectId);
  if (!a.canRead) throw new AppError("NOT_FOUND", 404, notFound);
  if (!a.canManage) throw forbidden("project.manage", "project", projectId);
  return a;
}

/** Nhân viên của công ty, chưa nghỉ việc (giao dự án/việc cho người đã nghỉ là việc không ai làm). */
export async function requireActiveEmployee(tx: Queryable, companyId: string, employeeId: string) {
  const e = await tx.query(
    "SELECT 1 FROM employee WHERE company_id = $1 AND id = $2 AND (terminated_on IS NULL OR terminated_on > $3::date)",
    [companyId, employeeId, localDate(new Date())],
  );
  if ((e.rowCount ?? 0) === 0)
    throw new AppError("INVALID_REFERENCE", 422, tr("err.work.nhanVienKhongHopLe"), { employeeId });
}

/**
 * Người nhận quản lý dự án: đang làm việc và không còn mật khẩu tạm — người cấp mật khẩu (HR) còn biết nó nên giao dự án lúc này là
 * trao quyền quản lý cho cả người đó (cùng luật với `grantRole`). Khoá employee rồi app_user TRƯỚC khi đọc: tạo tài khoản khoá
 * employee, đặt lại mật khẩu khoá app_user, và cả hai đọc quan hệ quản lý sau khi khoá. Tài khoản đã vô hiệu không đăng nhập được.
 */
export async function requireAssignableManager(tx: Queryable, companyId: string, employeeId: string) {
  await tx.query("SELECT 1 FROM employee WHERE company_id = $1 AND id = $2 FOR KEY SHARE", [
    companyId,
    employeeId,
  ]);
  await requireActiveEmployee(tx, companyId, employeeId);
  const { rows } = await tx.query<{ must_change_password: boolean }>(
    `SELECT must_change_password FROM app_user
      WHERE company_id = $1 AND employee_id = $2 AND disabled_at IS NULL FOR SHARE`,
    [companyId, employeeId],
  );
  if (rows.some((u) => u.must_change_password))
    throw new AppError("PASSWORD_CHANGE_PENDING", 409, tr("err.work.quanLyConMatKhauTam"), { employeeId });
}

function audit(
  tx: Queryable,
  actor: ActorContext,
  action: string,
  type: string,
  id: string,
  extra: { after?: unknown; reason?: string | null } = {},
) {
  return appendAudit(tx, {
    actorUserId: actor.userId,
    companyId: actor.companyId,
    action,
    objectType: type,
    objectId: id,
    after: extra.after,
    reason: extra.reason ?? null,
  });
}

export async function createProject(
  tx: Queryable,
  actor: ActorContext,
  p: {
    code: string;
    name: string;
    managerEmployeeId: string;
    startDate?: string | null;
    dueDate?: string | null;
    /** Yêu cầu liên hệ mà dự án bắt nguồn (`convertInquiry`); mỗi yêu cầu tối đa một dự án. */
    sourceInquiryId?: string;
  },
): Promise<string> {
  if (!can(actor, "project.create", { companyId: actor.companyId }))
    throw forbidden("project.create", "project", p.code);
  await requireAssignableManager(tx, actor.companyId, p.managerEmployeeId);
  let id: string;
  try {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO project (company_id, code, name, manager_employee_id, start_date, due_date, source_inquiry_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        actor.companyId,
        p.code,
        p.name,
        p.managerEmployeeId,
        p.startDate ?? null,
        p.dueDate ?? null,
        p.sourceInquiryId ?? null,
      ],
    );
    id = rows[0]!.id;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "23505") throw new AppError("DUPLICATE", 409, tr("err.work.maDuAnDaTonTai"));
    if (code === "23503") throw new AppError("INVALID_REFERENCE", 422, tr("err.work.quanLyDuAnKhongHop"));
    if (code === "23514") throw new AppError("VALIDATION", 422, tr("err.work.ngayDuAnKhongHopLe"));
    throw err;
  }
  await tx.query("INSERT INTO project_member (company_id, project_id, employee_id) VALUES ($1, $2, $3)", [
    actor.companyId,
    id,
    p.managerEmployeeId,
  ]);
  await audit(tx, actor, "project.create", "project", id, { after: p });
  return id;
}

export async function addMember(
  tx: Queryable,
  actor: ActorContext,
  projectId: string,
  employeeId: string,
): Promise<void> {
  await requireProjectManage(tx, actor, projectId);
  await requireActiveEmployee(tx, actor.companyId, employeeId);
  await tx.query(
    "INSERT INTO project_member (company_id, project_id, employee_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    [actor.companyId, projectId, employeeId],
  );
  await audit(tx, actor, "project.add_member", "project", projectId, { after: { employeeId } });
}

export async function createWorkPackage(
  tx: Queryable,
  actor: ActorContext,
  projectId: string,
  w: { code: string; name: string; parentId?: string | null },
): Promise<string> {
  await requireProjectManage(tx, actor, projectId);
  if (w.parentId) {
    const p = await tx.query("SELECT 1 FROM work_package WHERE id = $1 AND project_id = $2", [
      w.parentId,
      projectId,
    ]);
    if ((p.rowCount ?? 0) === 0)
      throw new AppError("INVALID_REFERENCE", 422, tr("err.work.hangMucChaKhongThuocDu"));
    // Tiến độ chỉ tính trên hạng mục lá: việc nằm lại ở hạng mục cha sẽ biến khỏi ba con số.
    const busy = await tx.query(
      "SELECT 1 FROM task WHERE work_package_id = $1 AND status <> 'cancelled' LIMIT 1",
      [w.parentId],
    );
    if ((busy.rowCount ?? 0) > 0)
      throw new AppError("WORK_PACKAGE_HAS_TASKS", 409, tr("err.work.hangMucChaDangCoViec"));
  }
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO work_package (company_id, project_id, parent_id, code, name) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (project_id, code) DO NOTHING RETURNING id`,
    [actor.companyId, projectId, w.parentId ?? null, w.code, w.name],
  );
  if (!rows[0]) throw new AppError("DUPLICATE", 409, tr("err.work.maHangMucDaTonTai"));
  await audit(tx, actor, "work_package.create", "work_package", rows[0].id, { after: w });
  return rows[0].id;
}

/** Hạng mục LÁ của dự án. Khoá dự án FOR SHARE trước khi đọc: thêm hạng mục con đồng thời (`addWorkPackage` khoá FOR UPDATE) phải chờ. */
async function requireWorkPackage(tx: Queryable, projectId: string, workPackageId: string) {
  await tx.query("SELECT 1 FROM project WHERE id = $1 FOR SHARE", [projectId]);
  const { rows } = await tx.query<{ leaf: boolean }>(
    `SELECT NOT EXISTS (SELECT 1 FROM work_package c WHERE c.parent_id = w.id) AS leaf
     FROM work_package w WHERE w.id = $1 AND w.project_id = $2`,
    [workPackageId, projectId],
  );
  if (!rows[0]) throw new AppError("INVALID_REFERENCE", 422, tr("err.work.hangMucKhongThuocDuAn"));
  if (!rows[0].leaf) throw new AppError("NOT_LEAF", 422, tr("err.work.viecChiGanHangMucLa"));
}

/**
 * Mở lại việc = có việc mở trở lại: giữ luật "dự án đã đóng không còn việc mở" (`updateProject`) và "người của việc mở là thành viên"
 * (`removeMember`). Chỉ kiểm tư cách thành viên, không kiểm còn làm việc: người đã nghỉ mà còn trong dự án thì mở lại rồi giao người khác.
 */
async function requireReopenable(tx: Queryable, t: TaskRow) {
  const pr = await tx.query<{ status: string }>("SELECT status FROM project WHERE id = $1 FOR SHARE", [
    t.project_id,
  ]);
  if (pr.rows[0]?.status === "closed")
    throw new AppError("INVALID_STATE", 409, tr("err.work.duAnDaDongKhongMoLai"));
  const collaborators = await tx.query<{ employee_id: string }>(
    "SELECT employee_id FROM task_collaborator WHERE task_id = $1",
    [t.id],
  );
  const people = new Set([t.responsible_employee_id, ...collaborators.rows.map((r) => r.employee_id)]);
  if (t.reviewer_employee_id) people.add(t.reviewer_employee_id);
  const members = await tx.query(
    "SELECT 1 FROM project_member WHERE project_id = $1 AND employee_id = ANY($2::uuid[]) FOR SHARE",
    [t.project_id, [...people]],
  );
  if ((members.rowCount ?? 0) < people.size)
    throw new AppError("NOT_MEMBER", 422, tr("err.work.nguoiCuaViecDaRoiDuAn"));
}

/** Người được giao: thành viên dự án, còn làm việc. FOR SHARE: gỡ thành viên đồng thời (`removeMember`) phải chờ. */
async function requireMembers(tx: Queryable, projectId: string, ids: (string | null | undefined)[]) {
  const today = localDate(new Date());
  for (const id of ids) {
    if (!id) continue;
    const m = await tx.query(
      `SELECT 1 FROM project_member m JOIN employee e ON e.id = m.employee_id
       WHERE m.project_id = $1 AND m.employee_id = $2 AND (e.terminated_on IS NULL OR e.terminated_on > $3::date) FOR SHARE OF m`,
      [projectId, id, today],
    );
    if ((m.rowCount ?? 0) === 0)
      throw new AppError("NOT_MEMBER", 422, tr("err.work.nguoiDuocGiaoPhaiLaThanh"), { employeeId: id });
  }
}

export interface TaskInput {
  projectId: string;
  workPackageId?: string | null;
  title: string;
  description?: string | null;
  responsibleEmployeeId: string;
  reviewerEmployeeId?: string | null;
  collaborators?: string[];
  dueDate?: string | null;
  priority?: number;
  estimateMinutes?: number | null;
  requiresAcceptance?: boolean;
  acceptanceCriteria?: string | null;
  evidenceRequired?: boolean;
}

export async function createTask(tx: Queryable, actor: ActorContext, t: TaskInput): Promise<string> {
  await requireProjectManage(tx, actor, t.projectId);
  // FOR SHARE: đóng dự án đồng thời (`updateProject` khoá FOR UPDATE) phải chờ, không tạo được việc mở trong dự án đã đóng.
  const pr = await tx.query<{ status: string }>("SELECT status FROM project WHERE id = $1 FOR SHARE", [
    t.projectId,
  ]);
  if (pr.rows[0]?.status === "closed") throw new AppError("INVALID_STATE", 409, tr("err.work.duAnDaDong"));
  await requireMembers(tx, t.projectId, [
    t.responsibleEmployeeId,
    t.reviewerEmployeeId,
    ...(t.collaborators ?? []),
  ]);
  if (t.workPackageId) await requireWorkPackage(tx, t.projectId, t.workPackageId);
  const requires = t.requiresAcceptance ?? true;
  if (requires && !t.reviewerEmployeeId)
    throw new AppError("VALIDATION", 422, tr("err.work.viecCanNghiemThuPhaiCo"));
  if (requires && !t.acceptanceCriteria?.trim())
    throw new AppError("VALIDATION", 422, tr("err.work.canTieuChiHoanThanh"));
  if (t.reviewerEmployeeId && t.reviewerEmployeeId === t.responsibleEmployeeId)
    throw new AppError("SELF_APPROVAL", 409, tr("err.work.nguoiNghiemThuPhaiKhacNguoi"));
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO task (company_id, project_id, work_package_id, title, description, responsible_employee_id,
       reviewer_employee_id, due_date, priority, estimate_minutes, requires_acceptance, acceptance_criteria,
       evidence_required, created_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [
      actor.companyId,
      t.projectId,
      t.workPackageId ?? null,
      t.title.trim(),
      t.description ?? null,
      t.responsibleEmployeeId,
      t.reviewerEmployeeId ?? null,
      t.dueDate ?? null,
      t.priority ?? 2,
      t.estimateMinutes ?? null,
      requires,
      t.acceptanceCriteria ?? null,
      t.evidenceRequired ?? false,
      actor.userId,
    ],
  );
  const id = rows[0]!.id;
  for (const c of t.collaborators ?? []) {
    await tx.query(
      "INSERT INTO task_collaborator (task_id, employee_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [id, c],
    );
  }
  await history(
    tx,
    actor,
    id,
    "create",
    null,
    "todo",
    { title: t.title, responsible: t.responsibleEmployeeId },
    null,
  );
  await notify(
    tx,
    actor,
    id,
    [t.responsibleEmployeeId, t.reviewerEmployeeId, ...(t.collaborators ?? [])],
    "task.assigned",
  );
  return id;
}

/** Một dòng lịch sử việc kèm audit. Gọi SAU khi đã khoá dòng việc và ghi xong dữ liệu nghiệp vụ. */
export async function history(
  tx: Queryable,
  actor: ActorContext,
  taskId: string,
  action: string,
  from: string | null,
  to: string | null,
  changes: unknown,
  reason: string | null,
) {
  await tx.query(
    `INSERT INTO task_history (company_id, task_id, actor_user_id, action, from_status, to_status, changes, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      actor.companyId,
      taskId,
      actor.userId,
      action,
      from,
      to,
      changes === null ? null : JSON.stringify(changes),
      reason,
    ],
  );
  await audit(tx, actor, `task.${action}`, "task", taskId, { after: { from, to, changes }, reason });
}

export async function notify(
  tx: Queryable,
  actor: ActorContext,
  taskId: string,
  employees: (string | null | undefined)[],
  topic: string,
) {
  const to = [...new Set(employees.filter((e): e is string => !!e && e !== actor.employeeId))];
  if (to.length > 0)
    await enqueue(tx, actor.companyId, topic, { taskId, employeeIds: to, byUserId: actor.userId });
}

export interface TaskRow {
  id: string;
  project_id: string;
  status: TaskStatus;
  version: number;
  responsible_employee_id: string;
  reviewer_employee_id: string | null;
  requires_acceptance: boolean;
  evidence_required: boolean;
  due_date: string | null;
  title: string;
  description: string | null;
  priority: number;
  acceptance_criteria: string | null;
  work_package_id: string | null;
  estimate_minutes: number | null;
}

/** Khoá dòng việc (FOR UPDATE); chưa kiểm quyền đọc. */
export async function loadTask(tx: Queryable, actor: ActorContext, taskId: string): Promise<TaskRow> {
  const { rows } = await tx.query<TaskRow>(
    "SELECT * FROM task WHERE company_id = $1 AND id = $2 FOR UPDATE",
    [actor.companyId, taskId],
  );
  if (!rows[0]) throw new AppError("NOT_FOUND", 404, tr("err.work.khongTimThayCongViec"));
  return rows[0];
}

const TRANSITIONS: Record<TaskAction, { from: TaskStatus[]; to: TaskStatus; needsReason: boolean }> = {
  start: { from: ["todo"], to: "in_progress", needsReason: false },
  submit: { from: ["in_progress"], to: "awaiting_acceptance", needsReason: false },
  block: { from: ["todo", "in_progress"], to: "blocked", needsReason: true },
  unblock: { from: ["blocked"], to: "in_progress", needsReason: false },
  accept: { from: ["awaiting_acceptance"], to: "done", needsReason: false },
  return: { from: ["awaiting_acceptance"], to: "in_progress", needsReason: true },
  reopen: { from: ["done"], to: "in_progress", needsReason: true },
  cancel: {
    from: ["todo", "in_progress", "blocked", "awaiting_acceptance"],
    to: "cancelled",
    needsReason: true,
  },
};

type TaskPeople = Pick<TaskRow, "responsible_employee_id" | "reviewer_employee_id">;

function actionRights(actor: ActorContext, t: TaskPeople, canManage: boolean): Record<TaskAction, boolean> {
  const me = actor.employeeId;
  const isResponsible = !!me && me === t.responsible_employee_id;
  const isReviewer = !!me && me === t.reviewer_employee_id;
  return {
    start: isResponsible || canManage,
    submit: isResponsible,
    block: isResponsible || canManage,
    unblock: isResponsible || canManage,
    accept: isReviewer,
    return: isReviewer,
    reopen: isReviewer || canManage,
    cancel: canManage,
  };
}

/** Thao tác người dùng làm được ở trạng thái hiện tại — cùng luật với `transitionTask` nên màn hình không hiện nút bị từ chối. */
export function availableActions(
  actor: ActorContext,
  t: TaskPeople & { status: TaskStatus },
  canManage: boolean,
): TaskAction[] {
  const rights = actionRights(actor, t, canManage);
  return (Object.keys(TRANSITIONS) as TaskAction[]).filter(
    (a) => rights[a] && TRANSITIONS[a].from.includes(t.status),
  );
}

/** Chuyển trạng thái (W1–W5). `expectedVersion` cũ → 409 VERSION_CONFLICT. Trả version mới. */
export async function transitionTask(
  tx: Queryable,
  actor: ActorContext,
  taskId: string,
  action: TaskAction,
  opts: { expectedVersion: number; reason?: string | null },
): Promise<number> {
  const t = await loadTask(tx, actor, taskId);
  const a = await projectAccess(tx, actor, t.project_id);
  // Không đọc được dự án → 404, không lộ việc tồn tại (API-CONTRACT).
  if (!a.canRead) throw new AppError("NOT_FOUND", 404, tr("err.work.khongTimThayCongViec"));
  const isResponsible = !!actor.employeeId && actor.employeeId === t.responsible_employee_id;
  if (!actionRights(actor, t, a.canManage)[action]) {
    // Người thực hiện tự nghiệm thu → lỗi riêng (R5), không chỉ 403.
    if ((action === "accept" || action === "return") && isResponsible)
      throw new AppError("SELF_APPROVAL", 409, tr("err.work.nguoiThucHienKhongTuNghiem"));
    throw forbidden(`task.${action}`, "task", taskId);
  }
  if (t.version !== opts.expectedVersion)
    throw new AppError("VERSION_CONFLICT", 409, tr("err.work.congViecDaDuocNguoiKhac"), {
      currentVersion: t.version,
    });
  const rule = TRANSITIONS[action];
  if (!rule.from.includes(t.status))
    throw new AppError(
      "INVALID_STATE",
      409,
      tr("err.work.actionNotAllowedInState", { action, status: t.status }),
    );
  const trimmed = opts.reason?.trim();
  const reason = trimmed === undefined || trimmed === "" ? null : trimmed;
  if (rule.needsReason && !reason) throw new AppError("VALIDATION", 422, tr("err.work.canLyDo"));
  if (action === "reopen") await requireReopenable(tx, t);
  let to = rule.to;
  if (action === "submit") {
    if (t.evidence_required) {
      const ev = await tx.query("SELECT 1 FROM task_evidence WHERE task_id = $1 LIMIT 1", [taskId]);
      if ((ev.rowCount ?? 0) === 0)
        throw new AppError("EVIDENCE_REQUIRED", 422, tr("err.work.canBangChungTruocKhiGui"));
    }
    // Hoàn thành giản lược (W2): việc không cần nghiệm thu → hoàn tất ngay, vẫn ghi lịch sử.
    if (!t.requires_acceptance) to = "done";
  }
  const u = await tx.query<{ version: number }>(
    `UPDATE task SET status = $3, version = version + 1, updated_at = now(),
       blocked_reason = CASE WHEN $3 = 'blocked' THEN $4 ELSE NULL END,
       blocked_at = CASE WHEN $3 = 'blocked' THEN now() ELSE NULL END,
       reported_pct = CASE WHEN $3 = 'done' THEN 100 ELSE reported_pct END
     WHERE id = $1 AND version = $2 RETURNING version`,
    [taskId, opts.expectedVersion, to, reason],
  );
  if (!u.rows[0]) throw new AppError("VERSION_CONFLICT", 409, tr("err.work.congViecDaDuocNguoiKhac"));
  await history(tx, actor, taskId, action, t.status, to, null, reason);
  await notify(
    tx,
    actor,
    taskId,
    [t.responsible_employee_id, t.reviewer_employee_id, a.managerEmployeeId],
    `task.${action}`,
  );
  return u.rows[0].version;
}

export interface TaskChanges {
  title?: string;
  description?: string | null;
  workPackageId?: string | null;
  collaborators?: string[];
  estimateMinutes?: number | null;
  evidenceRequired?: boolean;
  dueDate?: string | null;
  responsibleEmployeeId?: string;
  reviewerEmployeeId?: string | null;
  priority?: number;
  acceptanceCriteria?: string | null;
  reportedPct?: number;
}

/**
 * Đổi thông tin việc (W3): quản lý dự án đổi hạn/người/phạm vi — cần lý do, lịch sử trước/sau, báo người bị ảnh hưởng.
 * Người thực hiện chỉ được báo `reportedPct`. Đổi người thực hiện khi đang chờ nghiệm thu → về `in_progress` cho người mới gửi lại:
 * người chờ nghiệm thu luôn là người đã gửi, nên quản lý không gán người khác thế chỗ rồi tự nghiệm thu việc mình làm (R5/W2).
 */
export async function updateTask(
  tx: Queryable,
  actor: ActorContext,
  taskId: string,
  expectedVersion: number,
  changes: TaskChanges,
  reason?: string | null,
): Promise<number> {
  const t = await loadTask(tx, actor, taskId);
  const a = await projectAccess(tx, actor, t.project_id);
  // Không đọc được dự án → 404, không lộ việc tồn tại (API-CONTRACT).
  if (!a.canRead) throw new AppError("NOT_FOUND", 404, tr("err.work.khongTimThayCongViec"));
  const isResponsible = !!actor.employeeId && actor.employeeId === t.responsible_employee_id;
  const keys = Object.keys(changes) as (keyof TaskChanges)[];
  const onlyProgress = keys.length > 0 && keys.every((k) => k === "reportedPct");
  if (!(a.canManage || (onlyProgress && isResponsible))) throw forbidden("task.update", "task", taskId);
  if (t.version !== expectedVersion)
    throw new AppError("VERSION_CONFLICT", 409, tr("err.work.congViecDaDuocNguoiKhac"), {
      currentVersion: t.version,
    });
  // Việc đã hoàn tất/huỷ là đóng: kể cả báo % tiến độ cũng bị từ chối (AUD-CODE-005).
  if (["done", "cancelled"].includes(t.status))
    throw new AppError("INVALID_STATE", 409, tr("err.work.khongSuaViecDaHoanTat"));
  const significant = keys.some((k) =>
    [
      "dueDate",
      "responsibleEmployeeId",
      "reviewerEmployeeId",
      "acceptanceCriteria",
      "title",
      "description",
      "workPackageId",
      "collaborators",
      "evidenceRequired",
    ].includes(k),
  );
  if (significant && !reason?.trim())
    throw new AppError("VALIDATION", 422, tr("err.work.doiHanNguoiPhamViCan"));
  const next = {
    title: changes.title ?? t.title,
    due_date: changes.dueDate === undefined ? t.due_date : changes.dueDate,
    responsible: changes.responsibleEmployeeId ?? t.responsible_employee_id,
    reviewer: changes.reviewerEmployeeId === undefined ? t.reviewer_employee_id : changes.reviewerEmployeeId,
    priority: changes.priority ?? t.priority,
    criteria: changes.acceptanceCriteria === undefined ? t.acceptance_criteria : changes.acceptanceCriteria,
    description: changes.description === undefined ? t.description : changes.description,
    workPackage: changes.workPackageId === undefined ? t.work_package_id : changes.workPackageId,
    estimate: changes.estimateMinutes === undefined ? t.estimate_minutes : changes.estimateMinutes,
    evidence: changes.evidenceRequired ?? t.evidence_required,
  };
  const status: TaskStatus =
    t.status === "awaiting_acceptance" && next.responsible !== t.responsible_employee_id
      ? "in_progress"
      : t.status;
  const collaborators = (
    await tx.query<{ employee_id: string }>(
      "SELECT employee_id FROM task_collaborator WHERE task_id = $1 ORDER BY employee_id",
      [taskId],
    )
  ).rows.map((r) => r.employee_id);
  const nextCollaborators =
    changes.collaborators === undefined ? collaborators : [...new Set(changes.collaborators)].sort();
  // Chỉ kiểm người MỚI được giao: người cũ vừa nghỉ việc không chặn việc sửa các trường khác.
  await requireMembers(tx, t.project_id, [
    next.responsible === t.responsible_employee_id ? null : next.responsible,
    next.reviewer === t.reviewer_employee_id ? null : next.reviewer,
    ...nextCollaborators.filter((c) => !collaborators.includes(c)),
  ]);
  if (next.workPackage !== null && next.workPackage !== t.work_package_id)
    await requireWorkPackage(tx, t.project_id, next.workPackage);
  if (next.reviewer && next.reviewer === next.responsible)
    throw new AppError("SELF_APPROVAL", 409, tr("err.work.nguoiNghiemThuPhaiKhacNguoi"));
  if (changes.reportedPct !== undefined && (changes.reportedPct < 0 || changes.reportedPct > 100))
    throw new AppError("VALIDATION", 422, tr("err.work.tienDoBaoCaoTu0"));
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  const map: [keyof TaskChanges, unknown, unknown][] = [
    ["title", t.title, next.title],
    ["dueDate", t.due_date, next.due_date],
    ["responsibleEmployeeId", t.responsible_employee_id, next.responsible],
    ["reviewerEmployeeId", t.reviewer_employee_id, next.reviewer],
    ["priority", t.priority, next.priority],
    ["acceptanceCriteria", t.acceptance_criteria, next.criteria],
    ["workPackageId", t.work_package_id, next.workPackage],
    ["estimateMinutes", t.estimate_minutes, next.estimate],
    ["evidenceRequired", t.evidence_required, next.evidence],
  ];
  for (const [k, b, n] of map)
    if (keys.includes(k) && b !== n) {
      before[k] = b;
      after[k] = n;
    }
  if (changes.reportedPct !== undefined) after.reportedPct = changes.reportedPct;
  // Mô tả là văn bản tự do dài: lịch sử/nhật ký chỉ ghi "đã đổi", không chép nội dung.
  if (next.description !== t.description) after.descriptionChanged = true;
  if (nextCollaborators.join() !== collaborators.join()) {
    before.collaborators = collaborators;
    after.collaborators = nextCollaborators;
  }
  let u;
  try {
    u = await tx.query<{ version: number }>(
      `UPDATE task SET title = $3, due_date = $4, responsible_employee_id = $5, reviewer_employee_id = $6, priority = $7,
         acceptance_criteria = $8, reported_pct = COALESCE($9, reported_pct), description = $10, work_package_id = $11,
         estimate_minutes = $12, evidence_required = $13, status = $14, version = version + 1, updated_at = now()
       WHERE id = $1 AND version = $2 RETURNING version`,
      [
        taskId,
        expectedVersion,
        next.title,
        next.due_date,
        next.responsible,
        next.reviewer,
        next.priority,
        next.criteria,
        changes.reportedPct ?? null,
        next.description,
        next.workPackage,
        next.estimate,
        next.evidence,
        status,
      ],
    );
  } catch (err) {
    if ((err as { code?: string }).code === "23514")
      throw new AppError("VALIDATION", 422, tr("err.work.thayDoiViPhamRangBuoc"));
    throw err;
  }
  if (!u.rows[0]) throw new AppError("VERSION_CONFLICT", 409, tr("err.work.congViecDaDuocNguoiKhac"));
  if (after.collaborators !== undefined) {
    await tx.query("DELETE FROM task_collaborator WHERE task_id = $1 AND employee_id <> ALL($2::uuid[])", [
      taskId,
      nextCollaborators,
    ]);
    await tx.query(
      "INSERT INTO task_collaborator (task_id, employee_id) SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING",
      [taskId, nextCollaborators],
    );
  }
  await history(tx, actor, taskId, "update", t.status, status, { before, after }, reason ?? null);
  // Đổi hạn/người/phạm vi chạm cả người phối hợp (cũ lẫn mới); chỉ báo % thì không báo họ.
  const affected = Object.keys(before).length > 0 || after.descriptionChanged === true;
  await notify(
    tx,
    actor,
    taskId,
    [
      t.responsible_employee_id,
      next.responsible,
      t.reviewer_employee_id,
      next.reviewer,
      a.managerEmployeeId,
      ...(affected ? [...collaborators, ...nextCollaborators] : []),
    ],
    "task.updated",
  );
  return u.rows[0].version;
}

/**
 * Người đang làm việc đó (thực hiện hoặc phối hợp; `orManager`: cả quản lý dự án), khi việc còn mở. Không đọc được dự án → 404,
 * không làm việc đó → 403, việc đã đóng → 409. Trả dòng việc đã khoá.
 */
export async function requireTaskWorker(
  tx: Queryable,
  actor: ActorContext,
  taskId: string,
  action: string,
  opts: { orManager?: boolean } = {},
): Promise<{ task: TaskRow; access: ProjectAccess }> {
  const t = await loadTask(tx, actor, taskId);
  const access = await projectAccess(tx, actor, t.project_id);
  if (!access.canRead) throw new AppError("NOT_FOUND", 404, tr("err.work.khongTimThayCongViec"));
  const collab = await tx.query("SELECT 1 FROM task_collaborator WHERE task_id = $1 AND employee_id = $2", [
    taskId,
    actor.employeeId,
  ]);
  const ok =
    (!!actor.employeeId && actor.employeeId === t.responsible_employee_id) ||
    (collab.rowCount ?? 0) > 0 ||
    (opts.orManager === true && access.canManage);
  if (!ok) throw forbidden(action, "task", taskId);
  // Hồ sơ nghiệm thu của việc đã đóng không thêm được nữa — mở lại việc trước.
  if (["done", "cancelled"].includes(t.status))
    throw new AppError("INVALID_STATE", 409, tr("err.work.khongSuaViecDaHoanTat"));
  return { task: t, access };
}

/** Người được thêm bằng chứng: người thực hiện hoặc người phối hợp, khi việc còn mở. Trả dòng việc đã khoá. */
export async function requireEvidenceWriter(
  tx: Queryable,
  actor: ActorContext,
  taskId: string,
): Promise<TaskRow> {
  return (await requireTaskWorker(tx, actor, taskId, "task.evidence")).task;
}

export async function addEvidence(
  tx: Queryable,
  actor: ActorContext,
  taskId: string,
  e: { kind: "file" | "link" | "note"; ref: string },
): Promise<string> {
  const t = await requireEvidenceWriter(tx, actor, taskId);
  if (e.kind === "link" && !/^https?:\/\//.test(e.ref))
    throw new AppError("VALIDATION", 422, tr("err.work.lienKetPhaiLaHttpS"));
  if (e.kind === "file") {
    // Bằng chứng tệp phải là tài liệu đã tải lên CHÍNH công việc này (không trỏ tệp của đối tượng khác).
    const d = await tx.query(
      "SELECT 1 FROM document WHERE company_id = $1 AND id::text = $2 AND object_type = 'task' AND object_id = $3",
      [actor.companyId, e.ref, taskId],
    );
    if ((d.rowCount ?? 0) === 0) throw new AppError("VALIDATION", 422, tr("err.work.bangChungTepPhaiLaTai"));
  }
  const { rows } = await tx.query<{ id: string }>(
    "INSERT INTO task_evidence (company_id, task_id, kind, ref, added_by_user_id) VALUES ($1, $2, $3, $4, $5) RETURNING id",
    [actor.companyId, taskId, e.kind, e.ref, actor.userId],
  );
  // Ghi chú là văn bản tự do (có thể chứa dữ liệu cá nhân): lịch sử/nhật ký chỉ giữ loại và id bằng chứng.
  const trace = { kind: e.kind, evidenceId: rows[0]!.id, ...(e.kind === "note" ? {} : { ref: e.ref }) };
  await history(tx, actor, taskId, "evidence", t.status, t.status, trace, null);
  // Đang chờ nghiệm thu: người duyệt đang mở bản cũ nhận 409 và xem lại, không duyệt khi chưa thấy bằng chứng mới.
  await tx.query(
    "UPDATE task SET version = version + 1, updated_at = now() WHERE id = $1 AND status = 'awaiting_acceptance'",
    [taskId],
  );
  return rows[0]!.id;
}

/**
 * Tệp bằng chứng vừa có phiên bản mới (gọi khi đã khoá việc và kiểm người ghi). Việc đang chờ nghiệm thu thì tăng `version`: người
 * nghiệm thu đang mở bản cũ nhận 409 và phải xem lại, không duyệt nhầm tệp chưa xem.
 */
export async function evidenceReplaced(
  tx: Queryable,
  actor: ActorContext,
  taskId: string,
  documentId: string,
): Promise<void> {
  const u = await tx.query(
    "UPDATE task SET version = version + 1, updated_at = now() WHERE id = $1 AND status = 'awaiting_acceptance'",
    [taskId],
  );
  if ((u.rowCount ?? 0) === 0) return;
  const status = "awaiting_acceptance";
  await history(
    tx,
    actor,
    taskId,
    "evidence_replace",
    status,
    status,
    { kind: "file", ref: documentId },
    null,
  );
}

/** Phụ thuộc FS trong cùng dự án; chặn chu trình. */
export async function addDependency(
  tx: Queryable,
  actor: ActorContext,
  predecessorId: string,
  successorId: string,
) {
  // Khoá theo thứ tự id cố định: hai người thêm A→B và B→A cùng lúc không khoá chéo nhau, người sau thấy vòng lặp.
  const locked = new Map<string, TaskRow>();
  for (const id of [...new Set([predecessorId, successorId])].sort())
    locked.set(id, await loadTask(tx, actor, id));
  const p = locked.get(predecessorId)!;
  const s = locked.get(successorId)!;
  if (!(await projectAccess(tx, actor, s.project_id)).canRead)
    throw new AppError("NOT_FOUND", 404, tr("err.work.khongTimThayCongViec"));
  if (p.project_id !== s.project_id)
    throw new AppError("VALIDATION", 422, tr("err.work.phuThuocPhaiTrongCungDu"));
  const a = await projectAccess(tx, actor, p.project_id);
  if (!a.canManage) throw forbidden("project.manage", "project", p.project_id);
  if (predecessorId === successorId)
    throw new AppError("DEPENDENCY_CYCLE", 422, tr("err.work.phuThuocTaoVongLap"));
  const cyc = await tx.query(
    `WITH RECURSIVE down(id) AS (
       SELECT successor_id FROM task_dependency WHERE predecessor_id = $1
       UNION SELECT d.successor_id FROM task_dependency d JOIN down ON d.predecessor_id = down.id
     ) SELECT 1 FROM down WHERE id = $2`,
    [successorId, predecessorId],
  );
  if ((cyc.rowCount ?? 0) > 0) throw new AppError("DEPENDENCY_CYCLE", 422, tr("err.work.phuThuocTaoVongLap"));
  await tx.query(
    "INSERT INTO task_dependency (company_id, predecessor_id, successor_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    [actor.companyId, predecessorId, successorId],
  );
  await history(tx, actor, successorId, "dependency", s.status, s.status, { predecessorId }, null);
}

/** Gỡ phụ thuộc: quyền như lúc thêm. Thêm và gỡ đều khoá việc sau nên nối tiếp nhau; không có phụ thuộc này → 404. */
export async function removeDependency(
  tx: Queryable,
  actor: ActorContext,
  predecessorId: string,
  successorId: string,
) {
  const s = await loadTask(tx, actor, successorId);
  await requireProjectManage(tx, actor, s.project_id, tr("err.work.khongTimThayCongViec"));
  const r = await tx.query("DELETE FROM task_dependency WHERE predecessor_id = $1 AND successor_id = $2", [
    predecessorId,
    successorId,
  ]);
  if (r.rowCount === 0) throw new AppError("NOT_FOUND", 404, tr("err.work.khongCoPhuThuoc"));
  await history(tx, actor, successorId, "dependency_remove", s.status, s.status, { predecessorId }, null);
}

/** Cảnh báo hạn không phù hợp: việc kế tiếp có hạn trước việc đi trước (P0 cảnh báo, không chặn). */
export async function dependencyWarnings(db: Queryable, projectId: string) {
  const { rows } = await db.query<{ predecessor_id: string; successor_id: string }>(
    `SELECT d.predecessor_id, d.successor_id FROM task_dependency d
     JOIN task p ON p.id = d.predecessor_id JOIN task s ON s.id = d.successor_id
     WHERE p.project_id = $1 AND p.due_date IS NOT NULL AND s.due_date IS NOT NULL AND s.due_date < p.due_date
       AND s.status NOT IN ('done', 'cancelled')`,
    [projectId],
  );
  return rows.map((r) => ({ code: "SUCCESSOR_DUE_BEFORE_PREDECESSOR" as const, ...r }));
}
