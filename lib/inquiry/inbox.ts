// Hộp tiếp nhận nội bộ (day-du-8): đọc yêu cầu liên hệ và hồ sơ ứng viên, quy tắc phân công, trạng thái ứng viên, tải CV.
// Quyền kiểm ở route/trang (inquiry.manage, application.read, application.manage trên công ty); mọi truy vấn lọc theo company_id.
import type pg from "pg";
import { appendAudit } from "../audit/index.ts";
import { revealTextAsync } from "../crypto/columns.ts";
import { withTx, type Queryable } from "../db/index.ts";
import { sniff } from "../files/sniff.ts";
import { getStorage, StorageNotFoundError } from "../files/storage.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { isProcessingBlocked } from "../privacy/consent.ts";
import { inquiryHandlers } from "./index.ts";

export const INQUIRY_STATUSES = [
  "new",
  "assigned",
  "in_progress",
  "qualified",
  "closed",
  "processing_stopped",
] as const;
export type InquiryStatus = (typeof INQUIRY_STATUSES)[number];
export const APPLICATION_STATUSES = [
  "new",
  "screening",
  "interview",
  "offer",
  "rejected",
  "hired",
  "withdrawn",
] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

/** Kết quả cuối (rejected/hired/withdrawn) không mở lại: mốc chốt quyết định thời hạn lưu hồ sơ. */
export const APPLICATION_TRANSITIONS: Record<ApplicationStatus, readonly ApplicationStatus[]> = {
  new: ["screening", "rejected", "withdrawn"],
  screening: ["interview", "rejected", "withdrawn"],
  interview: ["offer", "rejected", "withdrawn"],
  offer: ["hired", "rejected", "withdrawn"],
  rejected: [],
  hired: [],
  withdrawn: [],
};

export interface Actor {
  userId: string;
  companyId: string;
  requestId?: string | null;
}

// ---- Yêu cầu liên hệ ------------------------------------------------------------------------------------------------

export interface InquiryRow {
  id: string;
  code: string;
  name: string;
  email: string | null;
  phone: string | null;
  message: string;
  service_slug: string | null;
  status: InquiryStatus;
  assignee_user_id: string | null;
  due_at: Date;
  suspected_spam: boolean;
  created_at: Date;
}

