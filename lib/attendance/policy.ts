// Chính sách chấm công có hiệu lực tại thời điểm (D-007). Không có bản ghi → mặc định ⚙ của SPEC.
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { BUSINESS_TZ, localDate } from "../nen/time.ts";
import { hoursToSeconds } from "../nen/units.ts";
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

export async function policyAt(db: Queryable, companyId: string, at: Date): Promise<AttendancePolicy> {
  const { rows } = await db.query<{
    id: string;
    clock_skew_max_sec: number;
    offline_max_age_sec: number;
    future_tolerance_sec: number;
    qr_ttl_sec: number;
    qr_clock_leeway_sec: number;
    duplicate_window_sec: number;
    qr_offline_review_sec: number;
    require_location_proof: boolean;
  }>(
    "SELECT * FROM attendance_policy WHERE company_id = $1 AND valid_from <= $2 ORDER BY valid_from DESC LIMIT 1",
    [companyId, at],
  );
  const r = rows[0];
  if (!r) return DEFAULT_POLICY;
  return {
    id: r.id,
    clockSkewMaxSec: r.clock_skew_max_sec,
    offlineMaxAgeSec: r.offline_max_age_sec,
    futureToleranceSec: r.future_tolerance_sec,
    qrTtlSec: r.qr_ttl_sec,
    qrClockLeewaySec: r.qr_clock_leeway_sec,
    duplicateWindowSec: r.duplicate_window_sec,
    qrOfflineReviewSec: r.qr_offline_review_sec,
    requireLocationProof: r.require_location_proof,
  };
}

/**
 * Bật/tắt "cần bằng chứng vị trí" từ đầu ngày `date` (giờ Việt Nam; hôm nay = từ lúc này). Tạo PHIÊN BẢN chính sách mới chép các
 * ngưỡng đang áp dụng ở mốc đó; bản đã có hiệu lực không bị sửa (sự kiện đã chấm trỏ tới nó). Bản hẹn cho tương lai cùng mốc
 * thì đổi được — đó là cách huỷ lịch. Trả mốc hiệu lực.
 */
export async function setLocationProof(
  tx: Queryable,
  actor: ActorContext,
  required: boolean,
  date: string,
  now: Date = new Date(),
): Promise<Date> {
  const { companyId } = actor;
  const object = { type: "attendance_policy", id: companyId };
  await requireOn(tx, actor, "period.manage", { companyId }, object);
  const today = localDate(now);
  if (date < today) throw new AppError("VALIDATION", 422, t("err.attendance.ngayHieuLucDaQua"));
  const from = date === today ? now : zonedToUtc(date, "00:00", BUSINESS_TZ);
  const p = await policyAt(tx, companyId, from);
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO attendance_policy (company_id, valid_from, clock_skew_max_sec, offline_max_age_sec, future_tolerance_sec,
       qr_ttl_sec, qr_clock_leeway_sec, duplicate_window_sec, qr_offline_review_sec, require_location_proof)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (company_id, valid_from) DO UPDATE SET require_location_proof = EXCLUDED.require_location_proof
     RETURNING id`,
    [
      companyId,
      from,
      p.clockSkewMaxSec,
      p.offlineMaxAgeSec,
      p.futureToleranceSec,
      p.qrTtlSec,
      p.qrClockLeewaySec,
      p.duplicateWindowSec,
      p.qrOfflineReviewSec,
      required,
    ],
  );
  await auditDecision(tx, actor, "attendance.policy.location_proof", "attendance_policy", rows[0]!.id, {
    before: { required: p.requireLocationProof },
    after: { required, validFrom: from.toISOString() },
  });
  return from;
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
