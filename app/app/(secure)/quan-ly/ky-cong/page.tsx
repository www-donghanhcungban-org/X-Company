import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { DataTable, Field, Pager, StatusBadge } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { PERIOD_STATUS } from "@/app/server/period-labels";
import { requirePageAccess } from "@/app/server/session";
import {
  canManagePeriods,
  canReviewPeriods,
  canViewPeriods,
  listPeriods,
} from "@/lib/attendance/period-view";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDate } from "@/lib/i18n/format";

export const metadata: Metadata = { title: t("period.title") };
const BASE = "/app/quan-ly/ky-cong";

export default async function PeriodsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess(canViewPeriods);
  const params = await searchParams;
  const manage = canManagePeriods(actor);
  const page = await listPeriods(getPool(), actor, { limit: 20, offset: offsetOf(params.offset) });
  return (
    <>
      <h1>{t("period.title")}</h1>
      <DataTable
        caption={t("period.title")}
        head={[t("period.code"), t("period.range"), t("period.statusLabel")]}
        empty={
          manage
            ? t("period.empty")
            : canReviewPeriods(actor)
              ? t("period.emptyReview")
              : t("period.emptyLocked")
        }
      >
        {page.items.map((p) => (
          <tr key={p.id}>
            <td>
              <Link className="module-link" href={`${BASE}/${p.id}`} prefetch={false}>
                {p.code}
              </Link>
            </td>
            <td>
              {t("period.rangeValue", { start: formatDate(p.start_date), end: formatDate(p.end_date) })}
            </td>
            <td>
              <StatusBadge tone={p.status === "locked" ? "ok" : "warn"}>
                {PERIOD_STATUS[p.status]}
              </StatusBadge>
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager base={BASE} params={params} page={page} />
      {manage && (
        <section className="card" aria-labelledby="mo-ky">
          <h2 id="mo-ky">{t("period.create")}</h2>
          <ApiForm
            action="/api/app/periods"
            submit={t("period.create")}
            success={t("period.created")}
            labelledBy="mo-ky"
            reset
          >
            <Field name="code" label={t("period.code")} hint={t("period.codeHint")} required maxLength={50} />
            <Field name="start_date" label={t("period.start")} type="date" required />
            <Field name="end_date" label={t("period.end")} type="date" required />
          </ApiForm>
        </section>
      )}
    </>
  );
}