export async function listInquiryRows(
  db: Queryable,
  companyId: string,
  filter: { status?: InquiryStatus; assigneeUserId?: string },
  page: PageRequest,
): Promise<Page<InquiryRow>> {
  const { rows } = await db.query(
    `SELECT id, code, name, email, phone, phone_enc, message, service_slug, status, assignee_user_id, due_at, suspected_spam, created_at
       FROM inquiry
      WHERE company_id = $1 AND ($4::text IS NULL OR status = $4) AND ($5::uuid IS NULL OR assignee_user_id = $5)
      ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
    [companyId, fetchLimit(page), page.offset, filter.status ?? null, filter.assigneeUserId ?? null],
  );
  return toPage((await revealTextAsync("inquiry", "phone", rows)) as unknown as InquiryRow[], page);
}

export interface InquiryDetail extends InquiryRow {
  source: string | null;
  anonymized_at: Date | null;
  /** Đã rút đồng ý hoặc bị hạn chế xử lý: chỉ xem. */
  blocked: boolean;
}

export async function getInquiry(
  db: Queryable,
  companyId: string,
  id: string,
): Promise<InquiryDetail | null> {
  const { rows } = await db.query(
    `SELECT id, code, name, email, phone, phone_enc, message, service_slug, status, assignee_user_id, due_at, suspected_spam,
            created_at, source, anonymized_at
       FROM inquiry WHERE company_id = $1 AND id = $2`,
    [companyId, id],
  );
  if (rows.length === 0) return null;
  const [row] = (await revealTextAsync("inquiry", "phone", rows)) as unknown as InquiryDetail[];
  return { ...row!, blocked: await isProcessingBlocked(db, "inquiry", id, "inquiry_contact") };
}

export interface HistoryRow {
  id: string;
  from_status: InquiryStatus | null;
  to_status: InquiryStatus;
  note: string | null;
  at: Date;
  actor_name: string | null;
}

/** Lịch sử xử lý, mới nhất trước. `total` là phiên bản gửi kèm khi cập nhật (updateInquiry.expectedVersion). */
export async function inquiryHistory(
  db: Queryable,
  companyId: string,
  id: string,
  page: PageRequest,
): Promise<{ total: number; page: Page<HistoryRow> }> {
  const { rows } = await db.query<HistoryRow & { total: number }>(
    `SELECT h.id::text AS id, h.from_status, h.to_status, h.note, h.at, u.display_name AS actor_name, n.total
       FROM (SELECT count(*)::int AS total FROM inquiry_history WHERE company_id = $1 AND inquiry_id = $2) n
       LEFT JOIN inquiry_history h ON h.company_id = $1 AND h.inquiry_id = $2
       LEFT JOIN app_user u ON u.id = h.actor_user_id
      ORDER BY h.id DESC LIMIT $3 OFFSET $4`,
    [companyId, id, fetchLimit(page), page.offset],
  );
  return {
    total: rows[0]?.total ?? 0,
    page: toPage(
      rows.filter((r) => r.id !== null),
      page,
    ),
  };
}

export interface Person {
  id: string;
  name: string;
}

/** Người đang nhận được yêu cầu liên hệ (còn quyền, chưa vô hiệu), theo tên. */
export async function listInquiryHandlers(db: Queryable, companyId: string): Promise<Person[]> {
  const ids = await inquiryHandlers(db, companyId);
  if (ids.length === 0) return [];
  const { rows } = await db.query<Person>(
    "SELECT id, display_name AS name FROM app_user WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY display_name, id",
    [companyId, ids],
  );
  return rows;
}

/** Tên người dùng theo id trong công ty (người phụ trách cũ có thể không còn quyền). */
export async function userNames(
  db: Queryable,
  companyId: string,
  ids: readonly (string | null)[],
): Promise<Map<string, string>> {
  const want = [...new Set(ids.filter((x) => x !== null))];
  if (want.length === 0) return new Map();
  const { rows } = await db.query<Person>(
    "SELECT id, display_name AS name FROM app_user WHERE company_id = $1 AND id = ANY($2::uuid[])",
    [companyId, want],
  );
  return new Map(rows.map((r) => [r.id, r.name]));
}

// ---- Quy tắc phân công ----------------------------------------------------------------------------------------------

export interface RouteRow {
  id: string;
  service_slug: string | null;
  assignee_user_id: string;
}

/** Quy tắc phân công: mặc định trước, rồi theo mã dịch vụ. */
export async function listInquiryRoutes(
  db: Queryable,
  companyId: string,
  page: PageRequest,
): Promise<Page<RouteRow>> {
  const { rows } = await db.query<RouteRow>(
    `SELECT id, service_slug, assignee_user_id FROM inquiry_route WHERE company_id = $1
      ORDER BY service_slug NULLS FIRST LIMIT $2 OFFSET $3`,
    [companyId, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

/** Tạo hoặc đổi người nhận của một quy tắc. `expected`: người nhận màn hình đang thấy (null = chưa có); khác → 409. */
export async function setInquiryRoute(
  tx: Queryable,
  actor: Actor,
  serviceSlug: string | null,
  assigneeUserId: string,
  expected: string | null,
): Promise<string> {
  if (!(await inquiryHandlers(tx, actor.companyId, [assigneeUserId])).includes(assigneeUserId))
    throw new AppError("INVALID_REFERENCE", 422, t("err.inquiry.nguoiPhuTrachKhongHopLe"));
  const cur = await tx.query<{ id: string; assignee_user_id: string }>(
    `SELECT id, assignee_user_id FROM inquiry_route
      WHERE company_id = $1 AND service_slug IS NOT DISTINCT FROM $2 FOR UPDATE`,
    [actor.companyId, serviceSlug],
  );
  const conflict = () => new AppError("VERSION_CONFLICT", 409, t("err.shared.duLieuDaDoi"));
  const old = cur.rows[0];
  if ((old?.assignee_user_id ?? null) !== expected) throw conflict();
  const saved = old
    ? await tx.query<{ id: string }>(
        "UPDATE inquiry_route SET assignee_user_id = $2 WHERE id = $1 RETURNING id",
        [old.id, assigneeUserId],
      )
    : await tx.query<{ id: string }>(
        `INSERT INTO inquiry_route (company_id, service_slug, assignee_user_id) VALUES ($1, $2, $3)
         ON CONFLICT (company_id, COALESCE(service_slug, '')) DO NOTHING RETURNING id`,
        [actor.companyId, serviceSlug, assigneeUserId],
      );
  if (!saved.rows[0]) throw conflict(); // người khác vừa tạo cùng quy tắc
  const id = saved.rows[0].id;
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId: actor.companyId,
    action: "inquiry_route.set",
    objectType: "inquiry_route",
    objectId: id,
    before: old ? { service: serviceSlug, assignee: old.assignee_user_id } : null,
    after: { service: serviceSlug, assignee: assigneeUserId },
    requestId: actor.requestId ?? null,
  });
  return id;
}

export async function deleteInquiryRoute(tx: Queryable, actor: Actor, id: string): Promise<void> {
  const { rows } = await tx.query<{ service_slug: string | null; assignee_user_id: string }>(
    "DELETE FROM inquiry_route WHERE company_id = $1 AND id = $2 RETURNING service_slug, assignee_user_id",
    [actor.companyId, id],
  );
  if (!rows[0]) throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThay"));
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId: actor.companyId,
    action: "inquiry_route.delete",
    objectType: "inquiry_route",
    objectId: id,
    before: { service: rows[0].service_slug, assignee: rows[0].assignee_user_id },
    requestId: actor.requestId ?? null,
  });
}

// ---- Hồ sơ ứng viên -------------------------------------------------------------------------------------------------

export interface ApplicationRow {
  id: string;
  code: string;
  job_page_id: string | null;
  name: string;
  email: string;
  phone: string | null;
  status: ApplicationStatus;
  suspected_spam: boolean;
  created_at: Date;
}

export async function listApplicationRows(
  db: Queryable,
  companyId: string,
  filter: { status?: ApplicationStatus },
  page: PageRequest,
): Promise<Page<ApplicationRow>> {
  const { rows } = await db.query(
    `SELECT id, code, job_page_id, name, email, phone, phone_enc, status, suspected_spam, created_at
       FROM job_application WHERE company_id = $1 AND ($4::text IS NULL OR status = $4)
      ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
    [companyId, fetchLimit(page), page.offset, filter.status ?? null],
  );
  return toPage(
    (await revealTextAsync("job_application", "phone", rows)) as unknown as ApplicationRow[],
    page,
  );
}

