// Checklist trong công việc (SPEC-work §Checklist): ghi nhớ của người làm, không thay tiêu chí nghiệm thu. Mọi thao tác khoá dòng
// `task` trước (requireTaskWorker) nên vị trí không trùng, không vượt trần; KHÔNG đổi version, tiến độ hay trạng thái của việc.
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { t as tr } from "../i18n/index.ts";
import { requireTaskRead } from "./task-read.ts";
import { history, requireTaskWorker, type TaskRow } from "./tasks.ts";

export const CHECKLIST_MAX = 50;
export const CHECKLIST_OPS = ["check", "uncheck", "up", "down", "remove"] as const;
export type ChecklistOp = (typeof CHECKLIST_OPS)[number];

export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
  version: number;
}

/** Mọi mục của việc theo thứ tự (có trần `CHECKLIST_MAX` nên trả trọn). */
export async function listChecklist(
  db: Queryable,
  actor: ActorContext,
  taskId: string,
): Promise<ChecklistItem[]> {
  await requireTaskRead(db, actor, taskId);
  const { rows } = await db.query<ChecklistItem>(
    "SELECT id, text, done, version FROM task_checklist_item WHERE task_id = $1 ORDER BY seq, id",
    [taskId],
  );
  return rows;
}

const writer = async (tx: Queryable, actor: ActorContext, taskId: string): Promise<TaskRow> =>
  (await requireTaskWorker(tx, actor, taskId, "task.checklist", { orManager: true })).task;

/** Nội dung mục là văn bản tự do: lịch sử và audit chỉ giữ thao tác và id mục. */
const record = (tx: Queryable, actor: ActorContext, task: TaskRow, op: ChecklistOp | "add", itemId: string) =>
  history(tx, actor, task.id, "checklist", task.status, task.status, { op, itemId }, null);

export async function addChecklistItem(
  tx: Queryable,
  actor: ActorContext,
  taskId: string,
  text: string,
): Promise<string> {
  const task = await writer(tx, actor, taskId);
  const { rows } = await tx.query<{ n: number; last: number }>(
    "SELECT count(*)::int AS n, COALESCE(max(seq), 0) AS last FROM task_checklist_item WHERE task_id = $1",
    [taskId],
  );
  if (rows[0]!.n >= CHECKLIST_MAX)
    throw new AppError("CHECKLIST_FULL", 422, tr("err.work.checklistDay", { max: CHECKLIST_MAX }));
  const ins = await tx.query<{ id: string }>(
    `INSERT INTO task_checklist_item (company_id, task_id, seq, text, created_by_user_id)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [actor.companyId, taskId, rows[0]!.last + 1, text, actor.userId],
  );
  await record(tx, actor, task, "add", ins.rows[0]!.id);
  return ins.rows[0]!.id;
}

/**
 * Tích, bỏ tích, đổi chỗ với mục kề, bỏ. `expectedVersion` cũ → 409. Lên ở đầu, xuống ở cuối, tích mục đã tích: không có gì để đổi
 * nên trả version hiện tại, không ghi lịch sử.
 */
export async function changeChecklistItem(
  tx: Queryable,
  actor: ActorContext,
  taskId: string,
  itemId: string,
  op: ChecklistOp,
  expectedVersion: number,
): Promise<number> {
  const task = await writer(tx, actor, taskId);
  const { rows } = await tx.query<{ id: string; seq: number; done: boolean; version: number }>(
    "SELECT id, seq, done, version FROM task_checklist_item WHERE task_id = $1 ORDER BY seq, id",
    [taskId],
  );
  const at = rows.findIndex((r) => r.id === itemId);
  const item = rows[at];
  if (!item) throw new AppError("NOT_FOUND", 404, tr("err.work.khongTimThayMucChecklist"));
  if (item.version !== expectedVersion)
    throw new AppError("VERSION_CONFLICT", 409, tr("err.work.duLieuDaDuocNguoiKhac"), {
      currentVersion: item.version,
    });
  if (op === "remove") await tx.query("DELETE FROM task_checklist_item WHERE id = $1", [itemId]);
  else if (op === "check" || op === "uncheck") {
    if (item.done === (op === "check")) return item.version;
    await tx.query("UPDATE task_checklist_item SET done = $2, version = version + 1 WHERE id = $1", [
      itemId,
      op === "check",
    ]);
  } else {
    const other = rows[op === "up" ? at - 1 : at + 1];
    if (!other) return item.version;
    await tx.query("UPDATE task_checklist_item SET seq = $2, version = version + 1 WHERE id = $1", [
      itemId,
      other.seq,
    ]);
    // Mục kề chỉ nhường chỗ: giữ version để người đang tích nó không gặp 409.
    await tx.query("UPDATE task_checklist_item SET seq = $2 WHERE id = $1", [other.id, item.seq]);
  }
  await record(tx, actor, task, op, itemId);
  return item.version + 1;
}
