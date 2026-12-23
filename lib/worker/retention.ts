// Retention (D-016, D-030, STD-PRIV-005, XC-GREEN-007): thời hạn là CẤU HÌNH (lib/nen/env.ts, kèm nguồn luật + mức tin cậy).
// Liên hệ quá 24 tháng → ẩn danh PII (giữ bản ghi + mã để thống kê). Ứng viên KHÔNG trúng tuyển → ẩn danh sau 30 ngày kể từ
// khi chốt kết quả, trừ khi có đồng ý riêng "kho nhân tài" còn hiệu lực (khi đó 12 tháng); ứng viên chưa chốt quá lâu → lưới an
// toàn. Nhân viên đã chấm dứt hợp đồng → xoá liên hệ không phải giữ; hết 10 năm → ẩn danh họ tên, xoá văn bản tự do (chấm công/lương giữ 10 năm).
// Session hết hạn, login_attempt, outbox done cũ, idempotency_record cũ, rum_sample quá hạn (T-056), public_rate_event và api_rate_window quá 1 ngày → xoá.
// Nhóm lỗi của kho lỗi tự host (error_group, T-122) không gặp lại quá RETENTION_ERROR_DAYS → xoá theo lô.
// Thông báo trong ứng dụng (T-080): đã đọc quá NOTIFICATION_READ_DAYS, chưa đọc quá NOTIFICATION_UNREAD_DAYS → xoá theo lô.
// Toạ độ GPS chấm công quá RETENTION_GEO_DAYS → xoá toạ độ (sự kiện giữ) qua hàm có kiểm soát của migration 0029 (AUD-DATA-003).
// mfa_challenge hết hạn + mfa_failure quá cửa sổ 15 phút → xoá theo lô (AUD-DATA-009; trước đây chỉ dọn trong luồng của chính người dùng).
// Mỗi nhóm một giao dịch + một bản ghi audit (chỉ đếm, không PII). Tắt: RETENTION_ENABLED=false (đường lùi D-016).
import type pg from "pg";
import { appendAudit } from "../audit/index.ts";
import { getPool, withTx, type Queryable, type Tx } from "../db/index.ts";
import { env } from "../nen/env.ts";
import { log } from "../nen/log.ts";
import { localDate } from "../nen/time.ts";
import { MS_PER_DAY } from "../nen/units.ts";
import { MFA_WINDOW_MS } from "../identity/mfa.ts";
import { PURPOSE_TALENT_POOL } from "../privacy/consent.ts";
import { eraseEmployeeFreeText } from "../privacy/employee-records.ts";

export interface RetentionConfig {
  enabled: boolean;
  inquiryDays: number;
  /** Ứng viên chưa chốt kết quả quá lâu (lưới an toàn). */
  applicationDays: number;
  /** Ứng viên không trúng tuyển: ngày kể từ khi chốt. */
  applicationDecidedDays: number;
  /** Ứng viên có đồng ý "kho nhân tài": ngày kể từ khi chốt. */
  talentPoolDays: number;
  /** Nhân viên đã chấm dứt hợp đồng: ngày kể từ ngày chấm dứt tới khi xoá liên hệ. */
  employeeTerminatedDays: number;
  /** Hồ sơ lao động/chấm công/lương: năm giữ kể từ ngày chấm dứt hợp đồng. */
  timesheetYears: number;
  /** Hồ sơ vi phạm dữ liệu: năm giữ sau khắc phục (chưa có bảng — hằng cho job/bảng tương lai). */
  breachRecordYears: number;
  sessionDays: number;
  loginAttemptDays: number;
  outboxDoneDays: number;
  idempotencyHours: number;
  /** Mẫu RUM (rum_sample): ngày kể từ lúc nhận. */
  rumDays: number;
  /** Toạ độ GPS chấm công: ngày kể từ lúc server nhận sự kiện. */
  geoDays: number;
  /** Nhóm lỗi của kho lỗi tự host (error_group): ngày kể từ lần gặp cuối. */
  errorDays: number;
}

