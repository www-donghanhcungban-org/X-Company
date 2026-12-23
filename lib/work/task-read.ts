// Trang chi tiết công việc (SPEC-work F-007/F-010): dữ liệu cho người làm, người nghiệm thu và quản lý dự án trên một màn hình.
// Quyền đọc = quyền đọc dự án chứa việc; không có → 404, không lộ việc tồn tại.
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, MAX_PAGE, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { t as tr } from "../i18n/index.ts";
import { assignmentWarnings, type AssignWarning } from "./progress.ts";
import {
  availableActions,
  dependencyWarnings,
  projectAccess,
  type TaskAction,
  type TaskStatus,
} from "./tasks.ts";

export interface TaskPerson {
  id: string;
  name: string;
}

export interface TaskDetail {
  id: string;
  projectId: string;
  projectName: string;
  workPackageId: string | null;
  workPackageName: string | null;
  title: string;
  description: string | null;
  status: TaskStatus;
  version: number;
  priority: number;
  dueDate: string | null;
  estimateMinutes: number | null;
  reportedPct: number;
  requiresAcceptance: boolean;
  acceptanceCriteria: string | null;
  evidenceRequired: boolean;
  blockedReason: string | null;
  responsible: TaskPerson;
  reviewer: TaskPerson | null;
  collaborators: TaskPerson[];
  predecessors: { id: string; title: string; status: string; dueDate: string | null; dueAfter: boolean }[];
  /** Thao tác chuyển trạng thái actor làm được lúc này. */
  actions: TaskAction[];
  canManage: boolean;
  canReport: boolean;
  canAddEvidence: boolean;
  /** Sửa checklist: người thực hiện, người phối hợp, quản lý dự án — khi việc còn mở. */
  canEditChecklist: boolean;
  /** Tải tài liệu lên việc: thêm cả người nghiệm thu (cùng luật với `objectAccess().canWrite`). */
  canAttach: boolean;
  /** Người thực hiện đang nghỉ vào ngày hạn — chỉ trả cho người quản lý dự án. */
  warnings: AssignWarning[];
}

export async function requireTaskRead(db: Queryable, actor: ActorContext, taskId: string) {
  const { rows } = await db.query<{ project_id: string }>(
    "SELECT project_id FROM task WHERE company_id = $1 AND id = $2",
    [actor.companyId, taskId],
  );
  const access = rows[0] ? await projectAccess(db, actor, rows[0].project_id) : null;
  if (!access?.canRead) throw new AppError("NOT_FOUND", 404, tr("err.work.khongTimThayCongViec"));
  return access;
}

export async function taskDetail(db: Queryable, actor: ActorContext, taskId: string): Promise<TaskDetail> {
  const access = await requireTaskRead(db, actor, taskId);
  const { rows } = await db.query<{
    project_name: string;
    work_package_id: string | null;
    work_package_name: string | null;
    title: string;
    description: string | null;
    status: TaskStatus;
    version: number;
    priority: number;
    due_date: string | null;
    estimate_minutes: number | null;
    reported_pct: number;
    requires_acceptance: boolean;
    acceptance_criteria: string | null;
    evidence_required: boolean;
    blocked_reason: string | null;
    responsible_employee_id: string;
    responsible_name: string;
    reviewer_employee_id: string | null;
    reviewer_name: string | null;
  }>(
    `SELECT p.name AS project_name, t.work_package_id, w.name AS work_package_name, t.title, t.description, t.status, t.version,
            t.priority, t.due_date, t.estimate_minutes, t.reported_pct, t.requires_acceptance, t.acceptance_criteria,
            t.evidence_required, t.blocked_reason, t.responsible_employee_id, r.full_name AS responsible_name,
            t.reviewer_employee_id, v.full_name AS reviewer_name
     FROM task t JOIN project p ON p.id = t.project_id JOIN employee r ON r.id = t.responsible_employee_id
     LEFT JOIN employee v ON v.id = t.reviewer_employee_id LEFT JOIN work_package w ON w.id = t.work_package_id
     WHERE t.id = $1`,
    [taskId],
  );
  const x = rows[0]!;
  const collaborators = (
    await db.query<TaskPerson>(
      `SELECT e.id, e.full_name AS name FROM task_collaborator c JOIN employee e ON e.id = c.employee_id
       WHERE c.task_id = $1 ORDER BY e.full_name, e.id`,
      [taskId],
    )
  ).rows;
  const preds = (
    await db.query<{ id: string; title: string; status: string; due_date: string | null }>(
      `SELECT t.id, t.title, t.status, t.due_date FROM task_dependency d JOIN task t ON t.id = d.predecessor_id
       WHERE d.successor_id = $1 ORDER BY t.due_date NULLS LAST, t.id`,
      [taskId],
    )
  ).rows;
  const late = new Set(
    preds.length === 0
      ? []
      : (await dependencyWarnings(db, access.projectId))
          .filter((w) => w.successor_id === taskId)
          .map((w) => w.predecessor_id),
  );
  const open = x.status !== "done" && x.status !== "cancelled";
  const isResponsible = !!actor.employeeId && actor.employeeId === x.responsible_employee_id;
  const works = isResponsible || collaborators.some((c) => c.id === actor.employeeId);
  const isReviewer = !!actor.employeeId && actor.employeeId === x.reviewer_employee_id;
  return {
    id: taskId,
    projectId: access.projectId,
    projectName: x.project_name,
    workPackageId: x.work_package_id,
    workPackageName: x.work_package_name,
    title: x.title,
    description: x.description,
    status: x.status,
    version: x.version,
    priority: x.priority,
    dueDate: x.due_date,
    estimateMinutes: x.estimate_minutes,
    reportedPct: x.reported_pct,
    requiresAcceptance: x.requires_acceptance,
    acceptanceCriteria: x.acceptance_criteria,
    evidenceRequired: x.evidence_required,
    blockedReason: x.blocked_reason,
    responsible: { id: x.responsible_employee_id, name: x.responsible_name },
    reviewer: x.reviewer_employee_id ? { id: x.reviewer_employee_id, name: x.reviewer_name ?? "" } : null,
    collaborators,
    predecessors: preds.map((p) => ({
      id: p.id,
      title: p.title,
      status: p.status,
      dueDate: p.due_date,
      dueAfter: late.has(p.id),
    })),
    actions: availableActions(actor, x, access.canManage),
    canManage: access.canManage,
    canReport: open && (isResponsible || access.canManage),
    canAddEvidence: open && works,
    canEditChecklist: open && (works || access.canManage),
    canAttach: open && (works || access.canManage || isReviewer),
    warnings:
      open && access.canManage ? await assignmentWarnings(db, x.responsible_employee_id, x.due_date) : [],
  };
}

