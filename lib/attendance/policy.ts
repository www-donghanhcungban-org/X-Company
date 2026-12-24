// Chính sách chấm công có hiệu lực tại thời điểm (D-007). Không có bản ghi → mặc định ⚙ của SPEC. Chỉ thêm phiên bản: bản đã có
// hiệu lực không bị sửa (sự kiện đã chấm trỏ tới nó; trigger 0048 chặn cả ghi tay).
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { BUSINESS_TZ, localDate } from "../nen/time.ts";
import { hoursToSeconds } from "../nen/units.ts";
import { formatDate } from "../i18n/format.ts";
import { t } from "../i18n/index.ts";
import { zonedToUtc } from "./compute.ts";
import { auditDecision, requireOn } from "./scope.ts";

export interface AttendancePolicy {
  id: string | null;
  clockSkewMaxSec: number;
  offlineMaxAgeSec: number;
  futureToleranceSec: number;
  qrTtlSec: number;
  qrClockLeewaySec: number;
  duplicateWindowSec: number;
  /** QR từ hàng chờ cũ hơn ngưỡng này → cần xác minh (cờ queued do client tự khai). */
  qrOfflineReviewSec: number;
  /** Lần chấm không QR, không toạ độ được lưu → cần xác minh (mặc định tắt, bật có ngày hiệu lực). */
  requireLocationProof: boolean;
}

export const DEFAULT_POLICY: AttendancePolicy = {
  id: null,
  clockSkewMaxSec: 300,
  offlineMaxAgeSec: hoursToSeconds(72),
  futureToleranceSec: 300,
  qrTtlSec: 60,
  qrClockLeewaySec: 10,
  duplicateWindowSec: 120,
  qrOfflineReviewSec: 1800,
  requireLocationProof: false,
};

/** Các ngưỡng HR đặt được (giây) và khoảng cho phép; hạn mã QR và ngưỡng QR ngoại tuyến khớp CHECK của bảng. */
export const THRESHOLD_RANGE = {
  clockSkewMaxSec: { min: 30, max: 3600 },
  offlineMaxAgeSec: { min: 3600, max: hoursToSeconds(24 * 7) },
  futureToleranceSec: { min: 0, max: 3600 },
  qrTtlSec: { min: 15, max: 600 },
  qrClockLeewaySec: { min: 0, max: 60 },
  duplicateWindowSec: { min: 0, max: 3600 },
  qrOfflineReviewSec: { min: 60, max: hoursToSeconds(72) },
} as const satisfies Partial<Record<keyof AttendancePolicy, { min: number; max: number }>>;
export type Threshold = keyof typeof THRESHOLD_RANGE;
export type Thresholds = Record<Threshold, number>;
export const THRESHOLDS = Object.keys(THRESHOLD_RANGE) as Threshold[];

interface PolicyDbRow {
  id: string;
  valid_from: Date;
  clock_skew_max_sec: number;
  offline_max_age_sec: number;
  future_tolerance_sec: number;
  qr_ttl_sec: number;
  qr_clock_leeway_sec: number;
  duplicate_window_sec: number;
  qr_offline_review_sec: number;
  require_location_proof: boolean;
  source_note: string | null;
}

const toPolicy = (r: PolicyDbRow): AttendancePolicy => ({
  id: r.id,
  clockSkewMaxSec: r.clock_skew_max_sec,
  offlineMaxAgeSec: r.offline_max_age_sec,
  futureToleranceSec: r.future_tolerance_sec,
  qrTtlSec: r.qr_ttl_sec,
  qrClockLeewaySec: r.qr_clock_leeway_sec,
  duplicateWindowSec: r.duplicate_window_sec,
  qrOfflineReviewSec: r.qr_offline_review_sec,
  requireLocationProof: r.require_location_proof,
});

/** Thứ tự cột của các câu ghi bên dưới. */
const thresholdParams = (v: Thresholds): number[] => [
  v.clockSkewMaxSec,
  v.offlineMaxAgeSec,
  v.futureToleranceSec,
  v.qrTtlSec,
  v.qrClockLeewaySec,
  v.duplicateWindowSec,
  v.qrOfflineReviewSec,
];