export function retentionConfig(source?: Record<string, string | undefined>): RetentionConfig {
  return {
    enabled: env("RETENTION_ENABLED", source),
    inquiryDays: env("RETENTION_INQUIRY_DAYS", source),
    applicationDays: env("RETENTION_APPLICATION_DAYS", source),
    applicationDecidedDays: env("RETENTION_APPLICATION_DECIDED_DAYS", source),
    talentPoolDays: env("RETENTION_TALENT_POOL_DAYS", source),
    employeeTerminatedDays: env("RETENTION_EMPLOYEE_TERMINATED_DAYS", source),
    timesheetYears: env("RETENTION_TIMESHEET_YEARS", source),
    breachRecordYears: env("RETENTION_BREACH_RECORD_YEARS", source),
    sessionDays: env("RETENTION_SESSION_DAYS", source),
    loginAttemptDays: env("RETENTION_LOGIN_ATTEMPT_DAYS", source),
    outboxDoneDays: env("RETENTION_OUTBOX_DONE_DAYS", source),
    idempotencyHours: env("RETENTION_IDEMPOTENCY_HOURS", source),
    rumDays: env("RETENTION_RUM_DAYS", source),
    geoDays: env("RETENTION_GEO_DAYS", source),
    errorDays: env("RETENTION_ERROR_DAYS", source),
  };
}

export interface RetentionReport {
  skipped: boolean;
  inquiryAnonymized: number;
  /** Tổng ứng viên bị ẩn danh lần chạy này (đã chốt + lưới an toàn). */
  applicationAnonymized: number;
  employeeContactCleared: number;
  employeeAnonymized: number;
  sessionDeleted: number;
  loginAttemptDeleted: number;
  outboxDoneDeleted: number;
  idempotencyDeleted: number;
  rumSampleDeleted: number;
  rateEventDeleted: number;
  /** Cửa sổ đếm tần suất API theo người dùng (api_rate_window) quá 1 ngày đã xoá. */
  rateWindowDeleted: number;
  /** Nhóm lỗi (error_group) không gặp lại quá RETENTION_ERROR_DAYS đã xoá. */
  errorGroupDeleted: number;
  /** Số sự kiện chấm công được xoá toạ độ (bản mã + bản rõ) lần chạy này. */
  geoErased: number;
  /** Thông báo trong ứng dụng đã xoá (đã đọc quá hạn + chưa đọc quá hạn). */
  notificationDeleted: number;
  /** mfa_challenge hết hạn quá biên an toàn đã xoá. */
  mfaChallengeDeleted: number;
  /** mfa_failure quá cửa sổ giới hạn (+ biên an toàn) đã xoá. */
  mfaFailureDeleted: number;
}

// i18n-ignore: giá trị dữ liệu ổn định ghi vào cột tên sau ẩn danh (so khớp/kiểm bằng truy vấn), không đổi theo ngôn ngữ
export const ANON_NAME = "[đã ẩn danh]";
/** Miền `.invalid` (RFC 2606) — không bao giờ gửi được; thoả CHECK/NOT NULL của bảng. */
export const ANON_EMAIL = "da-an-danh@anonymized.invalid";

const ago = (now: Date, ms: number): Date => new Date(now.getTime() - ms);
/** Lùi `years` năm theo lịch (UTC). 29/2 lùi về năm không nhuận → 1/3. */
export function yearsAgo(now: Date, years: number): Date {
  const d = new Date(now.getTime());
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return d;
}
const DAY = MS_PER_DAY;
const HOUR = 3_600_000;
/** Số hàng mỗi lô xoá/ẩn danh (AUD-PERF-002): mỗi lô một giao dịch ngắn, không khoá cả bảng một lúc. */
export const RETENTION_BATCH = 5000;

/**
 * Thông báo trong ứng dụng (T-080, D-058): hằng số, KHÔNG phải biến môi trường — chỉ là lời nhắc trỏ tới đối tượng (không PII,
 * đối tượng gốc có thời hạn riêng). Đã đọc: 90 ngày kể từ lúc đọc; chưa đọc: 365 ngày kể từ lúc tạo (không ai mở trong một năm
 * thì lời nhắc đã hết giá trị). Đổi → sửa ở đây kèm lý do.
 */
export const NOTIFICATION_READ_DAYS = 90;
export const NOTIFICATION_UNREAD_DAYS = 365;
const NOTIFICATION_READ_WHERE = "read_at < $1";
const NOTIFICATION_UNREAD_WHERE = "read_at IS NULL AND created_at < $1";

