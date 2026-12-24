// Màn hình quản trị CMS (day-du-7): danh sách, chi tiết, và lớp chống ghi đè cho các hàm ghi ở index.ts.
// `tag` là băm nội dung của hàng đang xem: mọi thao tác gửi lại tag, lệch → 409 VERSION_CONFLICT. Nhờ vậy người duyệt chỉ duyệt đúng
// nội dung đã đọc, và hai thẻ trình duyệt không đè bản nháp của nhau. Quyền kiểm ở lib/cms/routes.ts và ở trang.
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { t } from "../i18n/index.ts";
import type { CmsActor, Content, PageType, Revision, RevisionStatus } from "./index.ts";

/**
 * Trạng thái công khai của TRANG. `archived_at` là mốc gỡ, không phải cờ ẩn: trang từng gỡ rồi xuất bản lại vẫn là `live`.
 * live: đang hiện · scheduled: chưa hiện, có bản hẹn giờ · archived: đã gỡ, không còn gì hiện · unpublished: chưa từng hiện.
 */
const PAGE_STATES = ["live", "scheduled", "archived", "unpublished"] as const;
export type PageState = (typeof PAGE_STATES)[number];
/** Bộ lọc danh sách: trạng thái công khai, hoặc `in_review` = có bản đang chờ duyệt. */
export const PAGE_FILTERS = [...PAGE_STATES, "in_review"] as const;
export type PageFilter = (typeof PAGE_FILTERS)[number];

export interface AdminPageRow {
  id: string;
  type: PageType;
  slug: string;
  archived_at: Date | null;
  title: string;
  state: PageState;
  live_version: number | null;
  next_publish_at: Date | null;
  last_version: number;
  last_status: RevisionStatus;
  in_review: boolean;
  tag: string;
}

// $1 = công ty, $2 = thời điểm xét. Điều kiện "đang hiện" cùng nghĩa với VISIBLE_SQL ở index.ts.
const PAGES_SQL = `
  SELECT v.*, CASE WHEN v.live_version IS NOT NULL THEN 'live' WHEN v.next_publish_at IS NOT NULL THEN 'scheduled'
                   WHEN v.archived_at IS NOT NULL THEN 'archived' ELSE 'unpublished' END AS state
    FROM (
      SELECT p.id, p.type, p.slug, p.archived_at, COALESCE(live.title, last.title) AS title, live.version AS live_version,
             last.version AS last_version, last.status AS last_status, agg.next_publish_at, agg.in_review, agg.touched_at,
             encode(sha256(convert_to(p::text || agg.sig, 'UTF8')), 'hex') AS tag
        FROM cms_page p
        CROSS JOIN LATERAL (
          SELECT r.version, r.status, r.title FROM cms_revision r WHERE r.page_id = p.id ORDER BY r.version DESC LIMIT 1) last
        CROSS JOIN LATERAL (
          SELECT min(r.publish_at) FILTER (WHERE r.status = 'published' AND r.publish_at > $2) AS next_publish_at,
                 bool_or(r.status = 'in_review') AS in_review, max(r.created_at) AS touched_at,
                 string_agg(r.version || r.status || COALESCE(extract(epoch FROM r.publish_at)::text, ''), ',' ORDER BY r.version) AS sig
            FROM cms_revision r WHERE r.page_id = p.id) agg
        LEFT JOIN LATERAL (
          SELECT r.version, r.title FROM cms_revision r
           WHERE r.page_id = p.id AND r.status = 'published' AND r.publish_at <= $2
             AND (p.archived_at IS NULL OR r.publish_at > p.archived_at)
           ORDER BY r.publish_at DESC, r.version DESC LIMIT 1) live ON true
       WHERE p.company_id = $1) v`;

const PAGE_COLS =
  "id, type, slug, archived_at, title, state, live_version, next_publish_at, last_version, last_status, in_review, tag";

