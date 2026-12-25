// Quyền chủ thể dữ liệu (DSAR, T-040/T-044): tiếp nhận yêu cầu (access | rectify | export | delete | withdraw_consent |
// restrict | object), hạn xử lý THEO LOẠI (deadlines.ts, D-029) + hạn phản hồi "đã nhận" + gia hạn một lần, xử lý từng loại,
// truy vấn quá hạn. Mọi ghi nằm trong giao dịch của người gọi kèm `appendAudit` (không PII:
// chỉ mã nghiệp vụ/đếm/danh mục). Quyền `privacy.manage` kiểm ở route (lib/privacy/routes.ts); hàm ở đây tin người gọi.
import { z } from "zod";
import { appendAudit } from "../audit/index.ts";
import { lockSysadminChanges } from "../authz/grants.ts";
import { revealTextAsync } from "../crypto/columns.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, MAX_PAGE, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { BUSINESS_TZ } from "../nen/time.ts";
import { enqueue } from "../outbox/index.ts";
import { BLOB_DELETE_TOPIC } from "../worker/index.ts";
import { anonymizeById } from "../worker/retention.ts";
import {
  activePurposes,
  CONSENT_PURPOSES,
  listConsents,
  PURPOSE_TALENT_POOL,
  withdrawConsent,
  type ConsentPurpose,
  type SubjectType,
} from "./consent.ts";
import { correctedFields } from "./rectify.ts";
import { RETAINED_BY_SUBJECT } from "./retained.ts";
import {
  computeDeadlines,
  dsarAnyOverdueSql,
  dsarExecOverdueSql,
  dsarRespondOverdueSql,
  dsarConfig,
  extendedDueAt,
  isPastDue,
  KINDS,
  type DsarConfig,
  type RequestKind,
} from "./deadlines.ts";
import { t } from "../i18n/index.ts";
import { exportEmployeeRecords } from "./employee-records.ts";
import { eraseEmployee, lockErasedEmployee } from "./erase-employee.ts";

export { type SubjectType } from "./consent.ts";
export { KINDS, type RequestKind } from "./deadlines.ts";

export type RequestStatus = "received" | "in_progress" | "done" | "rejected";
const SUBJECT_TYPES = ["inquiry", "job_application", "employee"] as const;

export interface PrivacyActor {
  userId: string;
  companyId: string;
  requestId?: string | null;
}

const ALL_PURPOSES = Object.values(CONSENT_PURPOSES).flat() as [ConsentPurpose, ...ConsentPurpose[]];

export const CreateRequestInput = z.object({
  subject_type: z.enum(SUBJECT_TYPES),
  // Mã nghiệp vụ (YC-…/UV-…/mã nhân viên) hoặc uuid — KHÔNG nhận email/SĐT (không đưa PII vào bảng yêu cầu).
  subject_ref: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,64}$/, t("err.privacy.subjectRefHint")),
  kind: z.enum(KINDS),
  note: z.string().trim().max(1000).nullish(),
  /** Chỉ với `withdraw_consent`: các mục đích cần rút; bỏ trống = rút mọi đồng ý đang hiệu lực. */
  purposes: z.array(z.enum(ALL_PURPOSES)).min(1).nullish(),
});
export type CreateRequestInputT = z.infer<typeof CreateRequestInput>;

export interface RequestRow {
  id: string;
  company_id: string;
  subject_type: SubjectType;
  subject_ref: string;
  subject_id: string;
  kind: RequestKind;
  status: RequestStatus;
  received_at: Date;
  due_at: Date;
  /** Hạn phản hồi "đã nhận"; null = yêu cầu cũ (trước T-044), không áp hạn phản hồi. */
  respond_due_at: Date | null;
  responded_at: Date | null;
  extended_at: Date | null;
  extension_days: number | null;
  extension_reason: string | null;
  closed_at: Date | null;
  handler: string | null;
  note: string | null;
  /** Mục đích cần rút (withdraw_consent); null = mọi đồng ý đang hiệu lực. */
  purposes: string[] | null;
  reject_reason: string | null;
  result: unknown;
}

const COLS =
  "id, company_id, subject_type, subject_ref, subject_id, kind, status, received_at, due_at, respond_due_at, responded_at, extended_at, extension_days, extension_reason, closed_at, handler, note, purposes, reject_reason, result";