export interface ApplicationDetail extends ApplicationRow {
  cover_letter: string | null;
  decided_at: Date | null;
  anonymized_at: Date | null;
  job_slug: string | null;
  blocked: boolean;
  files: { id: string; created_at: Date }[];
}

export async function getApplication(
  db: Queryable,
  companyId: string,
  id: string,
): Promise<ApplicationDetail | null> {
  const { rows } = await db.query(
    `SELECT a.id, a.code, a.job_page_id, a.name, a.email, a.phone, a.phone_enc, a.status, a.suspected_spam, a.created_at,
            a.cover_letter, a.decided_at, a.anonymized_at, p.slug AS job_slug
       FROM job_application a LEFT JOIN cms_page p ON p.company_id = a.company_id AND p.id = a.job_page_id
      WHERE a.company_id = $1 AND a.id = $2`,
    [companyId, id],
  );
  if (rows.length === 0) return null;
  const [row] = (await revealTextAsync("job_application", "phone", rows)) as unknown as ApplicationDetail[];
  const files = await db.query<{ id: string; created_at: Date }>(
    `SELECT id, created_at FROM subject_file
      WHERE company_id = $1 AND subject_type = 'job_application' AND subject_id = $2 ORDER BY created_at, id`,
    [companyId, id],
  );
  const blocked = await isProcessingBlocked(db, "job_application", id, "job_application");
  return { ...row!, blocked, files: files.rows };
}

