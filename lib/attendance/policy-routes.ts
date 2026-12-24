// Route chính sách có ngày hiệu lực: GET/POST /api/app/attendance/policy (ngưỡng chấm công), GET/POST /api/app/attendance/ot-policy
// (hạn mức làm thêm). Quyền `period.manage` cấp công ty, kiểm trong hàm nghiệp vụ.
import { z } from "zod";
import { getPool, withTx } from "../db/index.ts";
import { json, readJson, withActor, type GuardOptions } from "../http/index.ts";
import { t } from "../i18n/index.ts";
import { dateField } from "../nen/date-field.ts";
import { parsePage } from "../nen/pagination.ts";
import { listOtPolicies, setOtPolicy, type OtLimits } from "./ot-policy.ts";
import {
  carriedNote,
  listPolicies,
  setThresholds,
  THRESHOLD_RANGE,
  type Threshold,
  type Thresholds,
} from "./policy.ts";

const IDEMPOTENT: GuardOptions = { idempotent: true };
/** Độ dài tối đa của nguồn căn cứ. */
export const SOURCE_MAX = 500;

const intIn = (min: number, max: number) => {
  const error = t("err.attendance.soTrongKhoang", { min, max });
  return z.number({ error }).int(error).min(min, error).max(max, error);
};
const sec = (k: Threshold) => intIn(THRESHOLD_RANGE[k].min, THRESHOLD_RANGE[k].max);
/** Chỉ chặn gõ thừa số 0; trần luật ở ngày hiệu lực kiểm trong setOtPolicy. */
const otMinutes = intIn(0, 100_000);
const effectiveOn = dateField(t("err.attendance.ngayKhongHopLe"));
const tag = z
  .string({ error: t("err.shared.thieuPhienBan") })
  .regex(/^[0-9a-f]{64}$/, t("err.shared.thieuPhienBan"));
const source = z
  .string({ error: t("err.attendance.canNguonCanCu") })
  .trim()
  .min(1, t("err.attendance.canNguonCanCu"))
  .max(SOURCE_MAX, t("err.attendance.nguonQuaDai", { max: SOURCE_MAX }));

export const AttendancePolicyBody = z.strictObject({
  clock_skew_max_sec: sec("clockSkewMaxSec"),
  offline_max_age_sec: sec("offlineMaxAgeSec"),
  future_tolerance_sec: sec("futureToleranceSec"),
  qr_ttl_sec: sec("qrTtlSec"),
  qr_clock_leeway_sec: sec("qrClockLeewaySec"),
  duplicate_window_sec: sec("duplicateWindowSec"),
  qr_offline_review_sec: sec("qrOfflineReviewSec"),
  effective_on: effectiveOn,
  source_note: source.nullish(),
  /** Dấu của lịch chính sách đang hiện (GET trả `tag`); khác bản hiện tại → 409. */
  tag,
});

export const OtPolicyBody = z.strictObject({
  max_ot_day_minutes: otMinutes,
  max_total_day_minutes: otMinutes,
  max_month_minutes: otMinutes,
  max_year_minutes: otMinutes,
  effective_on: effectiveOn,
  source_note: source,
  tag,
});

const thresholdsOut = (p: Thresholds) => ({
  clock_skew_max_sec: p.clockSkewMaxSec,
  offline_max_age_sec: p.offlineMaxAgeSec,
  future_tolerance_sec: p.futureToleranceSec,
  qr_ttl_sec: p.qrTtlSec,
  qr_clock_leeway_sec: p.qrClockLeewaySec,
  duplicate_window_sec: p.duplicateWindowSec,
  qr_offline_review_sec: p.qrOfflineReviewSec,
});
const limitsOut = (p: OtLimits) => ({
  max_ot_day_minutes: p.maxOtDay,
  max_total_day_minutes: p.maxTotalDay,
  max_month_minutes: p.maxMonth,
  max_year_minutes: p.maxYear,
});

export const getAttendancePolicy = withActor(async (ctx) => {
  const p = await listPolicies(getPool(), ctx.actor, parsePage(new URL(ctx.req.url).searchParams));
  return json({
    ...p,
    current: { ...thresholdsOut(p.current), require_location_proof: p.current.requireLocationProof },
    items: p.items.map((x) => ({
      id: x.id,
      valid_from: x.validFrom.toISOString(),
      state: x.state,
      ...thresholdsOut(x),
      require_location_proof: x.requireLocationProof,
      source_note: x.sourceNote,
    })),
  });
});

export const postAttendancePolicy = withActor(async (ctx) => {
  const b = AttendancePolicyBody.parse(await readJson(ctx.req));
  const change = await withTx((tx) =>
    setThresholds(tx, ctx.actor, {
      values: {
        clockSkewMaxSec: b.clock_skew_max_sec,
        offlineMaxAgeSec: b.offline_max_age_sec,
        futureToleranceSec: b.future_tolerance_sec,
        qrTtlSec: b.qr_ttl_sec,
        qrClockLeewaySec: b.qr_clock_leeway_sec,
        duplicateWindowSec: b.duplicate_window_sec,
        qrOfflineReviewSec: b.qr_offline_review_sec,
      },
      effectiveOn: b.effective_on,
      sourceNote: b.source_note ?? null,
      tag: b.tag,
    }),
  );
  return json({ valid_from: change.from.toISOString(), carried_note: carriedNote(change) });
}, IDEMPOTENT);

export const getOtPolicy = withActor(async (ctx) => {
  const p = await listOtPolicies(getPool(), ctx.actor, parsePage(new URL(ctx.req.url).searchParams));
  return json({
    limit: p.limit,
    offset: p.offset,
    next_offset: p.next_offset,
    tag: p.tag,
    current: limitsOut(p.current),
    ceiling: limitsOut(p.ceiling),
    earliest_on: p.earliestOn,
    items: p.items.map((x) => ({
      id: x.id,
      valid_from: x.validFrom,
      state: x.state,
      ...limitsOut(x),
      source_note: x.sourceNote,
    })),
  });
});

export const postOtPolicy = withActor(async (ctx) => {
  const b = OtPolicyBody.parse(await readJson(ctx.req));
  const id = await withTx((tx) =>
    setOtPolicy(tx, ctx.actor, {
      limits: {
        maxOtDay: b.max_ot_day_minutes,
        maxTotalDay: b.max_total_day_minutes,
        maxMonth: b.max_month_minutes,
        maxYear: b.max_year_minutes,
      },
      effectiveOn: b.effective_on,
      sourceNote: b.source_note,
      tag: b.tag,
    }),
  );
  return json({ id }, 201);
}, IDEMPOTENT);