const TABLE_OF = { inquiry: "inquiry", job_application: "job_application", employee: "employee" } as const;

async function resolveSubject(
  db: Queryable,
  companyId: string,
  type: SubjectType,
  ref: string,
): Promise<string> {
  // sql-interp-allow: `TABLE_OF[type]` là bảng hằng theo SubjectType (zod enum); giá trị qua $1, $2.
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM ${TABLE_OF[type]} WHERE company_id = $1 AND (code = $2 OR id::text = $2)`,
    [companyId, ref],
  );
  if (!rows[0]) throw new AppError("NOT_FOUND", 404, t("err.privacy.khongTimThayChuTheTheo"));
  return rows[0].id;
}

async function lockRequest(tx: Queryable, companyId: string, id: string): Promise<RequestRow> {
  // sql-interp-allow: `COLS` là hằng danh sách cột nội bộ của tệp này; mọi giá trị qua $n.
  const { rows } = await tx.query<RequestRow>(
    `SELECT ${COLS} FROM data_subject_request WHERE company_id = $1 AND id = $2 FOR UPDATE`,
    [companyId, id],
  );
  if (!rows[0]) throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThayYeuCau"));
  return rows[0];
}

/** Mục đích cần rút phải đi với `withdraw_consent` và thuộc loại chủ thể; trả danh sách không trùng, hoặc null khi bỏ trống. */
function requestedPurposes(input: CreateRequestInputT): string[] | null {
  if (!input.purposes) return null;
  const allowed: readonly string[] = CONSENT_PURPOSES[input.subject_type];
  if (input.kind !== "withdraw_consent" || !input.purposes.every((p) => allowed.includes(p)))
    throw new AppError("VALIDATION", 422, t("err.privacy.mucDichRutKhongHopLe"));
  return [...new Set(input.purposes)];
}

/** Người phụ trách ghi nhận yêu cầu nhận qua kênh liên hệ; hạn thực hiện theo loại, hạn phản hồi theo ngày làm việc. */
export async function createRequest(
  tx: Queryable,
  actor: PrivacyActor,
  input: CreateRequestInputT,
  now: Date = new Date(),
  cfg: DsarConfig = dsarConfig(),
): Promise<RequestRow> {
  const subjectId = await resolveSubject(tx, actor.companyId, input.subject_type, input.subject_ref);
  return insertRequest(tx, actor, input, subjectId, now, cfg);
}

/**
 * Ghi yêu cầu cho chủ thể ĐÃ BIẾT id (đường tự phục vụ: id lấy từ phiên). Không qua `resolveSubject` vì hàm đó khớp cả `code`: mã
 * nhân viên của người khác trùng uuid của mình sẽ trỏ yêu cầu xoá sang người đó (AUD-DATA-013b).
 */
export async function insertRequest(
  tx: Queryable,
  actor: PrivacyActor,
  input: CreateRequestInputT,
  subjectId: string,
  now: Date = new Date(),
  cfg: DsarConfig = dsarConfig(),
): Promise<RequestRow> {
  const purposes = requestedPurposes(input);
  const { dueAt, respondDueAt } = computeDeadlines(input.kind, now, cfg);
  let row: RequestRow;
  try {
    // sql-interp-allow: `COLS` là hằng danh sách cột nội bộ của tệp này; mọi giá trị qua $n.
    const r = await tx.query<RequestRow>(
      `INSERT INTO data_subject_request (company_id, subject_type, subject_ref, subject_id, kind, received_at, due_at, note,
         respond_due_at, purposes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${COLS}`,
      [
        actor.companyId,
        input.subject_type,
        input.subject_ref,
        subjectId,
        input.kind,
        now,
        dueAt,
        input.note ?? null,
        respondDueAt,
        purposes,
      ],
    );
    row = r.rows[0]!;
  } catch (err) {
    if ((err as { code?: string }).code === "23505")
      throw new AppError("DUPLICATE_REQUEST", 409, t("err.privacy.daCoYeuCauCungLoai"));
    throw err;
  }
  await audit(tx, actor, "privacy.request.create", row, null, {
    kind: row.kind,
    due_at: row.due_at,
    respond_due_at: row.respond_due_at,
    ...(purposes ? { purposes } : {}),
  });
  return row;
}

async function audit(
  tx: Queryable,
  actor: PrivacyActor,
  action: string,
  req: Pick<RequestRow, "id" | "kind" | "subject_type">,
  before: unknown,
  after: unknown,
  reason?: string | null,
): Promise<void> {
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId: actor.companyId,
    action,
    objectType: "data_subject_request",
    objectId: req.id,
    before,
    after: { subject_type: req.subject_type, ...(after as object) },
    reason: reason ?? null,
    requestId: actor.requestId ?? null,
  });
}

/** `overdue`: chưa đóng và quá hạn thực hiện; `respond_overdue`: chưa phản hồi và quá hạn phản hồi. */
export interface Overdue {
  overdue: boolean;
  respond_overdue: boolean;
}

export interface ListOptions {
  status?: RequestStatus;
  overdueOnly?: boolean;
  now?: Date;
  /** Mặc định trang lớn nhất (200) cho nơi gọi nội bộ; route truyền trang người dùng xin (XC-PERF-006). */
  page?: PageRequest;
}

export async function listRequestsPage(
  db: Queryable,
  companyId: string,
  opts: ListOptions = {},
): Promise<Page<RequestRow & Overdue>> {
  const now = opts.now ?? new Date();
  const page = opts.page ?? MAX_PAGE;
  // sql-interp-allow: `COLS` và điều kiện quá hạn (deadlines.ts) là hằng nội bộ; mọi giá trị qua $n.
  const { rows } = await db.query<RequestRow & Overdue>(
    `SELECT ${COLS}, ${dsarExecOverdueSql("$2")} AS overdue, ${dsarRespondOverdueSql("$2")} AS respond_overdue
       FROM data_subject_request
      WHERE company_id = $1
        AND ($3::text IS NULL OR status = $3)
        AND (NOT $4::boolean OR ${dsarAnyOverdueSql("$2")})
      ORDER BY (status IN ('done', 'rejected')), due_at, id LIMIT $5 OFFSET $6`,
    [companyId, now, opts.status ?? null, opts.overdueOnly ?? false, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

export async function listRequests(
  db: Queryable,
  companyId: string,
  opts: ListOptions = {},
): Promise<(RequestRow & Overdue)[]> {
  return (await listRequestsPage(db, companyId, opts)).items;
}

/** Yêu cầu quá hạn thực hiện hoặc quá hạn phản hồi (cho dashboard/cảnh báo — CMP-INTL-007: số quá hạn phải = 0). */
export const listOverdue = (db: Queryable, companyId: string, now: Date = new Date()) =>
  listRequests(db, companyId, { overdueOnly: true, now });

/** Số yêu cầu đang quá hạn (thực hiện hoặc phản hồi). */
export async function countOverdue(
  db: Queryable,
  companyId: string,
  now: Date = new Date(),
): Promise<number> {
  // sql-interp-allow: điều kiện quá hạn (deadlines.ts) là hằng nội bộ; mọi giá trị qua $n.
  const { rows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM data_subject_request WHERE company_id = $1 AND ${dsarAnyOverdueSql("$2")}`,
    [companyId, now],
  );
  return rows[0]?.n ?? 0;
}

