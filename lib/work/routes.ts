// Route công việc: GET /api/app/tasks (việc của tôi), POST /api/app/tasks (tạo), POST /api/app/tasks/:id/:action (chuyển trạng
// thái, kèm version), POST /tasks/:id/{update,evidence,evidence-file,dependencies,feedback,checklist}, GET /tasks/:id/evidence,
// POST /tasks/:id/checklist/:itemId/:op.
import { z } from "zod";
import { getPool, withTx, type Queryable } from "../db/index.ts";
import {
  guarded,
  json,
  readFormCapped,
  readJson,
  withActor,
  type ActorRequestContext,
  type GuardOptions,
  EMPLOYEE_WRITE,
} from "../http/index.ts";
import { MAX_FILE_BYTES, uploadFile } from "../files/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, MAX_PAGE, parsePage, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { kb } from "../nen/units.ts";
import { pathId } from "./path.ts";
import { assignmentWarnings } from "./progress.ts";
import { addChecklistItem, changeChecklistItem, CHECKLIST_OPS, type ChecklistOp } from "./checklist.ts";
import {
  ChecklistAddBody,
  ChecklistOpBody,
  DependencyBody,
  EvidenceBody,
  FeedbackBody,
  TaskCreateBody,
  TaskUpdateBody,
} from "./schemas.ts";
import { listEvidence, taskDetail } from "./task-read.ts";
import {
  addDependency,
  removeDependency,
  addEvidence,
  createTask,
  requireEvidenceWriter,
  transitionTask,
  updateTask,
  type TaskAction,
  type TaskChanges,
} from "./tasks.ts";
import { sendFeedback } from "./week-plan.ts";
import { t } from "../i18n/index.ts";
import { parseUuid, uuidField } from "../nen/uuid.ts";

export const ACTIONS: readonly TaskAction[] = [
  "start",
  "submit",
  "block",
  "unblock",
  "accept",
  "return",
  "reopen",
  "cancel",
];

/** Truy vấn lõi "việc của tôi" — xuất ra để test EXPLAIN (DB-PERF-001, docs/db/explain). */
export const MY_TASKS_SQL = `SELECT t.id, t.title, t.status, t.due_date, t.priority, t.version, p.name AS project_name,
            CASE WHEN t.responsible_employee_id = $2 THEN 'responsible' ELSE 'reviewer' END AS role
     FROM task t JOIN project p ON p.id = t.project_id
     WHERE t.company_id = $1 AND t.status NOT IN ('done', 'cancelled')
       AND (t.responsible_employee_id = $2 OR (t.reviewer_employee_id = $2 AND t.status = 'awaiting_acceptance'))
     ORDER BY t.priority, t.due_date NULLS LAST, t.created_at, t.id LIMIT $3 OFFSET $4`;

export interface MyTaskRow {
  id: string;
  title: string;
  status: string;
  due_date: string | null;
  priority: number;
  version: number;
  project_name: string;
  role: "responsible" | "reviewer";
}

/** Một trang việc của tôi (XC-PERF-006); mặc định trang lớn nhất cho màn hình server-render. */
export async function myTasksPage(
  db: Queryable,
  companyId: string,
  employeeId: string | null,
  page: PageRequest = MAX_PAGE,
): Promise<Page<MyTaskRow>> {
  if (!employeeId) return toPage([], page);
  const { rows } = await db.query<MyTaskRow>(MY_TASKS_SQL, [
    companyId,
    employeeId,
    fetchLimit(page),
    page.offset,
  ]);
  return toPage(rows, page);
}

export async function myTasks(db: Queryable, companyId: string, employeeId: string | null) {
  return (await myTasksPage(db, companyId, employeeId)).items;
}

export const getTasks = withActor(async (ctx) =>
  json(
    await myTasksPage(
      getPool(),
      ctx.actor.companyId,
      ctx.actor.employeeId,
      parsePage(new URL(ctx.req.url).searchParams),
    ),
  ),
);

/** Thân POST /api/app/tasks/:id/:action — xuất ra cho hợp đồng OpenAPI. */
export const Body = z.object({
  version: z.number().int().positive(),
  reason: z.string().max(1000).nullish(),
});