/** Bộ chọn hàng quá hạn ($1 = mốc thời gian) — một nguồn cho job và test EXPLAIN (mỗi cái có index, migration 0028). */
export const RETENTION_SELECTORS = [
  { table: "session", where: "absolute_expires_at < $1" },
  { table: "login_attempt", where: "attempted_at < $1" },
  { table: "idempotency_record", where: "created_at < $1" },
  { table: "rum_sample", where: "received_at < $1" },
  // Kho lỗi (T-122): đúng mốc chưa xoá, cũ hơn mốc (dù 1 ms) thì xoá.
  { table: "error_group", where: "last_seen_at < $1" },
  { table: "public_rate_event", where: "at < $1" },
  { table: "api_rate_window", where: "window_start < $1" },
  // Hai bộ chọn cho cùng bảng (hai mốc khác nhau) — mỗi cái một index một phần (0030).
  { table: "notification", where: NOTIFICATION_READ_WHERE },
  { table: "notification", where: NOTIFICATION_UNREAD_WHERE },
  { table: "outbox_event", where: "status = 'done' AND processed_at < $1" },
  { table: "inquiry", where: "anonymized_at IS NULL AND created_at < $1" },
  // Cùng biểu thức với index một phần và hàm attendance_event_erase_geo (0029) — job gọi hàm, không UPDATE trực tiếp.
  {
    table: "attendance_event",
    where:
      "num_nonnulls(geo_enc, geo_lat, geo_lng, geo_accuracy_m, geo_captured_at) > 0 AND server_received_at < $1",
  },
] as const;
type PurgeTable = Exclude<
  (typeof RETENTION_SELECTORS)[number]["table"],
  "inquiry" | "outbox_event" | "attendance_event" | "notification"
>;
const selector = (table: (typeof RETENTION_SELECTORS)[number]["table"]): string =>
  RETENTION_SELECTORS.find((x) => x.table === table)!.where;

/**
 * Biên an toàn cho dọn MFA (AUD-DATA-009): luồng xác thực tự dọn đúng hạn/đúng cửa sổ; job chỉ gom phần người dùng không quay lại,
 * nên lùi thêm 1 giờ để không bao giờ đụng thử thách đang dùng dở hay lần sai còn trong cửa sổ giới hạn (kể cả lệch đồng hồ).
 */
export const MFA_PURGE_MARGIN_MS = HOUR;
const MFA_CHALLENGE_WHERE = "expires_at < $1";
const MFA_FAILURE_WHERE = "failed_at < $1";

/** public_rate_event, api_rate_window chỉ cần cửa sổ giới hạn tần suất (≤ 10 phút); giữ 1 ngày cho điều tra rồi xoá (trước đây tăng mãi). */
const RATE_EVENT_DAYS = 1;

async function audited(
  tx: Tx,
  companyId: string | null,
  action: string,
  objectType: string,
  before: Date,
  count: number,
): Promise<void> {
  if (count === 0) return;
  await appendAudit(tx, {
    actorUserId: null,
    companyId,
    action,
    objectType,
    reason: "retention",
    after: { count, olderThan: before.toISOString() },
    sourceIp: null,
    userAgent: null,
  });
}

const inTx = <T>(pool: pg.Pool, fn: (tx: Tx) => Promise<T>): Promise<T> => withTx(fn, pool);

type AnonTable = "inquiry" | "job_application";

// email giữ giá trị giả hợp lệ vì CHECK (inquiry: email hoặc phone) và NOT NULL (job_application).
const ANON_SETS: Record<AnonTable, string> = {
  inquiry:
    "name = $3, email = $4, phone = NULL, phone_enc = NULL, phone_bidx = NULL, message = $3, ip_hash = NULL",
  job_application:
    "name = $3, email = $4, phone = NULL, phone_enc = NULL, phone_bidx = NULL, cover_letter = NULL, ip_hash = NULL",
};

/**
 * Ẩn danh MỘT hàng theo id (yêu cầu xoá của chủ thể — T-040), cùng bộ cột với job retention. Chưa ẩn danh mới ghi;
 * trả true nếu hàng được ẩn danh lần này. Gọi trong giao dịch của người gọi (audit do người gọi ghi).
 */
