// Kiểu xem bảng và lịch của danh sách việc (SPEC-work §Màn hình công việc). Tập việc của "việc của tôi" và "việc của dự án" giống hệt
// danh sách tương ứng (`MY_TASKS_SQL`, `listProjectTasks`): đổi kiểu xem không mở thêm và không giấu bớt việc nào.
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { MAX_PAGE, toPage, fetchLimit, type Page } from "../nen/pagination.ts";
import { availableActions, requireProjectRead, type TaskAction, type TaskStatus } from "./tasks.ts";

/** Số thẻ tối đa mỗi cột của bảng. */
export const BOARD_COLUMN_MAX = 30;

export interface TaskCard {
  id: string;
  title: string;
  status: TaskStatus;
  due_date: string | null;
  priority: number;
  version: number;
  project_name: string;
  responsible_name: string;
  role: "responsible" | "reviewer";
  actions: TaskAction[];
}
type Row = Omit<TaskCard, "actions"> & {
  responsible_employee_id: string;
  reviewer_employee_id: string | null;
};

/** `null` = việc của tôi; có id = việc của dự án đó. */
export type TaskSet = { projectId: string } | null;

const OPEN: readonly TaskStatus[] = ["todo", "in_progress", "blocked", "awaiting_acceptance"];
const ALL: readonly TaskStatus[] = [...OPEN, "done", "cancelled"];

const COLUMNS = `t.id, t.title, t.status, t.due_date, t.priority, t.version, p.name AS project_name, r.full_name AS responsible_name,
  t.responsible_employee_id, t.reviewer_employee_id,
  CASE WHEN t.responsible_employee_id = $2 THEN 'responsible' ELSE 'reviewer' END AS role`;
/** $1 công ty · $2 nhân viên · $3 dự án (NULL = việc của tôi). */
const FROM = `FROM task t JOIN project p ON p.id = t.project_id JOIN employee r ON r.id = t.responsible_employee_id
  WHERE t.company_id = $1 AND (t.project_id = $3::uuid OR ($3::uuid IS NULL AND t.status NOT IN ('done', 'cancelled')
    AND (t.responsible_employee_id = $2 OR (t.reviewer_employee_id = $2 AND t.status = 'awaiting_acceptance'))))`;

/** Kiểm quyền đọc dự án; trả quyền quản lý để tính thao tác. Việc của tôi: thao tác theo vai trò trên từng việc. */
async function manages(db: Queryable, actor: ActorContext, set: TaskSet): Promise<boolean> {
  return set !== null && (await requireProjectRead(db, actor, set.projectId)).canManage;
}

const card = (actor: ActorContext, canManage: boolean, r: Row): TaskCard => ({
  id: r.id,
  title: r.title,
  status: r.status,
  due_date: r.due_date,
  priority: r.priority,
  version: r.version,
  project_name: r.project_name,
  responsible_name: r.responsible_name,
  role: r.role,
  actions: availableActions(actor, r, canManage),
});

export interface BoardColumn {
  status: TaskStatus;
  /** Tổng số việc ở trạng thái này; lớn hơn `items.length` = bị cắt. */
  total: number;
  items: TaskCard[];
}

/** Bảng theo trạng thái. Trần tính theo TỪNG cột: cột đông không đẩy việc của cột khác ra ngoài. */
export async function taskBoard(db: Queryable, actor: ActorContext, set: TaskSet): Promise<BoardColumn[]> {
  const canManage = await manages(db, actor, set);
  const { rows } = await db.query<Row & { total: number }>(
    // sql-interp-allow: COLUMNS và FROM là hằng SQL đầu tệp; giá trị qua $1–$4.
    `SELECT x.* FROM (
       SELECT ${COLUMNS}, count(*) OVER (PARTITION BY t.status)::int AS total,
              row_number() OVER (PARTITION BY t.status ORDER BY t.priority, t.due_date NULLS LAST, t.created_at, t.id) AS rn
       ${FROM}) x WHERE x.rn <= $4 ORDER BY x.rn`,
    [actor.companyId, actor.employeeId, set?.projectId ?? null, BOARD_COLUMN_MAX],
  );
  return (set === null ? OPEN : ALL).map((status) => {
    const of = rows.filter((r) => r.status === status);
    return { status, total: of[0]?.total ?? 0, items: of.map((r) => card(actor, canManage, r)) };
  });
}

/** Việc có hạn trong [from, to] theo ngày, và số việc chưa có hạn (không nằm trên lịch nào). */
export async function taskCalendar(
  db: Queryable,
  actor: ActorContext,
  set: TaskSet,
  from: string,
  to: string,
): Promise<{ tasks: Page<TaskCard>; undated: number }> {
  const canManage = await manages(db, actor, set);
  const who = [actor.companyId, actor.employeeId, set?.projectId ?? null];
  const { rows } = await db.query<Row>(
    // sql-interp-allow: COLUMNS và FROM là hằng SQL đầu tệp; giá trị qua $1–$6.
    `SELECT ${COLUMNS} ${FROM} AND t.due_date BETWEEN $4::date AND $5::date
     ORDER BY t.due_date, t.priority, t.created_at, t.id LIMIT $6`,
    [...who, from, to, fetchLimit(MAX_PAGE)],
  );
  const undated = await db.query<{ n: number }>(
    // sql-interp-allow: FROM là hằng SQL đầu tệp; giá trị qua $1–$3.
    `SELECT count(*)::int AS n ${FROM} AND t.due_date IS NULL`,
    who,
  );
  return {
    tasks: toPage(
      rows.map((r) => card(actor, canManage, r)),
      MAX_PAGE,
    ),
    undated: undated.rows[0]!.n,
  };
}
