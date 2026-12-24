// Tài liệu có phiên bản của một đối tượng (SPEC-work F-010) cho màn hình: danh sách tài liệu kèm các bản mới nhất, và lịch sử đủ của
// một tài liệu. Quyền đọc = quyền đọc đối tượng chứa; tải từng bản qua /api/app/files/:id (kiểm quyền lại mỗi lần).
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { t as tr } from "../i18n/index.ts";
import { objectAccess, type FileObjectType } from "./index.ts";

/** Số phiên bản hiện sẵn dưới mỗi tài liệu; đủ lịch sử ở `documentVersions`. */
export const LATEST_VERSIONS = 5;

export interface DocumentVersion {
  version: number;
  fileId: string;
  name: string;
  sizeBytes: number;
  uploadedBy: string | null;
  at: Date;
}
export interface DocumentRow {
  id: string;
  title: string;
  versionCount: number;
  /** Đang là bằng chứng của việc: chỉ người thực hiện/phối hợp thêm phiên bản được. */
  evidence: boolean;
  /** Các bản mới nhất, mới trước. */
  versions: DocumentVersion[];
}

interface VersionRow {
  document_id: string;
  version: number;
  file_id: string;
  original_name: string;
  size_bytes: number;
  display_name: string | null;
  created_at: Date;
}
const toVersion = (r: VersionRow): DocumentVersion => ({
  version: r.version,
  fileId: r.file_id,
  name: r.original_name,
  sizeBytes: r.size_bytes,
  uploadedBy: r.display_name,
  at: r.created_at,
});

/** Một trang tài liệu của đối tượng, mới tạo trước. */
export async function listDocuments(
  db: Queryable,
  actor: ActorContext,
  type: FileObjectType,
  objectId: string,
  page: PageRequest,
): Promise<Page<DocumentRow>> {
  await objectAccess(db, actor, type, objectId);
  const { rows } = await db.query<{ id: string; title: string; n: number; evidence: boolean }>(
    `SELECT d.id, d.title, (SELECT count(*)::int FROM document_version v WHERE v.document_id = d.id) AS n,
            (d.object_type = 'task' AND EXISTS (
               SELECT 1 FROM task_evidence e WHERE e.task_id = d.object_id AND e.kind = 'file' AND e.ref = d.id::text)) AS evidence
     FROM document d WHERE d.company_id = $1 AND d.object_type = $2 AND d.object_id = $3
     ORDER BY d.created_at DESC, d.id LIMIT $4 OFFSET $5`,
    [actor.companyId, type, objectId, fetchLimit(page), page.offset],
  );
  const docs = toPage(rows, page);
  const versions = await db.query<VersionRow>(
    `SELECT x.* FROM (
       SELECT v.document_id, v.version, v.file_id, f.original_name, f.size_bytes, u.display_name, v.created_at,
              row_number() OVER (PARTITION BY v.document_id ORDER BY v.version DESC) AS rn
       FROM document_version v JOIN file_object f ON f.id = v.file_id LEFT JOIN app_user u ON u.id = v.uploaded_by_user_id
       WHERE v.document_id = ANY($1::uuid[])) x
     WHERE x.rn <= $2 ORDER BY x.document_id, x.version DESC`,
    [docs.items.map((d) => d.id), LATEST_VERSIONS],
  );
  return {
    ...docs,
    items: docs.items.map((d) => ({
      id: d.id,
      title: d.title,
      versionCount: d.n,
      evidence: d.evidence,
      versions: versions.rows.filter((v) => v.document_id === d.id).map(toVersion),
    })),
  };
}

/** Lịch sử phiên bản của một tài liệu thuộc ĐÚNG đối tượng này; tài liệu của đối tượng khác → 404. */
export async function documentVersions(
  db: Queryable,
  actor: ActorContext,
  type: FileObjectType,
  objectId: string,
  documentId: string,
  page: PageRequest,
): Promise<{ title: string; versions: Page<DocumentVersion> }> {
  await objectAccess(db, actor, type, objectId);
  const doc = await db.query<{ title: string }>(
    "SELECT title FROM document WHERE company_id = $1 AND id = $2 AND object_type = $3 AND object_id = $4",
    [actor.companyId, documentId, type, objectId],
  );
  if (!doc.rows[0]) throw new AppError("NOT_FOUND", 404, tr("err.files.khongTimThayTaiLieuCua"));
  const { rows } = await db.query<VersionRow>(
    `SELECT v.document_id, v.version, v.file_id, f.original_name, f.size_bytes, u.display_name, v.created_at
     FROM document_version v JOIN file_object f ON f.id = v.file_id LEFT JOIN app_user u ON u.id = v.uploaded_by_user_id
     WHERE v.document_id = $1 ORDER BY v.version DESC LIMIT $2 OFFSET $3`,
    [documentId, fetchLimit(page), page.offset],
  );
  return { title: doc.rows[0].title, versions: toPage(rows.map(toVersion), page) };
}