async function taskAction(ctx: ActorRequestContext): Promise<Response> {
  const parts = new URL(ctx.req.url).pathname.split("/");
  const action = parts.pop() as TaskAction;
  const id = parseUuid(parts.pop());
  if (id === null || !ACTIONS.includes(action))
    throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThay"));
  const b = Body.parse(await readJson(ctx.req));
  const version = await withTx((tx) =>
    transitionTask(tx, ctx.actor, id, action, { expectedVersion: b.version, reason: b.reason }),
  );
  return json({ id, version });
}

export const postTaskAction = withActor(taskAction, { idempotent: true }); // ARC-INT-001, BE-API-008

/** Bản ghi `task` của hàng chờ ngoại tuyến. Chỉ thao tác của người làm: nghiệm thu, trả lại, mở lại, huỷ là phê duyệt nên cần mạng. */
const QueuedTask = z.object({
  task_id: uuidField(),
  action: z.enum(["start", "submit", "block", "unblock"]),
  version: Body.shape.version,
  reason: Body.shape.reason,
});

/**
 * Bản ghi hàng chờ → đúng request trực tuyến với khoá = id bản ghi: cùng idempotency, `version` và quyền. Lần bấm trực tuyến mất
 * phản hồi rồi vào hàng chờ dùng lại khoá đó nên không chuyển trạng thái hai lần.
 */
export async function applyQueuedTask(ctx: ActorRequestContext, id: string, payload: unknown): Promise<void> {
  const { task_id, action, version, reason } = QueuedTask.parse(payload);
  const req = new Request(new URL(`/api/app/tasks/${task_id}/${action}`, ctx.req.url), {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": id },
    body: JSON.stringify({ version, reason }),
  });
  const sub = { ...ctx, req };
  await guarded(sub, { idempotent: true }, () => taskAction(sub));
}

const IDEMPOTENT: GuardOptions = { idempotent: true };

/** Cảnh báo người thực hiện đang nghỉ vào ngày hạn (S-WK-04): không chặn, trả kèm để nơi gọi hiển thị. */
const warningsJson = (w: Awaited<ReturnType<typeof assignmentWarnings>>) =>
  w.map((x) => ({ code: x.code, employee_id: x.employeeId, date: x.date }));

export const postTask = withActor(async (ctx) => {
  const b = TaskCreateBody.parse(await readJson(ctx.req));
  const r = await withTx(async (tx) => {
    const id = await createTask(tx, ctx.actor, {
      projectId: b.project_id,
      workPackageId: b.work_package_id,
      title: b.title,
      description: b.description,
      responsibleEmployeeId: b.responsible_employee_id,
      reviewerEmployeeId: b.reviewer_employee_id,
      collaborators: b.collaborator_ids,
      dueDate: b.due_date,
      priority: b.priority,
      estimateMinutes: b.estimate_minutes,
      requiresAcceptance: b.requires_acceptance,
      acceptanceCriteria: b.acceptance_criteria,
      evidenceRequired: b.evidence_required,
    });
    return { id, warnings: await assignmentWarnings(tx, b.responsible_employee_id, b.due_date ?? null) };
  });
  return json({ id: r.id, warnings: warningsJson(r.warnings) }, 201);
}, IDEMPOTENT);

export const postTaskUpdate = withActor(async (ctx) => {
  const id = pathId(ctx.req, 1);
  const b = TaskUpdateBody.parse(await readJson(ctx.req));
  const all: Record<keyof TaskChanges, unknown> = {
    title: b.title,
    description: b.description,
    workPackageId: b.work_package_id,
    responsibleEmployeeId: b.responsible_employee_id,
    reviewerEmployeeId: b.reviewer_employee_id,
    collaborators: b.collaborator_ids,
    dueDate: b.due_date,
    priority: b.priority,
    estimateMinutes: b.estimate_minutes,
    acceptanceCriteria: b.acceptance_criteria,
    evidenceRequired: b.evidence_required,
    reportedPct: b.reported_pct,
  };
  // Khoá vắng mặt = không đổi: `updateTask` xét quyền và đòi lý do theo khoá CÓ mặt.
  const changes: TaskChanges = Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined));
  if (Object.keys(changes).length === 0) throw new AppError("VALIDATION", 422, t("err.work.chuaCoThayDoi"));
  const r = await withTx(async (tx) => {
    const version = await updateTask(tx, ctx.actor, id, b.version, changes, b.reason);
    return { version, warnings: (await taskDetail(tx, ctx.actor, id)).warnings };
  });
  return json({ id, version: r.version, warnings: warningsJson(r.warnings) });
}, IDEMPOTENT);