export async function listAdminPages(
  db: Queryable,
  companyId: string,
  filter: PageFilter | null,
  page: PageRequest,
  now: Date = new Date(),
): Promise<Page<AdminPageRow>> {
  const { rows } = await db.query<AdminPageRow>(
    // sql-interp-allow: PAGES_SQL và PAGE_COLS là hằng module; bộ lọc và phân trang đi qua tham số.
    `SELECT ${PAGE_COLS} FROM (${PAGES_SQL}) s
      WHERE $3::text IS NULL OR s.state = $3 OR ($3 = 'in_review' AND s.in_review)
      ORDER BY s.touched_at DESC, s.id LIMIT $4 OFFSET $5`,
    [companyId, now, filter, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

export async function getAdminPage(
  db: Queryable,
  companyId: string,
  id: string,
  now: Date = new Date(),
): Promise<AdminPageRow | null> {
  const { rows } = await db.query<AdminPageRow>(
    // sql-interp-allow: PAGES_SQL và PAGE_COLS là hằng module; giá trị đi qua tham số.
    `SELECT ${PAGE_COLS} FROM (${PAGES_SQL} WHERE v.id = $3) s`,
    [companyId, now, id],
  );
  return rows[0] ?? null;
}

export interface AdminRevision extends Revision {
  type: PageType;
  slug: string;
  authorName: string;
  reviewerName: string | null;
  createdAt: Date;
  restoredFrom: number | null;
  tag: string;
}

const REVISION_SQL = `
  SELECT r.id, r.page_id AS "pageId", r.version, r.title, r.summary, r.body_markdown AS "bodyMarkdown", r.seo_title AS "seoTitle",
         r.seo_description AS "seoDescription", r.canonical_url AS "canonicalUrl",
         r.cover_media_id AS "coverMediaId", r.status, r.author_user_id AS "authorUserId",
         r.reviewer_user_id AS "reviewerUserId", r.publish_at AS "publishAt", r.created_at AS "createdAt",
         r.restored_from_version AS "restoredFrom", p.type, p.slug, a.display_name AS "authorName",
         v.display_name AS "reviewerName", encode(sha256(convert_to(r::text, 'UTF8')), 'hex') AS tag
    FROM cms_revision r JOIN cms_page p ON p.id = r.page_id
    JOIN app_user a ON a.id = r.author_user_id LEFT JOIN app_user v ON v.id = r.reviewer_user_id
   WHERE r.company_id = $1`;

export async function getAdminRevision(
  db: Queryable,
  companyId: string,
  id: string,
): Promise<AdminRevision | null> {
  // sql-interp-allow: REVISION_SQL là hằng module; giá trị đi qua tham số.
  const { rows } = await db.query<AdminRevision>(`${REVISION_SQL} AND r.id = $2`, [companyId, id]);
  return rows[0] ?? null;
}

/** Lịch sử phiên bản của một trang, mới nhất trước. */
export async function listAdminRevisions(
  db: Queryable,
  companyId: string,
  pageId: string,
  page: PageRequest,
): Promise<Page<AdminRevision>> {
  const { rows } = await db.query<AdminRevision>(
    // sql-interp-allow: REVISION_SQL là hằng module; giá trị đi qua tham số.
    `${REVISION_SQL} AND r.page_id = $2 ORDER BY r.version DESC LIMIT $3 OFFSET $4`,
    [companyId, pageId, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

/** Trạng thái hiển thị của một PHIÊN BẢN; bản `published` tách thành live | scheduled | archived (đã gỡ) | replaced (bản khác thay). */
export type RevisionState =
  Exclude<RevisionStatus, "published"> | "live" | "scheduled" | "archived" | "replaced";

export function revisionState(
  r: Pick<Revision, "version" | "status" | "publishAt">,
  page: Pick<AdminPageRow, "archived_at" | "live_version">,
  now: Date,
): RevisionState {
  if (r.status !== "published") return r.status;
  if (r.publishAt !== null && r.publishAt > now) return "scheduled";
  if (r.version === page.live_version) return "live";
  return r.publishAt !== null && page.archived_at !== null && r.publishAt <= page.archived_at
    ? "archived"
    : "replaced";
}

const conflict = () => new AppError("VERSION_CONFLICT", 409, t("err.cms.noiDungDaDoi"));

/** Khoá trang rồi so tag. Mọi thao tác quản trị khoá TRANG trước nên trạng thái trang và phiên bản không đổi giữa chừng. */
export async function lockPageAt(tx: Queryable, a: CmsActor, pageId: string, tag: string): Promise<void> {
  await tx.query("SELECT 1 FROM cms_page WHERE company_id = $1 AND id = $2 FOR UPDATE", [
    a.companyId,
    pageId,
  ]);
  const page = await getAdminPage(tx, a.companyId, pageId);
  if (!page) throw new AppError("NOT_FOUND", 404, t("err.cms.khongTimThayTrang"));
  if (page.tag !== tag) throw conflict();
}

/** Khoá trang chứa phiên bản rồi so tag của phiên bản (cùng thứ tự khoá với publish/archivePage). */
export async function lockRevisionAt(
  tx: Queryable,
  a: CmsActor,
  revisionId: string,
  tag: string,
): Promise<AdminRevision> {
  await tx.query(
    `SELECT 1 FROM cms_page WHERE company_id = $1
        AND id = (SELECT page_id FROM cms_revision WHERE company_id = $1 AND id = $2) FOR UPDATE`,
    [a.companyId, revisionId],
  );
  const rev = await getAdminRevision(tx, a.companyId, revisionId);
  if (!rev) throw new AppError("NOT_FOUND", 404, t("err.cms.khongTimThayPhienBan"));
  if (rev.tag !== tag) throw conflict();
  return rev;
}

/** Nội dung của một phiên bản cũ, để mở bản nháp mới từ đó. */
export async function contentOfVersion(
  tx: Queryable,
  a: CmsActor,
  pageId: string,
  version: number,
): Promise<Content> {
  const { rows } = await tx.query<AdminRevision>(
    // sql-interp-allow: REVISION_SQL là hằng module; giá trị đi qua tham số.
    `${REVISION_SQL} AND r.page_id = $2 AND r.version = $3`,
    [a.companyId, pageId, version],
  );
  if (!rows[0]) throw new AppError("NOT_FOUND", 404, t("err.cms.khongTimThayPhienBan"));
  return rows[0];
}

/** Lý do trả lại gần nhất của một phiên bản (lưu ở audit cùng giao dịch trả lại); chưa từng bị trả → null. */
export async function lastReturnReason(
  db: Queryable,
  companyId: string,
  revisionId: string,
): Promise<string | null> {
  const { rows } = await db.query<{ reason: string | null }>(
    `SELECT reason FROM audit_event
      WHERE object_type = 'cms_revision' AND object_id = $2 AND company_id = $1 AND action = 'cms.return'
      ORDER BY occurred_at DESC, seq DESC LIMIT 1`,
    [companyId, revisionId],
  );
  return rows[0]?.reason ?? null;
}