export async function startRequest(tx: Queryable, actor: PrivacyActor, id: string): Promise<RequestRow> {
  const cur = await lockRequest(tx, actor.companyId, id);
  if (cur.status !== "received")
    throw new AppError("INVALID_STATE", 409, t("err.privacy.cannotStartInState", { status: cur.status }));
  // sql-interp-allow: `COLS` là hằng danh sách cột nội bộ của tệp này; mọi giá trị qua $n.
  const { rows } = await tx.query<RequestRow>(
    `UPDATE data_subject_request SET status = 'in_progress', handler = $3 WHERE company_id = $1 AND id = $2
      RETURNING ${COLS}`,
    [actor.companyId, id, actor.userId],
  );
  await audit(tx, actor, "privacy.request.start", cur, { status: cur.status }, { status: "in_progress" });
  return rows[0]!;
}

/** Ghi nhận ĐÃ PHẢN HỒI chủ thể (xác nhận đã nhận yêu cầu). Idempotent: đã phản hồi thì trả nguyên hàng, không ghi lại. */
export async function respondRequest(
  tx: Queryable,
  actor: PrivacyActor,
  id: string,
  now: Date = new Date(),
): Promise<RequestRow> {
  const cur = await lockRequest(tx, actor.companyId, id);
  if (cur.responded_at) return cur;
  // sql-interp-allow: `COLS` là hằng danh sách cột nội bộ của tệp này; mọi giá trị qua $n.
  const { rows } = await tx.query<RequestRow>(
    `UPDATE data_subject_request SET responded_at = $3 WHERE company_id = $1 AND id = $2 RETURNING ${COLS}`,
    [actor.companyId, id, now],
  );
  await audit(tx, actor, "privacy.request.respond", cur, null, {
    responded_at: now,
    respond_late: cur.respond_due_at !== null && isPastDue(cur.respond_due_at, now),
  });
  return rows[0]!;
}