export async function anonymizeById(
  tx: Queryable,
  table: AnonTable,
  companyId: string,
  id: string,
  now: Date,
): Promise<boolean> {
  // sql-interp-allow: `table` là AnonTable ("inquiry" | "job_application"); SET là hằng ANON_SETS; giá trị qua $1..$5.
  const r = await tx.query(
    `UPDATE ${table} SET ${ANON_SETS[table]}, anonymized_at = $2
      WHERE id = $1 AND company_id = $5 AND anonymized_at IS NULL`,
    [id, now, ANON_NAME, ANON_EMAIL, companyId],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Đồng ý "kho nhân tài" còn hiệu lực: sự kiện mới nhất của (ứng viên, mục đích) là 'grant'. */
// sql-interp-allow: PURPOSE_TALENT_POOL là hằng mã mục đích của lib/privacy/consent.ts (chữ thường + gạch dưới), không phải đầu vào.
const TALENT_POOL_ACTIVE = `(SELECT c.event FROM consent_record c
    WHERE c.subject_type = 'job_application' AND c.subject_id = job_application.id AND c.purpose_id = '${PURPOSE_TALENT_POOL}'
    ORDER BY c.id DESC LIMIT 1) = 'grant'`;

/** Ẩn danh các hàng của `table` thoả `where` (tham số $1..$5 cố định, xem nơi gọi); audit theo công ty. Trả tổng số hàng. */
async function anonymize(
  pool: pg.Pool,
  table: AnonTable,
  where: string,
  cutoffs: { a: Date; b: Date },
  now: Date,
  batch: number,
  action = "retention.anonymize",
): Promise<number> {
  const sets = ANON_SETS[table];
  // Tham số chưa được tham chiếu làm Postgres không suy được kiểu → chỉ truyền $5 khi điều kiện dùng nó.
  const params = [cutoffs.a, now, ANON_NAME, ANON_EMAIL, ...(where.includes("$5") ? [cutoffs.b] : [])];
  const limit = `$${params.length + 1}`;
  let total = 0;
  for (;;) {
    // Theo lô (AUD-PERF-002): mỗi lô một giao dịch + audit đếm của lô đó; hàng đã ẩn danh rời bộ chọn nên vòng dừng.
    const n = await inTx(pool, async (tx) => {
      const r = await tx.query<{ id: string; company_id: string }>(
        // sql-interp-allow: `table` là "inquiry" | "job_application"; `sets`/`where` là hằng của lời gọi nội bộ trong tệp này; `limit` là "$N" tự tính; giá trị qua tham số.
        `UPDATE ${table} SET ${sets}, anonymized_at = $2 WHERE id IN (
           SELECT id FROM ${table} WHERE anonymized_at IS NULL AND ${where} LIMIT ${limit} FOR UPDATE SKIP LOCKED)
         RETURNING id, company_id`,
        [...params, batch],
      );
      // Ghi chú tự do của người xử lý có thể chứa PII của khách: xoá cùng lúc (như yêu cầu xoá của chủ thể — lib/privacy).
      if (table === "inquiry" && r.rows.length > 0)
        await tx.query(
          "UPDATE inquiry_history SET note = NULL WHERE inquiry_id = ANY($1::uuid[]) AND actor_user_id IS NOT NULL AND note IS NOT NULL",
          [r.rows.map((x) => x.id)],
        );
      const per = new Map<string, number>();
      for (const row of r.rows) per.set(row.company_id, (per.get(row.company_id) ?? 0) + 1);
      for (const [companyId, k] of per) await audited(tx, companyId, action, table, cutoffs.a, k);
      return r.rowCount ?? 0;
    });
    total += n;
    if (n < batch) return total;
  }
}

// Ứng viên không trúng tuyển (rejected | withdrawn) đã chốt: $1 = mốc 30 ngày, $5 = mốc 12 tháng (có đồng ý kho nhân tài).
// Hàng thiếu decided_at (dữ liệu cũ) lấy created_at. Đồng ý đã rút → như không có đồng ý. hired không bị đụng ở đây.
// sql-interp-allow: TALENT_POOL_ACTIVE là hằng SQL ngay phía trên; giá trị thời gian qua $1/$5.
const APPLICATION_DECIDED_WHERE = `status IN ('rejected', 'withdrawn')
  AND CASE WHEN ${TALENT_POOL_ACTIVE} THEN COALESCE(decided_at, created_at) < $5 ELSE COALESCE(decided_at, created_at) < $1 END`;
// Lưới an toàn cho hồ sơ chưa chốt quá lâu.
const APPLICATION_STALE_WHERE = "status IN ('new', 'screening', 'interview', 'offer') AND created_at < $1";

/** Nhân viên đã chấm dứt hợp đồng: xoá liên hệ không phải giữ theo luật (họ tên + mã + dữ liệu công giữ tới hết thời hạn luật). */
async function clearEmployeeContacts(pool: pg.Pool, cutoff: string, before: Date): Promise<number> {
  return inTx(pool, async (tx) => {
    const r = await tx.query<{ company_id: string }>(
      `UPDATE employee SET phone = NULL, phone_enc = NULL, phone_bidx = NULL, work_email = NULL
        WHERE terminated_on IS NOT NULL AND terminated_on < $1::date
          AND (phone IS NOT NULL OR phone_enc IS NOT NULL OR work_email IS NOT NULL)
        RETURNING company_id`,
      [cutoff],
    );
    const per = new Map<string, number>();
    for (const row of r.rows) per.set(row.company_id, (per.get(row.company_id) ?? 0) + 1);
    for (const [companyId, n] of per)
      await audited(tx, companyId, "retention.employee_contact", "employee", before, n);
    return r.rowCount ?? 0;
  });
}

/** Hết thời hạn giữ hồ sơ lao động: ẩn danh họ tên + xoá văn bản tự do (mã nhân viên + dòng công/lương giữ nguyên, không còn gắn tên). */
async function anonymizeEmployees(pool: pg.Pool, cutoff: string, now: Date, before: Date): Promise<number> {
  return inTx(pool, async (tx) => {
    const r = await tx.query<{ id: string; company_id: string }>(
      `UPDATE employee SET full_name = $3, work_email = NULL, phone = NULL, phone_enc = NULL, phone_bidx = NULL, anonymized_at = $2
        WHERE terminated_on IS NOT NULL AND terminated_on < $1::date AND anonymized_at IS NULL
        RETURNING id, company_id`,
      [cutoff, now, ANON_NAME],
    );
    // Lý do, ghi chú duyệt, giải trình, tên tệp có thể tự chứa tên/sức khoẻ: ẩn tên ở hồ sơ là chưa đủ.
    await eraseEmployeeFreeText(
      tx,
      r.rows.map((x) => x.id),
      ANON_NAME,
    );
    // Tài khoản liên kết còn tên hiển thị/email (thường là họ tên) → ẩn danh cùng lúc; email duy nhất theo id (app_user_email_key).
    if (r.rows.length > 0)
      await tx.query(
        `UPDATE app_user SET display_name = $2, email = 'da-an-danh.' || id::text || '@anonymized.invalid'
          WHERE employee_id = ANY($1::uuid[])`,
        [r.rows.map((x) => x.id), ANON_NAME],
      );
    const per = new Map<string, number>();
    for (const row of r.rows) per.set(row.company_id, (per.get(row.company_id) ?? 0) + 1);
    for (const [companyId, n] of per)
      await audited(tx, companyId, "retention.employee_anonymize", "employee", before, n);
    return r.rowCount ?? 0;
  });
}

async function purge(pool: pg.Pool, table: PurgeTable, before: Date, batch: number): Promise<number> {
  return purgeWhere(pool, table, selector(table), before, batch);
}

/** Xoá theo lô các hàng của `table` thoả `where` ($1 = mốc) — `where` là một bộ chọn trong RETENTION_SELECTORS. */
async function purgeWhere(
  pool: pg.Pool,
  table: PurgeTable | "notification" | "mfa_challenge" | "mfa_failure",
  where: string,
  before: Date,
  batch: number,
): Promise<number> {
  let total = 0;
  for (;;) {
    // Theo lô (AUD-PERF-002): mỗi lô một giao dịch ngắn + audit đếm của lô; lô thiếu = đã hết hàng quá hạn.
    const n = await inTx(pool, async (tx) => {
      const r = await tx.query(
        // sql-interp-allow: `table` là PurgeTable | "notification", `where` là hằng RETENTION_SELECTORS; `before` qua $1, cỡ lô qua $2.
        `DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE ${where} LIMIT $2 FOR UPDATE SKIP LOCKED)`,
        [before, batch],
      );
      await audited(tx, null, "retention.purge", table, before, r.rowCount ?? 0);
      return r.rowCount ?? 0;
    });
    total += n;
    if (n < batch) return total;
  }
}

/** Outbox `done` cũ: xoá dấu khử trùng của chúng trước (FK), rồi xoá hàng. `dead` (DLQ) không bị đụng. */
async function purgeOutboxDone(pool: pg.Pool, before: Date, batch: number): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await inTx(pool, async (tx) => {
      const ids = await tx.query<{ id: string }>(
        // sql-interp-allow: bộ chọn là hằng RETENTION_SELECTORS; `before` qua $1, cỡ lô qua $2.
        `SELECT id FROM outbox_event WHERE ${selector("outbox_event")} LIMIT $2 FOR UPDATE SKIP LOCKED`,
        [before, batch],
      );
      const list = ids.rows.map((r) => r.id);
      if (list.length === 0) return 0;
      await tx.query("DELETE FROM processed_message WHERE event_id = ANY($1)", [list]);
      const r = await tx.query("DELETE FROM outbox_event WHERE id = ANY($1)", [list]);
      await audited(tx, null, "retention.purge", "outbox_event", before, r.rowCount ?? 0);
      return r.rowCount ?? 0;
    });
    total += n;
    if (n < batch) return total;
  }
}

