import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { Field } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { Levels, PolicyHistory, type Level } from "@/app/server/policy-parts";
import { requirePageAccess } from "@/app/server/session";
import { canManagePeriods } from "@/lib/attendance/period-view";
import {
  listPolicies,
  THRESHOLD_RANGE,
  THRESHOLDS,
  type Threshold,
  type Thresholds,
} from "@/lib/attendance/policy";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDateTime, formatNumber } from "@/lib/i18n/format";
import { localDate } from "@/lib/nen/time";

export const metadata: Metadata = { title: t("attendancePolicy.title") };
const BASE = "/app/quan-ly/chinh-sach-cong";
/** Ngưỡng → tên trường API và nhãn. */
const FIELD: Record<Threshold, { name: string; label: string }> = {
  clockSkewMaxSec: { name: "clock_skew_max_sec", label: t("attendancePolicy.clockSkew") },
  offlineMaxAgeSec: { name: "offline_max_age_sec", label: t("attendancePolicy.offlineAge") },
  futureToleranceSec: { name: "future_tolerance_sec", label: t("attendancePolicy.future") },
  qrTtlSec: { name: "qr_ttl_sec", label: t("attendancePolicy.qrTtl") },
  qrClockLeewaySec: { name: "qr_clock_leeway_sec", label: t("attendancePolicy.qrLeeway") },
  duplicateWindowSec: { name: "duplicate_window_sec", label: t("attendancePolicy.duplicate") },
  qrOfflineReviewSec: { name: "qr_offline_review_sec", label: t("attendancePolicy.qrOffline") },
};
const levels = (p: Thresholds): Level[] =>
  THRESHOLDS.map((k) => [FIELD[k].label, t("policy.seconds", { n: formatNumber(p[k]) })]);

export default async function AttendancePolicyPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const { actor } = await requirePageAccess(canManagePeriods);
  const params = await searchParams;
  const page = await listPolicies(getPool(), actor, { limit: 20, offset: offsetOf(params.offset) });
  return (
    <>
      <h1>{t("attendancePolicy.title")}</h1>
      <p>{t("attendancePolicy.intro")}</p>
      <section className="card" aria-labelledby="dang-dung">
        <h2 id="dang-dung">{t("policy.now")}</h2>
        <Levels items={levels(page.current)} />
        <p>
          <Link href="/app/quan-ly/diem-qr">{t("attendancePolicy.proofLink")}</Link>
        </p>
      </section>
      <h2 id="dat">{t("policy.change")}</h2>
      <ApiForm
        action="/api/app/attendance/policy"
        submit={t("policy.save")}
        success={t("policy.saved")}
        note="carried_note"
        labelledBy="dat"
        values={{ tag: page.tag }}
        confirm={{
          title: t("policy.confirmTitle"),
          object: t("attendancePolicy.title"),
          consequence: t("attendancePolicy.consequence"),
          confirmLabel: t("policy.save"),
          cancelLabel: t("policy.confirmCancel"),
        }}
      >
        {THRESHOLDS.map((k) => {
          const { min, max } = THRESHOLD_RANGE[k];
          return (
            <Field
              key={k}
              name={FIELD[k].name}
              label={FIELD[k].label}
              hint={t("policy.secondsRange", { min: formatNumber(min), max: formatNumber(max) })}
              type="number"
              min={min}
              max={max}
              defaultValue={page.current[k]}
              required
            />
          );
        })}
        <Field
          name="effective_on"
          label={t("policy.effectiveOn")}
          hint={t("attendancePolicy.effectiveHint")}
          type="date"
          min={localDate(new Date())}
          required
        />
        <Field
          name="source_note"
          label={t("policy.source")}
          hint={t("policy.sourceHint")}
          rows={2}
          maxLength={500}
        />
      </ApiForm>
      <PolicyHistory
        base={BASE}
        params={params}
        page={{
          ...page,
          items: page.items.map((v) => ({
            id: v.id,
            from: formatDateTime(v.validFrom),
            levels: levels(v),
            source: v.sourceNote,
            state: v.state,
          })),
        }}
      />
    </>
  );
}