/**
 * Gia hạn: tối đa MỘT lần, kèm lý do, khi yêu cầu còn mở và CHƯA quá hạn (hạn đã qua thì không gia hạn hồi tố).
 * Hạn mới = hạn hiện tại + `extendDays` (GIẢ ĐỊNH 15 ngày — xem lib/nen/env.ts).
 */
export async function extendRequest(
  tx: Queryable,
  actor: PrivacyActor,
  id: string,
  reason: string,
  now: Date = new Date(),
  cfg: DsarConfig = dsarConfig(),
): Promise<RequestRow> {
  const why = reason.trim();
  if (why.length < 1 || why.length > 1000)
    throw new AppError("VALIDATION", 422, t("err.privacy.canLyDoGiaHan"));
  const cur = await lockRequest(tx, actor.companyId, id);
  if (cur.status !== "received" && cur.status !== "in_progress")
    throw new AppError("INVALID_STATE", 409, t("err.privacy.requestClosed", { status: cur.status }));
  if (cur.extended_at) throw new AppError("EXTENSION_ALREADY_USED", 409, t("err.privacy.daGiaHanMotLan"));
  if (isPastDue(cur.due_at, now))
    throw new AppError("EXTENSION_TOO_LATE", 409, t("err.privacy.quaHanKhongGiaHan"));
  const dueAt = extendedDueAt(cur.due_at, cfg);
  // sql-interp-allow: `COLS` là hằng danh sách cột nội bộ của tệp này; mọi giá trị qua $n.
  const { rows } = await tx.query<RequestRow>(
    `UPDATE data_subject_request SET due_at = $3, extended_at = $4, extension_days = $5, extension_reason = $6
      WHERE company_id = $1 AND id = $2 RETURNING ${COLS}`,
    [actor.companyId, id, dueAt, now, cfg.extendDays, why],
  );
  await audit(
    tx,
    actor,
    "privacy.request.extend",
    cur,
    { due_at: cur.due_at },
    { due_at: dueAt, extension_days: cfg.extendDays },
    why,
  );
  return rows[0]!;
}

export async function rejectRequest(
  tx: Queryable,
  actor: PrivacyActor,
  id: string,
  reason: string,
  now: Date = new Date(),
): Promise<RequestRow> {
  const why = reason.trim();
  if (why.length < 1 || why.length > 1000)
    throw new AppError("VALIDATION", 422, t("err.privacy.canNeuCanCuTuChoi"));
  const cur = await lockRequest(tx, actor.companyId, id);
  if (cur.status === "done" || cur.status === "rejected")
    throw new AppError("INVALID_STATE", 409, t("err.privacy.requestClosed", { status: cur.status }));
  // sql-interp-allow: `COLS` là hằng danh sách cột nội bộ của tệp này; mọi giá trị qua $n.
  const { rows } = await tx.query<RequestRow>(
    `UPDATE data_subject_request SET status = 'rejected', closed_at = $3, handler = $4, reject_reason = $5,
            responded_at = COALESCE(responded_at, $3)
      WHERE company_id = $1 AND id = $2 RETURNING ${COLS}`,
    [actor.companyId, id, now, actor.userId, why],
  );
  await audit(tx, actor, "privacy.request.reject", cur, { status: cur.status }, { status: "rejected" }, why);
  return rows[0]!;
}

/**
 * Yêu cầu xoá ghi audit giữa chừng rồi mới ghi `handler`, nên khoá mọi dòng cần tới trước đó: khoá ngoại của `handler` xin KEY SHARE
 * trên tài khoản người xử lý, trong khi đặt lại mật khẩu khoá chính dòng ấy rồi mới xin khoá audit. Xoá nhân viên còn cần khoá
 * sysadmin của công ty, và khoá đó phải đứng TRƯỚC mọi dòng app_user (`lockSysadminChanges`).
 */