export async function policyAt(db: Queryable, companyId: string, at: Date): Promise<AttendancePolicy> {
  const { rows } = await db.query<PolicyDbRow>(
    "SELECT * FROM attendance_policy WHERE company_id = $1 AND valid_from <= $2 ORDER BY valid_from DESC LIMIT 1",
    [companyId, at],
  );
  return rows[0] ? toPolicy(rows[0]) : DEFAULT_POLICY;
}

/** Tuần tự hoá mọi lần đổi chính sách chấm công của công ty. Lấy trước khoá kỳ và khoá audit. */
async function lockPolicy(tx: Queryable, companyId: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('att-policy:' || $1, 0))", [companyId]);
}

/** Dấu của toàn bộ lịch chính sách: form gửi lại dấu đã thấy, khác nghĩa là người khác vừa đổi. */
async function policyTag(db: Queryable, companyId: string): Promise<string> {
  const { rows } = await db.query<{ tag: string }>(
    `SELECT encode(sha256(convert_to(COALESCE(string_agg(p::text, '|' ORDER BY p.valid_from), ''), 'UTF8')), 'hex') AS tag
     FROM attendance_policy p WHERE p.company_id = $1`,
    [companyId],
  );
  return rows[0]!.tag;
}

/**
 * Chính sách hiệu lực từ `date` không được chạm ngày nào của kỳ đã khoá. FOR SHARE, không lọc trạng thái trong WHERE: kỳ ĐANG khoá
 * thì chờ xong rồi mới đọc.
 */
export async function requireNoLockedFrom(tx: Queryable, companyId: string, date: string): Promise<void> {
  const { rows } = await tx.query<{ code: string; status: string; end_date: string }>(
    `SELECT code, status, end_date FROM attendance_period WHERE company_id = $1 AND end_date >= $2::date
     ORDER BY start_date FOR SHARE`,
    [companyId, date],
  );
  const locked = rows.filter((r) => r.status === "locked").at(-1);
  if (locked)
    throw new AppError(
      "PERIOD_LOCKED",
      409,
      t("err.attendance.chinhSachVaoKyKhoa", { code: locked.code, date: formatDate(locked.end_date) }),
    );
}

/** Hôm nay = từ lúc này; ngày sau = đầu ngày giờ Việt Nam; ngày đã qua → 422. */
function effectiveFrom(date: string, now: Date): Date {
  const today = localDate(now);
  if (date < today) throw new AppError("VALIDATION", 422, t("err.attendance.ngayHieuLucDaQua"));
  return date === today ? now : zonedToUtc(date, "00:00", BUSINESS_TZ);
}

/** Mốc hiệu lực vừa đặt và mốc của các bản hẹn muộn hơn bị đổi theo. */
export interface PolicyChange {
  from: Date;
  carried: Date[];
}

/**
 * Mỗi phiên bản mang đủ bộ mức, nên bản hẹn muộn hơn `from` còn giữ mức cũ sẽ âm thầm trả mức vừa đổi về như trước. Mức nào vừa đổi
 * thì chép sang các bản hẹn sau đó, dừng ở bản đầu tiên đã tự đổi mức ấy. Trả các bản bị đổi theo.
 */
async function carryForward(
  tx: Queryable,
  companyId: string,
  from: Date,
  old: AttendancePolicy,
  next: AttendancePolicy,
): Promise<{ id: string; validFrom: Date }[]> {
  let changed = THRESHOLDS.filter((k) => next[k] !== old[k]);
  let flag = next.requireLocationProof !== old.requireLocationProof;
  const { rows } = await tx.query<PolicyDbRow>(
    "SELECT * FROM attendance_policy WHERE company_id = $1 AND valid_from > $2 ORDER BY valid_from",
    [companyId, from],
  );
  const carried: { id: string; validFrom: Date }[] = [];
  for (const r of rows) {
    const p = toPolicy(r);
    changed = changed.filter((k) => p[k] === old[k]);
    flag &&= p.requireLocationProof === old.requireLocationProof;
    if (changed.length === 0 && !flag) break;
    for (const k of changed) p[k] = next[k];
    if (flag) p.requireLocationProof = next.requireLocationProof;
    await tx.query(
      `UPDATE attendance_policy SET clock_skew_max_sec = $2, offline_max_age_sec = $3, future_tolerance_sec = $4, qr_ttl_sec = $5,
         qr_clock_leeway_sec = $6, duplicate_window_sec = $7, qr_offline_review_sec = $8, require_location_proof = $9 WHERE id = $1`,
      [r.id, ...thresholdParams(p), p.requireLocationProof],
    );
    carried.push({ id: r.id, validFrom: r.valid_from });
  }
  return carried;
}

