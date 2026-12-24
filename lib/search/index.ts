// Tìm kiếm cơ bản (kế hoạch §4 P0): việc, dự án, tiêu đề tài liệu. Quyền đọc lọc NGAY TRONG truy vấn, cùng điều kiện với
// `listProjects` (việc và tài liệu theo quyền đọc dự án chứa nó), nên LIMIT không cắt nhầm và không đếm lộ mục ngoài quyền.
// Từ khoá có thể là tên người: không ghi vào log, audit hay thông điệp lỗi.
import { z } from "zod";
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { containsNul } from "../nen/text.ts";
import { projectScope, type ProjectStatus } from "../work/project-read.ts";
import type { TaskStatus } from "../work/tasks.ts";

export const SEARCH_MIN = 2;
export const SEARCH_MAX = 100;
/** Trần mỗi loại; còn nữa thì `more` = true để người dùng gõ cụ thể hơn. */
export const SEARCH_LIMIT = 20;

const bad = () => t("err.search.tuKhoa", { min: SEARCH_MIN, max: SEARCH_MAX });
export const SearchQuery = z
  .string({ error: bad })
  .trim()
  .min(SEARCH_MIN, { error: bad })
  .max(SEARCH_MAX, { error: bad })
  .refine((q) => !containsNul(q), { error: bad });

export interface Found<T> {
  items: T[];
  more: boolean;
}
export interface SearchResult {
  tasks: Found<{ id: string; title: string; status: TaskStatus; project_name: string }>;
  projects: Found<{ id: string; code: string; name: string; status: ProjectStatus }>;
  documents: Found<{
    id: string;
    title: string;
    object_type: "task" | "project";
    object_id: string;
    object_name: string;
  }>;
}

/** Mẫu ILIKE khớp theo nghĩa đen: `%`, `_`, `\` của người dùng không phải ký tự đại diện. */
export const likePattern = (q: string): string => `%${q.replace(/[\\%_]/g, "\\$&")}%`;

/**
 * Một truy vấn cho cả ba loại để điều kiện quyền chỉ viết một chỗ (`readable`).
 * $1 công ty · $2 đọc mọi dự án · $3 dự án theo grant · $4 nhân viên · $5 mẫu · $6 số dòng mỗi loại.
 */
const SEARCH_SQL = `
  WITH readable AS (
    SELECT p.id, p.code, p.name, p.status FROM project p
     WHERE p.company_id = $1
       AND ($2 OR p.id = ANY($3::uuid[]) OR p.manager_employee_id = $4
            OR EXISTS (SELECT 1 FROM project_member m WHERE m.project_id = p.id AND m.employee_id = $4)))
  SELECT
    (SELECT COALESCE(json_agg(x), '[]') FROM (
       SELECT t.id, t.title, t.status, p.name AS project_name FROM task t JOIN readable p ON p.id = t.project_id
        WHERE t.company_id = $1 AND t.title ILIKE $5
        ORDER BY t.status IN ('done', 'cancelled'), t.created_at DESC, t.id LIMIT $6) x) AS tasks,
    (SELECT COALESCE(json_agg(x), '[]') FROM (
       SELECT p.id, p.code, p.name, p.status FROM readable p WHERE p.name ILIKE $5 OR p.code ILIKE $5
        ORDER BY p.status = 'closed', p.code, p.id LIMIT $6) x) AS projects,
    (SELECT COALESCE(json_agg(x), '[]') FROM (
       SELECT d.id, d.title, d.object_type, d.object_id, COALESCE(t.title, p.name) AS object_name
         FROM document d
         LEFT JOIN task t ON d.object_type = 'task' AND t.id = d.object_id
         JOIN readable p ON p.id = CASE WHEN d.object_type = 'project' THEN d.object_id ELSE t.project_id END
        WHERE d.company_id = $1 AND d.title ILIKE $5
        ORDER BY d.created_at DESC, d.id LIMIT $6) x) AS documents`;

const found = <T>(rows: T[]): Found<T> => ({
  items: rows.slice(0, SEARCH_LIMIT),
  more: rows.length > SEARCH_LIMIT,
});

/** `q` đã qua `SearchQuery`. */
export async function search(db: Queryable, actor: ActorContext, q: string): Promise<SearchResult> {
  const scope = projectScope(actor, ["project.read", "project.manage"]);
  const { rows } = await db.query<{ [K in keyof SearchResult]: SearchResult[K]["items"] }>(SEARCH_SQL, [
    actor.companyId,
    scope.all,
    scope.ids,
    actor.employeeId,
    likePattern(q),
    SEARCH_LIMIT + 1,
  ]);
  const r = rows[0]!;
  return { tasks: found(r.tasks), projects: found(r.projects), documents: found(r.documents) };
}