async function lockForDelete(tx: Queryable, actor: PrivacyActor, r: RequestRow): Promise<void> {
  if (r.subject_type === "employee") {
    await lockSysadminChanges(tx, actor.companyId);
    await lockErasedEmployee(tx, actor.companyId, r.subject_id);
  }
  await tx.query("SELECT 1 FROM app_user WHERE company_id = $1 AND id = $2 FOR KEY SHARE", [
    actor.companyId,
    actor.userId,
  ]);
}

/** Thực hiện yêu cầu theo `kind` rồi đóng `done` (cùng giao dịch). */
export async function completeRequest(
  tx: Queryable,
  actor: PrivacyActor,
  id: string,
  now: Date = new Date(),
  /** Chỉ `deleteOwnAccount` (đã qua xác thực lại của chính chủ) đặt `selfService`; đường HR thì không (review #100). */
  opts: { selfService?: boolean } = {},
): Promise<RequestRow> {
  const cur = await lockRequest(tx, actor.companyId, id);
  if (cur.status !== "received" && cur.status !== "in_progress")
    throw new AppError("INVALID_STATE", 409, t("err.privacy.requestClosed", { status: cur.status }));
  let result: Record<string, unknown>;
  switch (cur.kind) {
    case "access":
    case "export":
      result = { delivered_via: "export" };
      break;
    case "rectify":
      // Đã sửa trước đó bằng `rectifySubject` hoặc hồ sơ nhân viên (audit riêng); ở đây đóng yêu cầu kèm tên trường đã sửa. Không có
      // trường nào = xử lý ngoài hệ thống (vd tệp CV gửi lại).
      result = await rectifyResult(tx, actor.companyId, cur);
      break;
    case "withdraw_consent":
      result = await executeWithdraw(tx, actor, cur, now);
      break;
    case "restrict":
    case "object":
      result = await executeRestrict(tx, actor, cur);
      break;
    case "delete":
      await lockForDelete(tx, actor, cur);
      result = await executeDelete(tx, actor, cur, now, opts);
      break;
  }
  // sql-interp-allow: `COLS` là hằng danh sách cột nội bộ của tệp này; mọi giá trị qua $n.
  const { rows } = await tx.query<RequestRow>(
    `UPDATE data_subject_request SET status = 'done', closed_at = $3, handler = $4, result = $5,
            responded_at = COALESCE(responded_at, $3)
      WHERE company_id = $1 AND id = $2 RETURNING ${COLS}`,
    [actor.companyId, id, now, actor.userId, JSON.stringify(result)],
  );
  await audit(tx, actor, "privacy.request.complete", cur, { status: cur.status }, { status: "done", result });
  return rows[0]!;
}

async function rectifyResult(tx: Queryable, companyId: string, r: RequestRow) {
  const fields = await correctedFields(tx, companyId, r);
  return fields.length > 0 ? { corrected_fields: fields } : { handled_by: "manual" };
}

/** Dừng xử lý: trạng thái nghiệp vụ của chủ thể (inquiry → processing_stopped, ứng viên → withdrawn). */
async function stopSubject(tx: Queryable, actor: PrivacyActor, r: RequestRow, note: string): Promise<void> {
  if (r.subject_type === "inquiry") {
    const cur = await tx.query<{ status: string }>(
      "SELECT status FROM inquiry WHERE company_id = $1 AND id = $2 FOR UPDATE",
      [actor.companyId, r.subject_id],
    );
    const from = cur.rows[0]?.status;
    if (from && from !== "processing_stopped") {
      await tx.query("UPDATE inquiry SET status = 'processing_stopped' WHERE company_id = $1 AND id = $2", [
        actor.companyId,
        r.subject_id,
      ]);
      await tx.query(
        "INSERT INTO inquiry_history (company_id, inquiry_id, from_status, to_status, actor_user_id, note) VALUES ($1,$2,$3,'processing_stopped',$4,$5)",
        [actor.companyId, r.subject_id, from, actor.userId, note],
      );
    }
  } else if (r.subject_type === "job_application") {
    await tx.query(
      "UPDATE job_application SET status = 'withdrawn' WHERE company_id = $1 AND id = $2 AND status <> 'withdrawn'",
      [actor.companyId, r.subject_id],
    );
  }
}