/** Câu báo sau khi lưu: các ngày đã hẹn bị đổi theo. */
export const carriedNote = (c: PolicyChange): string =>
  c.carried.length === 0
    ? t("policy.carriedNone")
    : t("policy.carried", { dates: c.carried.map((d) => formatDate(d)).join(", ") });

/**
 * Bật/tắt "cần bằng chứng vị trí" từ đầu ngày `date` (giờ Việt Nam; hôm nay = từ lúc này). Tạo PHIÊN BẢN chính sách mới chép các
 * ngưỡng đang áp dụng ở mốc đó; bản đã có hiệu lực không bị sửa (sự kiện đã chấm trỏ tới nó). Bản hẹn cho tương lai cùng mốc
 * thì đổi được — đó là cách huỷ lịch. Bản hẹn muộn hơn theo luật ở `carryForward`. Ngày chạm kỳ đã khoá → 409.
 */
export async function setLocationProof(
  tx: Queryable,
  actor: ActorContext,
  required: boolean,
  date: string,
  now?: Date,
): Promise<PolicyChange> {
  const { companyId } = actor;
  const object = { type: "attendance_policy", id: companyId };
  await requireOn(tx, actor, "period.manage", { companyId }, object);
  await lockPolicy(tx, companyId);
  const from = effectiveFrom(date, now ?? new Date()); // lấy giờ SAU khi có khoá: bản sau luôn muộn hơn bản trước
  await requireNoLockedFrom(tx, companyId, date);
  const p = await policyAt(tx, companyId, from);
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO attendance_policy (company_id, valid_from, clock_skew_max_sec, offline_max_age_sec, future_tolerance_sec,
       qr_ttl_sec, qr_clock_leeway_sec, duplicate_window_sec, qr_offline_review_sec, require_location_proof)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (company_id, valid_from) DO UPDATE SET require_location_proof = EXCLUDED.require_location_proof
     RETURNING id`,
    [companyId, from, ...thresholdParams(p), required],
  );
  const carried = await carryForward(tx, companyId, from, p, { ...p, requireLocationProof: required });
  await auditDecision(tx, actor, "attendance.policy.location_proof", "attendance_policy", rows[0]!.id, {
    before: { required: p.requireLocationProof },
    after: { required, validFrom: from.toISOString(), carriedTo: carried.map((c) => c.id) },
  });
  return { from, carried: carried.map((c) => c.validFrom) };
}

/** Cờ đang áp dụng và các mốc đổi đã hẹn (gần nhất trước, tối đa 10). */
export async function locationProofSchedule(
  db: Queryable,
  companyId: string,
  now: Date = new Date(),
): Promise<{ current: boolean; upcoming: { required: boolean; valid_from: Date }[] }> {
  const { rows } = await db.query<{ required: boolean; valid_from: Date }>(
    `SELECT require_location_proof AS required, valid_from FROM attendance_policy
     WHERE company_id = $1 AND valid_from > $2 ORDER BY valid_from LIMIT 10`,
    [companyId, now],
  );
  return { current: (await policyAt(db, companyId, now)).requireLocationProof, upcoming: rows };
}

export type PolicyState = "upcoming" | "current" | "past";

export interface PolicyVersion extends AttendancePolicy {
  id: string;
  validFrom: Date;
  sourceNote: string | null;
  state: PolicyState;
}

/** Lịch chính sách chấm công, mốc muộn nhất trước, kèm bản đang áp dụng và dấu để gửi lại khi đổi. */
export async function listPolicies(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
  now: Date = new Date(),
): Promise<Page<PolicyVersion> & { current: AttendancePolicy; tag: string }> {
  const { companyId } = actor;
  await requireOn(db, actor, "period.manage", { companyId }, { type: "attendance_policy", id: companyId });
  // Dấu đọc TRƯỚC danh sách: có người đổi xen giữa thì dấu là bản cũ và lần lưu nhận 409, không ghi đè.
  const tag = await policyTag(db, companyId);
  const current = await policyAt(db, companyId, now);
  const { rows } = await db.query<PolicyDbRow>(
    "SELECT * FROM attendance_policy WHERE company_id = $1 ORDER BY valid_from DESC LIMIT $2 OFFSET $3",
    [companyId, fetchLimit(page), page.offset],
  );
  const items = rows.map((r): PolicyVersion => ({
    ...toPolicy(r),
    id: r.id,
    validFrom: r.valid_from,
    sourceNote: r.source_note,
    state: r.valid_from > now ? "upcoming" : r.id === current.id ? "current" : "past",
  }));
  return { ...toPage(items, page), current, tag };
}

/**
 * Đặt các ngưỡng từ đầu ngày `effectiveOn` (hôm nay = từ lúc này). Thêm PHIÊN BẢN mới, giữ cờ bằng chứng vị trí đang áp dụng ở mốc
 * đó; đã hẹn đúng mốc đó thì thay bản hẹn. Bản hẹn muộn hơn theo luật ở `carryForward`. `tag` khác lịch hiện tại → 409.
 */
export async function setThresholds(
  tx: Queryable,
  actor: ActorContext,
  i: { values: Thresholds; effectiveOn: string; sourceNote: string | null; tag: string },
): Promise<PolicyChange> {
  const { companyId } = actor;
  await requireOn(tx, actor, "period.manage", { companyId }, { type: "attendance_policy", id: companyId });
  await lockPolicy(tx, companyId);
  if ((await policyTag(tx, companyId)) !== i.tag)
    throw new AppError("VERSION_CONFLICT", 409, t("err.attendance.duLieuDaDoi"));
  const from = effectiveFrom(i.effectiveOn, new Date());
  await requireNoLockedFrom(tx, companyId, i.effectiveOn);
  const old = await policyAt(tx, companyId, from);
  const v = i.values;
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO attendance_policy (company_id, valid_from, clock_skew_max_sec, offline_max_age_sec, future_tolerance_sec,
       qr_ttl_sec, qr_clock_leeway_sec, duplicate_window_sec, qr_offline_review_sec, require_location_proof, source_note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (company_id, valid_from) DO UPDATE SET clock_skew_max_sec = EXCLUDED.clock_skew_max_sec,
       offline_max_age_sec = EXCLUDED.offline_max_age_sec, future_tolerance_sec = EXCLUDED.future_tolerance_sec,
       qr_ttl_sec = EXCLUDED.qr_ttl_sec, qr_clock_leeway_sec = EXCLUDED.qr_clock_leeway_sec,
       duplicate_window_sec = EXCLUDED.duplicate_window_sec, qr_offline_review_sec = EXCLUDED.qr_offline_review_sec,
       source_note = EXCLUDED.source_note
     RETURNING id`,
    [companyId, from, ...thresholdParams(v), old.requireLocationProof, i.sourceNote],
  );
  const carried = await carryForward(tx, companyId, from, old, { ...old, ...v });
  const view = (p: Thresholds) => Object.fromEntries(THRESHOLDS.map((k) => [k, p[k]]));
  await auditDecision(tx, actor, "attendance.policy.thresholds", "attendance_policy", rows[0]!.id, {
    before: view(old),
    after: { ...view(v), validFrom: from.toISOString(), carriedTo: carried.map((c) => c.id) },
    reason: i.sourceNote,
  });
  return { from, carried: carried.map((c) => c.validFrom) };
}
