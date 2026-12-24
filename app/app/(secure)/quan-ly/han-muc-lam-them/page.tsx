import type { Metadata } from "next";
import { ApiForm } from "@/app/components/api-form";
import { Field } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { Levels, PolicyHistory, type Level } from "@/app/server/policy-parts";
import { requirePageAccess } from "@/app/server/session";
import { listOtPolicies, type OtLimits } from "@/lib/attendance/ot-policy";
import { canManagePeriods } from "@/lib/attendance/period-view";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDate, formatNumber } from "@/lib/i18n/format";

export const metadata: Metadata = { title: t("otPolicy.title") };
const BASE = "/app/quan-ly/han-muc-lam-them";
const FIELD: readonly { key: keyof OtLimits; name: string; label: string }[] = [
  { key: "maxOtDay", name: "max_ot_day_minutes", label: t("otPolicy.day") },
  { key: "maxTotalDay", name: "max_total_day_minutes", label: t("otPolicy.totalDay") },
  { key: "maxMonth", name: "max_month_minutes", label: t("otPolicy.month") },
  { key: "maxYear", name: "max_year_minutes", label: t("otPolicy.year") },
];
const levels = (p: OtLimits): Level[] =>
  FIELD.map((f) => [f.label, t("policy.minutes", { n: formatNumber(p[f.key]) })]);

export default async function OtPolicyPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess(canManagePeriods);
  const params = await searchParams;
  const page = await listOtPolicies(getPool(), actor, { limit: 20, offset: offsetOf(params.offset) });
  return (
    <>
      <h1>{t("otPolicy.title")}</h1>
      <p>{t("otPolicy.intro")}</p>
      <section className="card" aria-labelledby="dang-dung">
        <h2 id="dang-dung">{t("policy.now")}</h2>
        <Levels items={levels(page.current)} />
      </section>
      <h2 id="dat">{t("policy.change")}</h2>
      <ApiForm
        action="/api/app/attendance/ot-policy"
        submit={t("policy.save")}
        success={t("policy.saved")}
        labelledBy="dat"
        values={{ tag: page.tag }}
        confirm={{
          title: t("policy.confirmTitle"),
          object: t("otPolicy.title"),
          consequence: t("otPolicy.consequence"),
          confirmLabel: t("policy.save"),
          cancelLabel: t("policy.confirmCancel"),
        }}
      >
        {FIELD.map((f) => {
          const min = f.key === "maxTotalDay" ? page.minTotalDay : 0;
          const max = page.ceiling[f.key];
          const p = { min: formatNumber(min), max: formatNumber(max) };
          return (
            <Field
              key={f.key}
              name={f.name}
              label={f.label}
              hint={min > 0 ? t("otPolicy.rangeHint", p) : t("otPolicy.maxHint", { max: p.max })}
              type="number"
              min={min}
              max={max}
              defaultValue={page.current[f.key]}
              required
            />
          );
        })}
        <Field
          name="effective_on"
          label={t("policy.effectiveOn")}
          hint={t("otPolicy.effectiveHint")}
          type="date"
          min={page.earliestOn}
          required
        />
        <Field
          name="source_note"
          label={t("policy.source")}
          hint={t("policy.sourceHint")}
          rows={2}
          maxLength={500}
          required
        />
      </ApiForm>
      <PolicyHistory
        base={BASE}
        params={params}
        page={{
          ...page,
          items: page.items.map((v) => ({
            id: v.id,
            from: formatDate(v.validFrom),
            levels: levels(v),
            source: v.sourceNote,
            state: v.state,
          })),
        }}
      />
    </>
  );
}