/** Chuyển trạng thái tuyển dụng; `from` là trạng thái màn hình đang thấy (lệch → 409, có người vừa đổi). */
export async function updateApplicationStatus(
  tx: Queryable,
  actor: Actor,
  id: string,
  from: ApplicationStatus,
  to: ApplicationStatus,
): Promise<void> {
  const { rows } = await tx.query<{ status: ApplicationStatus; anonymized: boolean }>(
    `SELECT status, anonymized_at IS NOT NULL AS anonymized
       FROM job_application WHERE company_id = $1 AND id = $2 FOR UPDATE`,
    [actor.companyId, id],
  );
  const cur = rows[0];
  if (!cur) throw new AppError("NOT_FOUND", 404, t("err.inquiry.khongTimThayHoSo"));
  if (cur.status !== from) throw new AppError("VERSION_CONFLICT", 409, t("err.shared.duLieuDaDoi"));
  if (cur.anonymized) throw new AppError("INVALID_STATE", 409, t("err.inquiry.daAnDanh"));
  if (await isProcessingBlocked(tx, "job_application", id, "job_application"))
    throw new AppError("PROCESSING_RESTRICTED", 409, t("err.inquiry.chuTheDaRutDongY"));
  if (!APPLICATION_TRANSITIONS[from].includes(to))
    throw new AppError("INVALID_STATE", 409, t("err.inquiry.trangThaiUngVienKhongHopLe"));
  await tx.query("UPDATE job_application SET status = $2 WHERE id = $1", [id, to]);
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId: actor.companyId,
    action: "application.status",
    objectType: "job_application",
    objectId: id,
    before: { status: from },
    after: { status: to },
    requestId: actor.requestId ?? null,
  });
}

export interface ApplicationFile {
  name: string;
  mime: string;
  data: Buffer;
}

/** Đọc một tệp của hồ sơ (kho tệp đọc NGOÀI giao dịch) rồi ghi audit lần tải. Tên tải về là mã hồ sơ, không có tên ứng viên. */
export async function readApplicationFile(
  pool: pg.Pool,
  actor: Actor,
  applicationId: string,
  fileId: string,
): Promise<ApplicationFile> {
  const { rows } = await pool.query<{ storage_key: string; code: string }>(
    `SELECT f.storage_key, a.code FROM subject_file f JOIN job_application a ON a.company_id = f.company_id AND a.id = f.subject_id
      WHERE f.company_id = $1 AND f.subject_type = 'job_application' AND f.subject_id = $2 AND f.id = $3`,
    [actor.companyId, applicationId, fileId],
  );
  const notFound = () => new AppError("NOT_FOUND", 404, t("err.files.khongTimThayTep"));
  if (!rows[0]) throw notFound();
  let data: Buffer;
  try {
    data = await getStorage().get(rows[0].storage_key);
  } catch (err) {
    if (err instanceof StorageNotFoundError) throw notFound();
    throw err;
  }
  await withTx(
    (tx) =>
      appendAudit(tx, {
        actorUserId: actor.userId,
        companyId: actor.companyId,
        action: "application.file_download",
        objectType: "job_application",
        objectId: applicationId,
        after: { fileId },
        requestId: actor.requestId ?? null,
      }),
    pool,
  );
  const kind = sniff(data);
  return {
    name: `${rows[0].code}.${kind?.ext ?? "bin"}`,
    mime: kind?.mime ?? "application/octet-stream",
    data,
  };
}
