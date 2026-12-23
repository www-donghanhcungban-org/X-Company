// Hạn mức làm thêm giờ của công ty (F-005): đọc lịch và đặt theo ngày hiệu lực, kèm nguồn căn cứ. Công ty chỉ đặt được bằng hoặc
// CHẶT hơn trần luật ở `labor-rules.ts`. Hạn mức xét theo ngày nghiệp vụ nên hiệu lực sớm nhất là ngày mai: hôm nay đang chạy theo
// bản hiện hành.
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { localDate } from "../nen/time.ts";
import { addDays } from "./compute.ts";
import { otDayCapMinutes, rulesAt } from "./labor-rules.ts";
import { otPolicyAt, type OtPolicy } from "./ot.ts";
import { requireNoLockedFrom, type PolicyState } from "./policy.ts";
import { auditDecision, requireOn } from "./scope.ts";

export { otPolicyAt };
export type OtLimits = Omit<OtPolicy, "id">;

/** Trần luật ở ngày `date` (năm: 300 giờ chỉ khi cờ ngành bật). */
export function otCeiling(date: string): OtLimits {
  const r = rulesAt(date);
  return {
    maxOtDay: otDayCapMinutes(r, 0),
    maxTotalDay: r.totalMaxMinutesDay,
    maxMonth: r.otMaxMinutesMonth,
    maxYear: r.sectorYearCapAllowed ? r.otMaxMinutesYearSector : r.otMaxMinutesYear,
  };
}

export interface OtPolicyVersion extends OtLimits {
  id: string;
  validFrom: string;
  sourceNote: string;
  state: PolicyState;
}

/** Dấu của toàn bộ lịch hạn mức (cùng cách với chính sách chấm công). */
async function otTag(db: Queryable, companyId: string): Promise<string> {
  const { rows } = await db.query<{ tag: string }>(
    `SELECT encode(sha256(convert_to(COALESCE(string_agg(p::text, '|' ORDER BY p.valid_from), ''), 'UTF8')), 'hex') AS tag
     FROM ot_policy p WHERE p.company_id = $1`,
    [companyId],
  );
  return rows[0]!.tag;
}

const requireManage = (db: Queryable, actor: ActorContext) =>
  requireOn(
    db,
    actor,
    "period.manage",
    { companyId: actor.companyId },
    { type: "ot_policy", id: actor.companyId },
  );

/** Lịch hạn mức, mốc muộn nhất trước, kèm bản đang áp dụng, trần luật, tổng ngày thấp nhất và ngày hiệu lực sớm nhất đặt được. */
export async function listOtPolicies(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
  today: string = localDate(new Date()),
): Promise<
  Page<OtPolicyVersion> & {
    current: OtPolicy;
    ceiling: OtLimits;
    minTotalDay: number;
    earliestOn: string;
    tag: string;
  }
> {
  await requireManage(db, actor);
  const tag = await otTag(db, actor.companyId); // đọc trước danh sách, lý do ở listPolicies
  const current = await otPolicyAt(db, actor.companyId, today);
  const { rows } = await db.query<{
    id: string;
    valid_from: string;
    max_ot_day_minutes: number;
    max_total_day_minutes: number;
    max_month_minutes: number;
    max_year_minutes: number;
    source_note: string;
  }>(
    `SELECT id, valid_from, max_ot_day_minutes, max_total_day_minutes, max_month_minutes, max_year_minutes, source_note
     FROM ot_policy WHERE company_id = $1 ORDER BY valid_from DESC LIMIT $2 OFFSET $3`,
    [actor.companyId, fetchLimit(page), page.offset],
  );
  const items = rows.map((r): OtPolicyVersion => ({
    id: r.id,
    validFrom: r.valid_from,
    maxOtDay: r.max_ot_day_minutes,
    maxTotalDay: r.max_total_day_minutes,
    maxMonth: r.max_month_minutes,
    maxYear: r.max_year_minutes,
    sourceNote: r.source_note,
    state: r.valid_from > today ? "upcoming" : r.id === current.id ? "current" : "past",
  }));
  const earliestOn = addDays(today, 1);
  return {
    ...toPage(items, page),
    current,
    ceiling: otCeiling(earliestOn),
    minTotalDay: rulesAt(earliestOn).normalMinutesDay,
    earliestOn,
    tag,
  };
}

/**
 * Đặt hạn mức từ ngày `effectiveOn` (từ ngày mai): thêm phiên bản mới; đã hẹn đúng ngày đó thì thay bản hẹn. Đơn đã duyệt không xét
 * lại; đơn còn chờ xét theo hạn mức có hiệu lực ở ngày làm thêm, vào lúc duyệt. `tag` khác lịch hiện tại → 409.
 */
export async function setOtPolicy(
  tx: Queryable,
  actor: ActorContext,
  i: { limits: OtLimits; effectiveOn: string; sourceNote: string; tag: string },
): Promise<string> {
  const { companyId } = actor;
  const v = i.limits;
  await requireManage(tx, actor);
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('ot-policy:' || $1, 0))", [companyId]);
  if ((await otTag(tx, companyId)) !== i.tag)
    throw new AppError("VERSION_CONFLICT", 409, t("err.attendance.duLieuDaDoi"));
  if (i.effectiveOn <= localDate(new Date()))
    throw new AppError("VALIDATION", 422, t("err.attendance.otHieuLucTuNgayMai"));
  const cap = otCeiling(i.effectiveOn);
  if (
    v.maxOtDay > cap.maxOtDay ||
    v.maxTotalDay > cap.maxTotalDay ||
    v.maxMonth > cap.maxMonth ||
    v.maxYear > cap.maxYear
  )
    throw new AppError(
      "OT_POLICY_OVER_LAW",
      422,
      t("err.attendance.otVuotTranLuat", {
        day: cap.maxOtDay,
        total: cap.maxTotalDay,
        month: cap.maxMonth,
        year: cap.maxYear,
      }),
    );
  // Tổng ngày dưới một ngày làm bình thường thì mọi đơn đều bị từ chối vì chính ca được giao, không phải vì làm thêm.
  const min = rulesAt(i.effectiveOn).normalMinutesDay;
  if (v.maxTotalDay < min)
    throw new AppError("VALIDATION", 422, t("err.attendance.otTongNgayQuaThap", { min }));
  await requireNoLockedFrom(tx, companyId, i.effectiveOn);
  const before = await otPolicyAt(tx, companyId, i.effectiveOn);
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO ot_policy (company_id, valid_from, max_ot_day_minutes, max_total_day_minutes, max_month_minutes, max_year_minutes,
       source_note) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (company_id, valid_from) DO UPDATE SET max_ot_day_minutes = EXCLUDED.max_ot_day_minutes,
       max_total_day_minutes = EXCLUDED.max_total_day_minutes, max_month_minutes = EXCLUDED.max_month_minutes,
       max_year_minutes = EXCLUDED.max_year_minutes, source_note = EXCLUDED.source_note
     RETURNING id`,
    [companyId, i.effectiveOn, v.maxOtDay, v.maxTotalDay, v.maxMonth, v.maxYear, i.sourceNote],
  );
  const id = rows[0]!.id;
  await auditDecision(tx, actor, "ot.policy", "ot_policy", id, {
    before,
    after: { ...v, validFrom: i.effectiveOn },
    reason: i.sourceNote,
  });
  return id;
}