/** Mục đích (trong phạm vi yêu cầu) mà sự kiện mới nhất của nhân viên là 'withdraw'. */
async function alreadyWithdrawn(tx: Queryable, employeeId: string, only: readonly string[] | null) {
  const latest = new Map<string, string>();
  for (const c of await listConsents(tx, "employee", employeeId)) latest.set(c.purpose_id, c.event);
  return [...latest]
    .filter(([p, event]) => event === "withdraw" && (only === null || only.includes(p)))
    .map(([p]) => p);
}

async function executeWithdraw(
  tx: Queryable,
  actor: PrivacyActor,
  r: RequestRow,
  now: Date,
): Promise<Record<string, unknown>> {
  const purposes = await withdrawConsent(
    tx,
    actor.companyId,
    r.subject_type,
    r.subject_id,
    now,
    "dsar",
    r.purposes ?? undefined,
  );
  // Nhân viên tự rút được ở trang Cá nhân: yêu cầu rút đến sau đó vẫn hoàn tất, ghi là đã rút trước.
  const already =
    purposes.length === 0 && r.subject_type === "employee"
      ? await alreadyWithdrawn(tx, r.subject_id, r.purposes)
      : [];
  if (purposes.length === 0 && already.length === 0)
    throw new AppError("NO_ACTIVE_CONSENT", 422, t("err.privacy.khongCoDongYDangHieu"));
  // Kho nhân tài là đồng ý phụ (D-030): rút riêng nó chỉ bỏ quyền giữ hồ sơ lâu hơn, việc xét tuyển đang chạy không dừng.
  const stop = r.purposes === null || [...purposes, ...already].some((p) => p !== PURPOSE_TALENT_POOL);
  if (stop) await stopSubject(tx, actor, r, t("msg.privacy.stopWithdrawConsent"));
  return {
    withdrawn_purposes: purposes,
    ...(already.length > 0 && { already_withdrawn: already }),
    processing_stopped: stop,
  };
}

async function executeRestrict(
  tx: Queryable,
  actor: PrivacyActor,
  r: RequestRow,
): Promise<Record<string, unknown>> {
  const ins = await tx.query(
    `INSERT INTO processing_restriction (company_id, subject_type, subject_id, kind, reason, request_id)
     VALUES ($1, $2, $3, 'restrict', $4, $5)
     ON CONFLICT (subject_type, subject_id, kind) WHERE released_at IS NULL DO NOTHING`,
    [
      actor.companyId,
      r.subject_type,
      r.subject_id,
      r.note ??
        (r.kind === "object" ? t("msg.privacy.stopObjectRequest") : t("msg.privacy.stopRestrictRequest")),
      r.id,
    ],
  );
  return { restricted: true, newly_restricted: (ins.rowCount ?? 0) > 0 };
}

const OUTBOX_KEY = { inquiry: "inquiryId", job_application: "applicationId" } as const;

/** Ghi tệp thuộc chủ thể công khai (vd CV) để yêu cầu xoá dọn được cả blob — gọi cùng giao dịch với bản ghi chủ thể. */
export async function registerSubjectFile(
  tx: Queryable,
  companyId: string,
  subjectType: "inquiry" | "job_application",
  subjectId: string,
  storageKey: string,
): Promise<void> {
  await tx.query(
    "INSERT INTO subject_file (company_id, subject_type, subject_id, storage_key) VALUES ($1, $2, $3, $4)",
    [companyId, subjectType, subjectId, storageKey],
  );
}