export const getEvidence = withActor(async (ctx) =>
  json(
    await listEvidence(
      getPool(),
      ctx.actor,
      pathId(ctx.req, 1),
      parsePage(new URL(ctx.req.url).searchParams),
    ),
  ),
);

export const postEvidence = withActor(async (ctx) => {
  const taskId = pathId(ctx.req, 1);
  const b = EvidenceBody.parse(await readJson(ctx.req));
  const id = await withTx((tx) => addEvidence(tx, ctx.actor, taskId, b));
  return json({ id }, 201);
}, IDEMPOTENT);

/** Tải tệp và ghi nhận làm bằng chứng trong MỘT giao dịch: không có tệp mồ côi khi bước ghi bằng chứng bị từ chối. */
export const postEvidenceFile = withActor(
  async (ctx) => {
    const taskId = pathId(ctx.req, 1);
    await withTx((tx) => requireEvidenceWriter(tx, ctx.actor, taskId)); // kiểm quyền trước khi nhận 20 MB vào kho
    let form: FormData;
    try {
      form = await readFormCapped(ctx.req, MAX_FILE_BYTES + kb(64));
    } catch (e) {
      if (e instanceof AppError && e.code === "PAYLOAD_TOO_LARGE")
        throw new AppError("PAYLOAD_TOO_LARGE", 413, t("err.files.tepVuot20Mb"));
      throw e;
    }
    const file = form.get("file");
    if (!(file instanceof File) || file.size === 0)
      throw new AppError("VALIDATION", 422, t("err.files.thieuTep"));
    let id = "";
    await uploadFile(
      getPool(),
      ctx.actor,
      {
        objectType: "task",
        objectId: taskId,
        originalName: file.name,
        data: Buffer.from(await file.arrayBuffer()),
        onRecorded: async (tx, documentId) => {
          id = await addEvidence(tx, ctx.actor, taskId, { kind: "file", ref: documentId });
        },
      },
      ctx.requestId,
    );
    return json({ id }, 201);
  },
  { idempotent: true, rateLimit: { bucket: "files.post", max: 60, windowSec: 60 } }, // cùng nhóm đếm với POST /files
);

export const postDependency = withActor(async (ctx) => {
  const taskId = pathId(ctx.req, 1);
  const b = DependencyBody.parse(await readJson(ctx.req));
  await withTx((tx) => addDependency(tx, ctx.actor, b.predecessor_id, taskId));
  return json({ ok: true });
}, IDEMPOTENT);

export const postDependencyRemove = withActor(async (ctx) => {
  const taskId = pathId(ctx.req, 2);
  const b = DependencyBody.parse(await readJson(ctx.req));
  await withTx((tx) => removeDependency(tx, ctx.actor, b.predecessor_id, taskId));
  return json({ ok: true });
}, IDEMPOTENT);

export const postFeedback = withActor(
  async (ctx) => {
    const taskId = pathId(ctx.req, 1);
    const b = FeedbackBody.parse(await readJson(ctx.req));
    await withTx((tx) => sendFeedback(tx, ctx.actor, taskId, b));
    return json({ ok: true }, 201);
  },
  { ...IDEMPOTENT, rateLimit: EMPLOYEE_WRITE },
);

export const postChecklistItem = withActor(
  async (ctx) => {
    const taskId = pathId(ctx.req, 1);
    const b = ChecklistAddBody.parse(await readJson(ctx.req));
    const id = await withTx((tx) => addChecklistItem(tx, ctx.actor, taskId, b.text));
    return json({ id }, 201);
  },
  { ...IDEMPOTENT, rateLimit: EMPLOYEE_WRITE },
);

export const postChecklistOp = withActor(
  async (ctx) => {
    const op = new URL(ctx.req.url).pathname.split("/").pop() as ChecklistOp;
    if (!CHECKLIST_OPS.includes(op)) throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThay"));
    const [taskId, itemId] = [pathId(ctx.req, 3), pathId(ctx.req, 1)];
    const b = ChecklistOpBody.parse(await readJson(ctx.req));
    const version = await withTx((tx) => changeChecklistItem(tx, ctx.actor, taskId, itemId, op, b.version));
    return json({ id: itemId, version });
  },
  { ...IDEMPOTENT, rateLimit: EMPLOYEE_WRITE },
);
