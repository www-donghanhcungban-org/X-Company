// Ảnh của website (F-003). Tệp ở kho private, không có địa chỉ tĩnh: trang công khai chỉ lấy được ảnh mà một trang ĐANG hiện dùng (ảnh đại
// diện hoặc /api/public/media/<id> trong nội dung), nên gỡ trang là gỡ luôn ảnh. Không sửa, không xoá ảnh: bản đã duyệt trỏ tới đúng ảnh đó.
// Quyền (`cms.edit` khi tải lên, `cms.edit`/`cms.approve` khi xem) kiểm ở route.
import { createHash } from "node:crypto";
import type pg from "pg";
import { appendAudit } from "../audit/index.ts";
import { withTx, type Queryable } from "../db/index.ts";
import { discardOrphanBlob } from "../files/index.ts";
import { sniff } from "../files/sniff.ts";
import { getStorage } from "../files/storage.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { mb } from "../nen/units.ts";
import { stripMetadata } from "./image-metadata.pure.ts";
import { mediaInUse, type CmsActor } from "./index.ts";

export const MAX_MEDIA_BYTES = mb(5);
export const ALT_MAX = 300;

export interface MediaRow {
  id: string;
  alt: string;
  created_at: Date;
}
/** Ảnh chưa đọc nội dung: đủ để trả lời yêu cầu có điều kiện (ETag) mà không đụng kho tệp. */
export interface MediaRef {
  storage_key: string;
  mime: string;
  sha256: string;
}

export async function uploadMedia(
  pool: pg.Pool,
  a: CmsActor,
  input: { alt: string; data: Buffer },
): Promise<string> {
  const alt = input.alt.trim();
  if (alt === "") throw new AppError("VALIDATION", 422, t("err.cms.canMoTaAnh"));
  if (alt.length > ALT_MAX) throw new AppError("VALIDATION", 422, t("err.shared.quaDai", { max: ALT_MAX }));
  if (input.data.length > MAX_MEDIA_BYTES)
    throw new AppError("PAYLOAD_TOO_LARGE", 413, t("err.cms.anhVuot5Mb"));
  const mime = sniff(input.data)?.mime;
  if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/webp")
    throw new AppError("UNSUPPORTED_TYPE", 422, t("err.cms.chiNhanAnh"));
  const data = stripMetadata(input.data, mime);
  if (data === null) throw new AppError("VALIDATION", 422, t("err.cms.anhHong"));
  const sha256 = createHash("sha256").update(data).digest("hex");
  // Ghi kho trước, DB sau; giao dịch lỗi thì xoá bù (như lib/files).
  const storageKey = await getStorage().put(data);
  try {
    return await withTx(async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO cms_media (company_id, storage_key, sha256, mime, size_bytes, alt, uploaded_by_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [a.companyId, storageKey, sha256, mime, data.length, alt, a.userId],
      );
      const id = rows[0]!.id;
      await appendAudit(tx, {
        actorUserId: a.userId,
        companyId: a.companyId,
        action: "cms.media_upload",
        objectType: "cms_media",
        objectId: id,
        after: { sha256, mime, size: data.length, alt },
        requestId: a.requestId ?? null,
      });
      return id;
    }, pool);
  } catch (err) {
    await discardOrphanBlob(pool, storageKey);
    throw err;
  }
}

/** Ảnh đã tải lên, mới trước. */
export async function listMedia(
  db: Queryable,
  companyId: string,
  page: PageRequest,
): Promise<Page<MediaRow>> {
  const { rows } = await db.query<MediaRow>(
    "SELECT id, alt, created_at FROM cms_media WHERE company_id = $1 ORDER BY created_at DESC, id LIMIT $2 OFFSET $3",
    [companyId, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

export async function getMedia(db: Queryable, companyId: string, id: string): Promise<MediaRef | null> {
  const { rows } = await db.query<MediaRef>(
    "SELECT storage_key, mime, sha256 FROM cms_media WHERE company_id = $1 AND id = $2",
    [companyId, id],
  );
  return rows[0] ?? null;
}

/**
 * Ảnh cho khách: chỉ khi một trang đang hiện dùng nó lúc này. Tra ảnh trước: `mediaInUse` đọc nội dung mọi trang đang hiện, id bịa ra
 * không được kéo theo lượt đọc đó.
 */
export async function getPublicMedia(
  db: Queryable,
  companyId: string,
  id: string,
  now: Date = new Date(),
): Promise<MediaRef | null> {
  const media = await getMedia(db, companyId, id);
  return media !== null && (await mediaInUse(db, companyId, id, now)) ? media : null;
}

/** Phản hồi ảnh; trình duyệt đã có đúng bản (ETag) → 304, không đọc kho. */
export async function mediaResponse(req: Request, m: MediaRef, cacheControl: string): Promise<Response> {
  const headers = {
    "content-type": m.mime,
    "cache-control": cacheControl,
    "x-content-type-options": "nosniff",
    etag: `"${m.sha256}"`,
  };
  if (req.headers.get("if-none-match")?.includes(headers.etag) === true)
    return new Response(null, { status: 304, headers });
  const data = await getStorage().get(m.storage_key);
  if (createHash("sha256").update(data).digest("hex") !== m.sha256)
    throw new AppError("FILE_INTEGRITY", 500, t("err.files.tepLuuTruKhongKhopDau"));
  return new Response(new Uint8Array(data), {
    status: 200,
    headers: { ...headers, "content-length": String(data.length) },
  });
}