async function executeDelete(
  tx: Queryable,
  actor: PrivacyActor,
  r: RequestRow,
  now: Date,
  opts: { selfService?: boolean } = {},
): Promise<Record<string, unknown>> {
  const retained = RETAINED_BY_SUBJECT[r.subject_type].map((c) => ({
    category: c.category,
    reason: c.reason,
  }));
  if (r.subject_type === "employee") {
    // CMP-RIGHTS-007 (D-075): xoá tài khoản đăng nhập + PII không bắt buộc; hồ sơ lao động/bảng công giữ kèm căn cứ.
    const result = await eraseEmployee(tx, actor, r, now, retained, opts);
    const { account, employee_contact, geo_points, consent_withdrawn } = result.deleted;
    await audit(tx, actor, "privacy.erase", r, null, {
      account_erased: account?.account ?? 0,
      sessions_revoked: account?.sessions ?? 0,
      employee_contact,
      geo_points,
      consent_withdrawn: consent_withdrawn.length,
      retained: retained.map((c) => c.category),
    });
    return { ...result };
  }

  const subjectType = r.subject_type;
  // 1) Dừng xử lý (ghi dòng rút nếu còn đồng ý) trước khi xoá — worker bỏ qua sự kiện còn sót.
  const withdrawn = await withdrawConsent(tx, actor.companyId, subjectType, r.subject_id, now);
  if (subjectType === "inquiry")
    await tx.query(
      "UPDATE inquiry_history SET note = NULL WHERE company_id = $1 AND inquiry_id = $2 AND actor_user_id IS NOT NULL",
      [actor.companyId, r.subject_id],
    ); // ghi chú tự do của người xử lý có thể chứa PII; ghi chú hệ thống (actor rỗng) giữ nguyên
  await stopSubject(tx, actor, r, t("msg.privacy.stopErase"));
  // 2) Kho tệp: KHÔNG gọi kho trong giao dịch (DB-TX-003 — kho S3 là lời gọi mạng, trần 30 s/tệp, khi đang giữ khoá hàng).
  // Xoá hàng subject_file và ghi MỖI blob một sự kiện outbox `files.blob_delete` (payload chỉ có khoá lưu trữ ngẫu nhiên) cùng
  // giao dịch; worker xoá blob sau commit (lũy đẳng, thử lại có trần, hết lượt → DLQ). Rollback → không có sự kiện, blob còn nguyên
  // cùng hàng subject_file; blob chưa xoá luôn còn dấu vết là hàng outbox pending/dead.
  const files = await tx.query<{ storage_key: string }>(
    "DELETE FROM subject_file WHERE company_id = $1 AND subject_type = $2 AND subject_id = $3 RETURNING storage_key",
    [actor.companyId, subjectType, r.subject_id],
  );
  for (const f of files.rows)
    await enqueue(
      tx,
      actor.companyId,
      BLOB_DELETE_TOPIC,
      { storageKey: f.storage_key },
      `${BLOB_DELETE_TOPIC}:${f.storage_key}`,
    );
  // 3) DB: ẩn danh bằng đúng hàm của retention.
  const anonymized = await anonymizeById(tx, TABLE_OF[subjectType], actor.companyId, r.subject_id, now);
  // 4) Outbox: payload chứa id/mã hồ sơ → che; việc chưa gửi bị đóng (không gửi tin cho chủ thể đã yêu cầu xoá). Sự kiện
  // `files.blob_delete` ở bước 2 không mang id chủ thể nên không bị che/đóng ở đây.
  const key = OUTBOX_KEY[subjectType];
  const ob = await tx.query(
    `UPDATE outbox_event
        SET payload = '{"redacted": true}'::jsonb,
            status = CASE WHEN status IN ('pending', 'processing') THEN 'done' ELSE status END,
            processed_at = CASE WHEN status IN ('pending', 'processing') THEN $3 ELSE processed_at END,
            locked_until = NULL,
            last_error = NULL
      WHERE company_id = $1 AND payload ->> $4 = $2`,
    [actor.companyId, r.subject_id, now, key],
  );
  const result = {
    erased: true,
    outcome: "anonymized",
    anonymized_rows: anonymized ? 1 : 0,
    // Số tệp của chủ thể đã gỡ khỏi hồ sơ; blob xoá bất đồng bộ qua outbox `files.blob_delete` (một sự kiện mỗi tệp).
    files_removed: files.rows.length,
    outbox_redacted: ob.rowCount ?? 0,
    consent_withdrawn: withdrawn,
    retained,
  };
  await audit(tx, actor, "privacy.erase", r, null, {
    anonymized_rows: result.anonymized_rows,
    files_removed: result.files_removed,
    outbox_redacted: result.outbox_redacted,
  });
  return result;
}

export interface SubjectExport {
  request: { id: string; kind: RequestKind; subject_type: SubjectType; received_at: Date; due_at: Date };
  generated_at: Date;
  data: Record<string, unknown>;
}