/**
 * Toạ độ GPS quá hạn (AUD-DATA-003): guard của attendance_event chặn mọi UPDATE xoá bản mã, nên chỉ đi qua hàm SECURITY DEFINER
 * hẹp `attendance_event_erase_geo` (0029: chỉ đặt năm cột toạ độ về NULL, SKIP LOCKED). Theo lô; mỗi lô một giao dịch + audit
 * đếm theo công ty (không toạ độ). Hàng đã xoá rời bộ chọn nên vòng dừng; chạy lại = 0.
 */
async function eraseGeo(pool: pg.Pool, before: Date, batch: number): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await inTx(pool, async (tx) => {
      // AUD-DATA-008: hàm SQL từ chối mốc > now() của DB − 1 ngày (0031); đồng hồ ứng dụng nhanh hơn DB (hoặc geoDays = 1)
      // sẽ làm lượt xoá lỗi → kẹp mốc về sàn của DB ngay trong giao dịch (cùng now() với hàm). Mốc cũ hơn sàn giữ nguyên.
      // Audit ghi mốc ĐÃ KẸP (mốc thật được áp), không phải mốc phía ứng dụng (review PR #75).
      const cut = (
        await tx.query<{ cut: Date }>("SELECT LEAST($1::timestamptz, now() - interval '1 day') AS cut", [
          before,
        ])
      ).rows[0]!.cut;
      const r = await tx.query<{ company_id: string }>(
        "SELECT attendance_event_erase_geo($1, $2) AS company_id",
        [cut, batch],
      );
      const per = new Map<string, number>();
      for (const row of r.rows) per.set(row.company_id, (per.get(row.company_id) ?? 0) + 1);
      for (const [companyId, k] of per)
        await audited(tx, companyId, "retention.geo_erase", "attendance_event", cut, k);
      return r.rowCount ?? 0;
    });
    total += n;
    if (n < batch) return total;
  }
}

