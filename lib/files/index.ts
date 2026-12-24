// Tệp private có phiên bản + bình luận theo đối tượng (SPEC-work F-010, AT02, S-WK-05).
// Quyền đọc tệp/bình luận = quyền đọc đối tượng chứa nó, kiểm LẠI mỗi lần tải (thu hồi có hiệu lực ngay — §12).
import { createHash } from "node:crypto";
import type pg from "pg";
import { appendAudit } from "../audit/index.ts";
import { employeeResource } from "../attendance/scope.ts";
import { can, type ActorContext } from "../authz/index.ts";
import { withTx, type Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { log } from "../nen/log.ts";
import { fetchLimit, MAX_PAGE, toPage, type PageRequest } from "../nen/pagination.ts";
import { evidenceReplaced, loadTask, projectAccess, requireEvidenceWriter } from "../work/tasks.ts";
import { checkedFileName } from "./names.ts";
import { sniff } from "./sniff.ts";
import { getStorage } from "./storage.ts";
import { mb } from "../nen/units.ts";
import { t as tr } from "../i18n/index.ts";

export const MAX_FILE_BYTES = mb(20);
/** Đối tượng có tài liệu đính kèm (và bình luận). */
export const FILE_OBJECT_TYPES = ["task", "project"] as const;
/** Đơn của nhân viên: CHỈ bình luận, không nhận tệp (S-AT-67). */
export const REQUEST_OBJECT_TYPES = ["leave_request", "ot_request", "attendance_adjustment"] as const;
export const OBJECT_TYPES = [...FILE_OBJECT_TYPES, ...REQUEST_OBJECT_TYPES] as const;
export type FileObjectType = (typeof FILE_OBJECT_TYPES)[number];
export type RequestObjectType = (typeof REQUEST_OBJECT_TYPES)[number];
export type ObjectType = (typeof OBJECT_TYPES)[number];

const includes = <T extends string>(all: readonly T[], v: string): v is T =>
  (all as readonly string[]).includes(v);

export interface ObjectAccess {
  canRead: boolean;
  canWrite: boolean;
}

/** Chủ đơn và ngày xét phạm vi người duyệt: làm thêm và sửa công theo ngày công, đơn khác theo hôm nay — cùng ngày với hộp Phê duyệt. */
const REQUEST_SQL: Record<RequestObjectType, string> = {
  leave_request:
    "SELECT employee_id, NULL::date AS on_date FROM leave_request WHERE company_id = $1 AND id = $2",
  ot_request:
    "SELECT employee_id, business_date AS on_date FROM ot_request WHERE company_id = $1 AND id = $2",
  attendance_adjustment:
    "SELECT employee_id, scope_date AS on_date FROM attendance_adjustment WHERE company_id = $1 AND id = $2",
};

/** Đọc và viết bình luận trên đơn: chủ đơn, hoặc người có `attendance.approve` trên chủ đơn. */
async function requestAccess(
  db: Queryable,
  actor: ActorContext,
  type: RequestObjectType,
  id: string,
): Promise<boolean> {
  const { rows } = await db.query<{ employee_id: string; on_date: string | null }>(REQUEST_SQL[type], [
    actor.companyId,
    id,
  ]);
  const r = rows[0];
  if (!r) return false;
  if (r.employee_id === actor.employeeId) return true;
  const scope = await employeeResource(db, actor.companyId, r.employee_id, r.on_date ?? undefined);
  return can(actor, "attendance.approve", scope);
}

/** Quyền trên đối tượng chứa tệp/bình luận. Không tồn tại hoặc không đọc được → 404 (không lộ sự tồn tại). */
export async function objectAccess(
  db: Queryable,
  actor: ActorContext,
  type: ObjectType,
  id: string,
): Promise<ObjectAccess> {
  if (includes(REQUEST_OBJECT_TYPES, type)) {
    if (!(await requestAccess(db, actor, type, id)))
      throw new AppError("NOT_FOUND", 404, tr("err.files.khongTimThayDoiTuong"));
    return { canRead: true, canWrite: false };
  }
  if (type === "project") {
    const a = await projectAccess(db, actor, id).catch(() => null);
    if (!a?.canRead) throw new AppError("NOT_FOUND", 404, tr("err.files.khongTimThayDoiTuong"));
    return { canRead: true, canWrite: a.canManage || a.isMember };
  }
  const { rows } = await db.query<{
    project_id: string;
    responsible_employee_id: string;
    reviewer_employee_id: string | null;
    collab: boolean;
  }>(
    `SELECT t.project_id, t.responsible_employee_id, t.reviewer_employee_id,
            EXISTS (SELECT 1 FROM task_collaborator c WHERE c.task_id = t.id AND c.employee_id = $3) AS collab
     FROM task t WHERE t.company_id = $1 AND t.id = $2`,
    [actor.companyId, id, actor.employeeId],
  );
  const t = rows[0];
  if (!t) throw new AppError("NOT_FOUND", 404, tr("err.files.khongTimThayDoiTuong"));
  const a = await projectAccess(db, actor, t.project_id);
  if (!a.canRead) throw new AppError("NOT_FOUND", 404, tr("err.files.khongTimThayDoiTuong"));
  const me = actor.employeeId;
  const involved = !!me && (me === t.responsible_employee_id || me === t.reviewer_employee_id || t.collab);
  return { canRead: true, canWrite: a.canManage || involved };
}

export interface UploadInput {
  objectType: ObjectType;
  objectId: string;
  documentId?: string | null;
  title?: string | null;
  originalName: string;
  data: Buffer;
  /** Ghi kèm trong CÙNG giao dịch với tài liệu (vd. bằng chứng của việc): lỗi ở đây thì tệp cũng không được lưu. */
  onRecorded?: (tx: Queryable, documentId: string) => Promise<void>;
}

export interface UploadResult {
  documentId: string;
  version: number;
  fileId: string;
  mime: string;
  sha256: string;
}

/** Tải lên: kiểm quyền ghi, dung lượng, loại theo nội dung; tài liệu mới hoặc phiên bản mới của tài liệu có sẵn. */
export async function uploadFile(
  pool: pg.Pool,
  actor: ActorContext,
  u: UploadInput,
  requestId?: string,
): Promise<UploadResult> {
  if (includes(REQUEST_OBJECT_TYPES, u.objectType))
    throw new AppError("VALIDATION", 422, tr("err.files.donChiNhanBinhLuan"));
  if (!includes(FILE_OBJECT_TYPES, u.objectType))
    throw new AppError("VALIDATION", 422, tr("err.files.loaiDoiTuongKhongHopLe"));
  const access = await objectAccess(pool, actor, u.objectType, u.objectId);
  if (!access.canWrite)
    throw new AppError("FORBIDDEN", 403, tr("err.files.banKhongCoQuyenDinhKem"), {
      action: "file.upload",
      object: { type: u.objectType, id: u.objectId },
    });
  if (u.data.length === 0) throw new AppError("VALIDATION", 422, tr("err.files.tepRong"));
  if (u.data.length > MAX_FILE_BYTES)
    throw new AppError("PAYLOAD_TOO_LARGE", 413, tr("err.files.tepVuot20Mb"));
  const kind = sniff(u.data);
  if (!kind) throw new AppError("UNSUPPORTED_TYPE", 415, tr("err.files.chiNhanPdfAnhPngJpeg"));
  const sha256 = createHash("sha256").update(u.data).digest("hex");
  const name = checkedFileName(u.originalName, kind);
  // Ghi kho trước, DB sau: không bao giờ có bản ghi trỏ tệp không tồn tại. Giao dịch lỗi → xoá bù blob vừa ghi (BASE-DATA-009).
  const storageKey = await getStorage().put(u.data);
  try {
    return await recordUpload(pool, actor, u, { storageKey, sha256, name, mime: kind.mime }, requestId);
  } catch (err) {
    await discardOrphanBlob(pool, storageKey);
    throw err;
  }
}

/** Xoá blob chưa có bản ghi nào trỏ tới (`file_object`, ảnh website `cms_media`). Không xác định được (lỗi DB) hoặc xoá lỗi → để lại, ghi log (mồ côi an toàn hơn trỏ hụt). */
export async function discardOrphanBlob(pool: pg.Pool, storageKey: string): Promise<void> {
  try {
    // COMMIT có thể đã áp dụng dù client nhận lỗi (mất kết nối): có bản ghi thì tuyệt đối không xoá.
    const { rowCount } = await pool.query(
      "SELECT 1 FROM file_object WHERE storage_key = $1 UNION ALL SELECT 1 FROM cms_media WHERE storage_key = $1",
      [storageKey],
    );
    if (rowCount === 0) await getStorage().remove(storageKey);
  } catch (err) {
    log.error("không xoá bù được blob mồ côi", { storage_key: storageKey, err });
  }
}

/**
 * Việc đã đóng không nhận tệp mới: trang nghiệm thu hiện bản mới nhất của tài liệu, thêm bản sau khi nghiệm thu là đổi hồ sơ. Tài liệu
 * đang là bằng chứng: chỉ người thêm được bằng chứng mới thay được bản mới nhất. Trả true khi lần tải này thay bằng chứng.
 */
async function requireOpenTask(
  tx: Queryable,
  actor: ActorContext,
  taskId: string,
  documentId: string | null,
): Promise<boolean> {
  const task = await loadTask(tx, actor, taskId);
  if (["done", "cancelled"].includes(task.status))
    throw new AppError("INVALID_STATE", 409, tr("err.work.khongSuaViecDaHoanTat"));
  if (documentId === null) return false;
  const evidence = await tx.query(
    "SELECT 1 FROM task_evidence WHERE task_id = $1 AND kind = 'file' AND ref = $2::uuid::text LIMIT 1",
    [taskId, documentId],
  );
  if ((evidence.rowCount ?? 0) === 0) return false;
  await requireEvidenceWriter(tx, actor, taskId);
  return true;
}

async function recordUpload(
  pool: pg.Pool,
  actor: ActorContext,
  u: UploadInput,
  blob: { storageKey: string; sha256: string; name: string; mime: string },
  requestId?: string,
): Promise<UploadResult> {
  const { storageKey, sha256, name, mime } = blob;
  return withTx(async (tx) => {
    // Khoá dòng việc trước tài liệu và audit, đúng thứ tự của mọi thao tác khác trên việc.
    const replacesEvidence =
      u.objectType === "task" && (await requireOpenTask(tx, actor, u.objectId, u.documentId ?? null));
    const f = await tx.query<{ id: string }>(
      `INSERT INTO file_object (company_id, storage_key, sha256, mime, size_bytes, original_name, uploaded_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [actor.companyId, storageKey, sha256, mime, u.data.length, name, actor.userId],
    );
    const fileId = f.rows[0]!.id;
    let documentId = u.documentId ?? null;
    if (documentId) {
      const d = await tx.query(
        "SELECT 1 FROM document WHERE company_id = $1 AND id = $2 AND object_type = $3 AND object_id = $4 FOR UPDATE",
        [actor.companyId, documentId, u.objectType, u.objectId],
      );
      if ((d.rowCount ?? 0) === 0)
        throw new AppError("NOT_FOUND", 404, tr("err.files.khongTimThayTaiLieuCua"));
    } else {
      const d = await tx.query<{ id: string }>(
        "INSERT INTO document (company_id, object_type, object_id, title) VALUES ($1, $2, $3, $4) RETURNING id",
        [actor.companyId, u.objectType, u.objectId, (u.title?.trim() ? u.title.trim() : name).slice(0, 200)],
      );
      documentId = d.rows[0]!.id;
    }
    const v = await tx.query<{ version: number }>(
      `INSERT INTO document_version (document_id, company_id, version, file_id, uploaded_by_user_id)
       VALUES ($1, $2, (SELECT COALESCE(max(version), 0) + 1 FROM document_version WHERE document_id = $1), $3, $4)
       RETURNING version`,
      [documentId, actor.companyId, fileId, actor.userId],
    );
    // Trước audit: phần ghi kèm khoá dòng nghiệp vụ (vd. việc); mọi thao tác khác trên dòng đó cũng khoá nó rồi mới tới audit.
    await u.onRecorded?.(tx, documentId);
    if (replacesEvidence) await evidenceReplaced(tx, actor, u.objectId, documentId);
    await appendAudit(tx, {
      actorUserId: actor.userId,
      companyId: actor.companyId,
      action: "file.upload",
      objectType: u.objectType,
      objectId: u.objectId,
      after: { documentId, version: v.rows[0]!.version, sha256, mime: mime, size: u.data.length },
      requestId: requestId ?? null,
    });
    return { documentId, version: v.rows[0]!.version, fileId, mime: mime, sha256 };
  }, pool);
}

export interface Download {
  mime: string;
  name: string;
  sha256: string;
  data: Buffer;
}

/** Tải về: tìm đối tượng chứa tệp, kiểm quyền đọc ngay lúc này; không gắn đối tượng → 404. */
export async function downloadFile(db: Queryable, actor: ActorContext, fileId: string): Promise<Download> {
  const { rows } = await db.query<{
    storage_key: string;
    mime: string;
    original_name: string;
    sha256: string;
    object_type: FileObjectType;
    object_id: string;
  }>(
    `SELECT f.storage_key, f.mime, f.original_name, f.sha256, d.object_type, d.object_id
     FROM file_object f JOIN document_version v ON v.file_id = f.id JOIN document d ON d.id = v.document_id
     WHERE f.company_id = $1 AND f.id = $2`,
    [actor.companyId, fileId],
  );
  const f = rows[0];
  if (!f) throw new AppError("NOT_FOUND", 404, tr("err.files.khongTimThayTep"));
  await objectAccess(db, actor, f.object_type, f.object_id); // 404 nếu không còn quyền đọc
  const data = await getStorage().get(f.storage_key);
  if (createHash("sha256").update(data).digest("hex") !== f.sha256)
    throw new AppError("FILE_INTEGRITY", 500, tr("err.files.tepLuuTruKhongKhopDau"));
  return { mime: f.mime, name: f.original_name, sha256: f.sha256, data };
}

export async function addComment(
  tx: Queryable,
  actor: ActorContext,
  type: ObjectType,
  id: string,
  body: string,
): Promise<string> {
  const a = await objectAccess(tx, actor, type, id);
  // Bình luận: ai đọc được đối tượng thì bình luận được (trao đổi theo đối tượng — §4 P0).
  if (!a.canRead) throw new AppError("NOT_FOUND", 404, tr("err.files.khongTimThayDoiTuong"));
  const text = body.trim();
  if (text === "" || text.length > 4000)
    throw new AppError("VALIDATION", 422, tr("err.files.binhLuanTu1Den4"));
  const { rows } = await tx.query<{ id: string }>(
    "INSERT INTO comment (company_id, object_type, object_id, author_user_id, body) VALUES ($1, $2, $3, $4, $5) RETURNING id",
    [actor.companyId, type, id, actor.userId, text],
  );
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId: actor.companyId,
    action: "comment.create",
    objectType: type,
    objectId: id,
  });
  return rows[0]!.id;
}

export async function listComments(
  db: Queryable,
  actor: ActorContext,
  type: ObjectType,
  id: string,
  page: PageRequest = MAX_PAGE,
) {
  await objectAccess(db, actor, type, id);
  const { rows } = await db.query<{
    id: string;
    author_user_id: string;
    display_name: string;
    body: string;
    created_at: Date;
  }>(
    `SELECT c.id, c.author_user_id, u.display_name, c.body, c.created_at FROM comment c JOIN app_user u ON u.id = c.author_user_id
     WHERE c.company_id = $1 AND c.object_type = $2 AND c.object_id = $3 ORDER BY c.created_at, c.id
     LIMIT $4 OFFSET $5`,
    [actor.companyId, type, id, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

/**
 * Số bình luận theo id đơn (đơn chưa có bình luận thì vắng mặt). KHÔNG kiểm quyền từng đơn: chỉ gọi với id lấy từ danh sách đã lọc
 * theo quyền (Đơn của tôi, hộp Phê duyệt).
 */
export async function requestCommentCounts(
  db: Queryable,
  companyId: string,
  ids: readonly string[],
): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const { rows } = await db.query<{ object_id: string; n: number }>(
    `SELECT object_id, count(*)::int AS n FROM comment
      WHERE company_id = $1 AND object_type = ANY($2::text[]) AND object_id = ANY($3::uuid[]) GROUP BY object_id`,
    [companyId, [...REQUEST_OBJECT_TYPES], ids],
  );
  return new Map(rows.map((r) => [r.object_id, r.n]));
}