export interface EvidenceRow {
  id: string;
  kind: "file" | "link" | "note";
  /** Liên kết hoặc nội dung ghi chú; với tệp là id tài liệu. */
  ref: string;
  /** Tệp mới nhất của tài liệu (chỉ `kind = "file"`), tải qua /api/app/files/:id. */
  file_id: string | null;
  file_name: string | null;
  added_by: string | null;
  added_at: Date;
}

export async function listEvidence(
  db: Queryable,
  actor: ActorContext,
  taskId: string,
  page: PageRequest = MAX_PAGE,
): Promise<Page<EvidenceRow>> {
  await requireTaskRead(db, actor, taskId);
  const { rows } = await db.query<EvidenceRow>(
    `SELECT v.id, v.kind, v.ref, f.id AS file_id, f.original_name AS file_name, u.display_name AS added_by, v.added_at
     FROM task_evidence v LEFT JOIN app_user u ON u.id = v.added_by_user_id
     LEFT JOIN LATERAL (
       SELECT o.id, o.original_name FROM document d JOIN document_version dv ON dv.document_id = d.id JOIN file_object o ON o.id = dv.file_id
       WHERE v.kind = 'file' AND d.object_type = 'task' AND d.object_id = v.task_id AND d.id::text = v.ref
       ORDER BY dv.version DESC LIMIT 1
     ) f ON true
     WHERE v.task_id = $1 ORDER BY v.added_at, v.id LIMIT $2 OFFSET $3`,
    [taskId, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

export interface HistoryRow {
  id: string;
  at: Date;
  actor: string | null;
  action: string;
  from_status: string | null;
  to_status: string | null;
  reason: string | null;
  changes: {
    before?: Record<string, unknown>;
    after?: Record<string, unknown>;
    /** `action = "feedback"`: loại phản hồi; `action = "checklist"`: thao tác trên mục. */
    kind?: string;
    op?: string;
  } | null;
}

/** Lịch sử việc, mới nhất trước (W3); id người trong `changes` đổi thành tên để đọc được. */
export async function listHistory(
  db: Queryable,
  actor: ActorContext,
  taskId: string,
  page: PageRequest = MAX_PAGE,
): Promise<Page<HistoryRow>> {
  await requireTaskRead(db, actor, taskId);
  const { rows } = await db.query<HistoryRow>(
    `SELECT h.id, h.at, u.display_name AS actor, h.action, h.from_status, h.to_status, h.reason, h.changes
     FROM task_history h LEFT JOIN app_user u ON u.id = h.actor_user_id
     WHERE h.task_id = $1 ORDER BY h.id DESC LIMIT $2 OFFSET $3`,
    [taskId, fetchLimit(page), page.offset],
  );
  const PEOPLE = ["responsibleEmployeeId", "reviewerEmployeeId", "collaborators"];
  const sides = rows.flatMap((r) => [r.changes?.before, r.changes?.after]).filter((s) => s !== undefined);
  const ids = sides.flatMap((s) => PEOPLE.flatMap((k) => s[k] ?? [])) as string[];
  const packages = sides.flatMap((s) => s.workPackageId ?? []) as string[];
  const names = new Map<string, string>();
  if (ids.length + packages.length > 0) {
    const n = await db.query<{ id: string; name: string }>(
      `SELECT id, full_name AS name FROM employee WHERE company_id = $1 AND id = ANY($2::uuid[])
       UNION ALL SELECT id, name FROM work_package WHERE company_id = $1 AND id = ANY($3::uuid[])`,
      [actor.companyId, ids, packages],
    );
    for (const r of n.rows) names.set(r.id, r.name);
  }
  const named = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(named) : typeof v === "string" ? (names.get(v) ?? v) : v;
  for (const s of sides) for (const k of [...PEOPLE, "workPackageId"]) if (k in s) s[k] = named(s[k]);
  return toPage(rows, page);
}