/** idempotency_record (T-028) có thể chưa tồn tại ở nhánh này → bỏ qua; cột thời gian `created_at`. */
async function purgeIdempotency(pool: pg.Pool, before: Date, batch: number): Promise<number> {
  const t = await pool.query<{ ok: boolean }>(
    `SELECT to_regclass('public.idempotency_record') IS NOT NULL AND EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'idempotency_record' AND column_name = 'created_at') AS ok`,
  );
  if (!t.rows[0]?.ok) return 0;
  return purge(pool, "idempotency_record", before, batch);
}

export async function runRetention(
  opts: { config?: RetentionConfig; now?: Date; pool?: pg.Pool; batchSize?: number } = {},
): Promise<RetentionReport> {
  const cfg = opts.config ?? retentionConfig();
  const now = opts.now ?? new Date();
  const pool = opts.pool ?? getPool();
  const batch = opts.batchSize ?? RETENTION_BATCH;
  const report: RetentionReport = {
    skipped: !cfg.enabled,
    inquiryAnonymized: 0,
    applicationAnonymized: 0,
    employeeContactCleared: 0,
    employeeAnonymized: 0,
    sessionDeleted: 0,
    loginAttemptDeleted: 0,
    outboxDoneDeleted: 0,
    idempotencyDeleted: 0,
    rumSampleDeleted: 0,
    rateEventDeleted: 0,
    rateWindowDeleted: 0,
    errorGroupDeleted: 0,
    geoErased: 0,
    notificationDeleted: 0,
    mfaChallengeDeleted: 0,
    mfaFailureDeleted: 0,
  };
  if (!cfg.enabled) return report;
  // AUD-DATA-005: mỗi nhóm chạy độc lập — một nhóm lỗi không chặn các nhóm sau (nhất là xoá toạ độ GPS); lỗi gom lại và
  // ném một lần ở cuối để job vẫn exit ≠ 0, kèm báo cáo các nhóm đã chạy. Tên nhóm + lỗi gốc ghi log ngay lúc lỗi.
  const errors: unknown[] = [];
  const step = async (key: Exclude<keyof RetentionReport, "skipped">, fn: () => Promise<number>) => {
    try {
      report[key] = await fn();
    } catch (err) {
      log.error("nhóm retention lỗi", { group: key, err });
      errors.push(err);
    }
  };
  const inquiryBefore = ago(now, cfg.inquiryDays * DAY);
  await step("inquiryAnonymized", () =>
    anonymize(pool, "inquiry", "created_at < $1", { a: inquiryBefore, b: inquiryBefore }, now, batch),
  );
  const decidedBefore = ago(now, cfg.applicationDecidedDays * DAY);
  const talentBefore = ago(now, cfg.talentPoolDays * DAY);
  const staleBefore = ago(now, cfg.applicationDays * DAY);
  await step(
    "applicationAnonymized",
    async () =>
      (await anonymize(
        pool,
        "job_application",
        APPLICATION_DECIDED_WHERE,
        { a: decidedBefore, b: talentBefore },
        now,
        batch,
      )) +
      (await anonymize(
        pool,
        "job_application",
        APPLICATION_STALE_WHERE,
        { a: staleBefore, b: staleBefore },
        now,
        batch,
      )),
  );
  const contactCutoff = localDate(ago(now, cfg.employeeTerminatedDays * DAY));
  await step("employeeContactCleared", () => clearEmployeeContacts(pool, contactCutoff, now));
  const recordBefore = yearsAgo(now, cfg.timesheetYears);
  await step("employeeAnonymized", () =>
    anonymizeEmployees(pool, localDate(recordBefore), now, recordBefore),
  );
  await step("sessionDeleted", () => purge(pool, "session", ago(now, cfg.sessionDays * DAY), batch));
  await step("loginAttemptDeleted", () =>
    purge(pool, "login_attempt", ago(now, cfg.loginAttemptDays * DAY), batch),
  );
  await step("outboxDoneDeleted", () => purgeOutboxDone(pool, ago(now, cfg.outboxDoneDays * DAY), batch));
  await step("idempotencyDeleted", () =>
    purgeIdempotency(pool, ago(now, cfg.idempotencyHours * HOUR), batch),
  );
  await step("rumSampleDeleted", () => purge(pool, "rum_sample", ago(now, cfg.rumDays * DAY), batch));
  await step("rateEventDeleted", () =>
    purge(pool, "public_rate_event", ago(now, RATE_EVENT_DAYS * DAY), batch),
  );
  await step("rateWindowDeleted", () =>
    purge(pool, "api_rate_window", ago(now, RATE_EVENT_DAYS * DAY), batch),
  );
  await step("errorGroupDeleted", () => purge(pool, "error_group", ago(now, cfg.errorDays * DAY), batch));
  await step("geoErased", () => eraseGeo(pool, ago(now, cfg.geoDays * DAY), batch));
  await step(
    "notificationDeleted",
    async () =>
      (await purgeWhere(
        pool,
        "notification",
        NOTIFICATION_READ_WHERE,
        ago(now, NOTIFICATION_READ_DAYS * DAY),
        batch,
      )) +
      (await purgeWhere(
        pool,
        "notification",
        NOTIFICATION_UNREAD_WHERE,
        ago(now, NOTIFICATION_UNREAD_DAYS * DAY),
        batch,
      )),
  );
  await step("mfaChallengeDeleted", () =>
    purgeWhere(pool, "mfa_challenge", MFA_CHALLENGE_WHERE, ago(now, MFA_PURGE_MARGIN_MS), batch),
  );
  await step("mfaFailureDeleted", () =>
    purgeWhere(pool, "mfa_failure", MFA_FAILURE_WHERE, ago(now, MFA_WINDOW_MS + MFA_PURGE_MARGIN_MS), batch),
  );
  if (errors.length > 0)
    throw Object.assign(new AggregateError(errors, `retention: ${errors.length} nhóm lỗi`), { report });
  return report;
}