/** Xuất dữ liệu của CHÍNH chủ thể của yêu cầu `access` (không lộ dữ liệu người khác: bỏ id nhân sự khác/người phụ trách). */
export async function exportSubject(
  tx: Queryable,
  actor: PrivacyActor,
  id: string,
  now: Date = new Date(),
): Promise<SubjectExport> {
  const req = await lockRequest(tx, actor.companyId, id);
  if (req.kind !== "access" && req.kind !== "export" && req.kind !== "rectify")
    throw new AppError("INVALID_STATE", 409, t("err.privacy.chiYeuCauTruyCapMoi"));
  if (req.status === "rejected") throw new AppError("INVALID_STATE", 409, t("err.privacy.yeuCauDaBiTuChoi"));
  const { subject_type: type, subject_id: sid } = req;
  const one = async (sql: string, params: unknown[]) => (await tx.query(sql, params)).rows[0] ?? null;
  const many = async (sql: string, params: unknown[]) => (await tx.query(sql, params)).rows;
  const c = actor.companyId;
  // SĐT lưu dạng mã hoá (T-048): giải mã cho chính chủ thể; không đưa id dòng/bản mã/chỉ mục vào bản xuất.
  const reveal = async (table: string, row: Record<string, unknown> | null) => {
    if (row === null) return null;
    const [r] = await revealTextAsync(table, "phone", [row]);
    delete r!.id;
    return r!;
  };
  let data: Record<string, unknown>;
  if (type === "inquiry") {
    data = {
      inquiry: await reveal(
        "inquiry",
        await one(
          `SELECT id, code, name, email, phone, phone_enc, message, service_slug, source, status, consent_at, consent_notice_version,
                created_at, anonymized_at FROM inquiry WHERE company_id = $1 AND id = $2`,
          [c, sid],
        ),
      ),
      history: await many(
        "SELECT from_status, to_status, note, at FROM inquiry_history WHERE company_id = $1 AND inquiry_id = $2 ORDER BY id",
        [c, sid],
      ),
      consents: await listConsents(tx, type, sid),
    };
  } else if (type === "job_application") {
    data = {
      application: await reveal(
        "job_application",
        await one(
          `SELECT a.id, a.code, a.name, a.email, a.phone, a.phone_enc, a.cover_letter, a.status, a.consent_at, a.consent_notice_version,
                a.created_at, a.anonymized_at, p.slug AS job_slug
           FROM job_application a LEFT JOIN cms_page p ON p.company_id = a.company_id AND p.id = a.job_page_id
          WHERE a.company_id = $1 AND a.id = $2`,
          [c, sid],
        ),
      ),
      consents: await listConsents(tx, type, sid),
    };
  } else {
    data = {
      employee: await reveal(
        "employee",
        await one(
          `SELECT id, code, full_name, work_email, phone, phone_enc, hired_on, terminated_on, created_at
           FROM employee WHERE company_id = $1 AND id = $2`,
          [c, sid],
        ),
      ),
      employment_history: await many(
        `SELECT title, department_id, valid_from, valid_to FROM employment_history
          WHERE company_id = $1 AND employee_id = $2 ORDER BY valid_from`,
        [c, sid],
      ),
      attendance_summary: await many(
        `SELECT to_char(device_time AT TIME ZONE $3, 'YYYY-MM') AS month, count(*)::int AS events,
                (count(*) FILTER (WHERE status = 'accepted'))::int AS accepted
           FROM attendance_event WHERE company_id = $1 AND employee_id = $2 GROUP BY 1 ORDER BY 1`,
        [c, sid, BUSINESS_TZ],
      ),
      ...(await exportEmployeeRecords(tx, c, sid)),
      // Thông báo trong ứng dụng của tài khoản gắn nhân viên (AUD-DATA-007): chỉ chủ đề/loại/id đối tượng/mã tra cứu.
      notifications: await many(
        `SELECT n.topic, n.ref_type, n.ref_id, n.code, n.created_at, n.read_at
           FROM notification n JOIN app_user u ON u.company_id = n.company_id AND u.id = n.user_id
          WHERE n.company_id = $1 AND u.employee_id = $2 ORDER BY n.created_at, n.id`,
        [c, sid],
      ),
      consents: await listConsents(tx, type, sid),
    };
  }
  data.active_purposes = (await activePurposes(tx, type, sid)).map((p) => p.purpose_id);
  await audit(tx, actor, "privacy.export", req, null, { keys: Object.keys(data) });
  return {
    request: {
      id: req.id,
      kind: req.kind,
      subject_type: req.subject_type,
      received_at: req.received_at,
      due_at: req.due_at,
    },
    generated_at: now,
    data,
  };
}
