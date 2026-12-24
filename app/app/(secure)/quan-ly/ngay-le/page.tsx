import type { Metadata } from "next";
import { ApiForm } from "@/app/components/api-form";
import { DataTable, Field, Pager } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { dayLabel } from "@/app/server/week";
import { listHolidays } from "@/lib/attendance/holidays";
import { canManagePeriods } from "@/lib/attendance/period-view";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("holidays.title") };

export default async function HolidaysPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess(canManagePeriods);
  const params = await searchParams;
  const page = await listHolidays(getPool(), actor, { limit: 20, offset: offsetOf(params.offset) });
  return (
    <>
      <h1>{t("holidays.title")}</h1>
      <p className="muted">{t("holidays.intro")}</p>
      <DataTable
        caption={t("holidays.title")}
        head={[t("holidays.date"), t("holidays.name"), t("holidays.action")]}
        empty={t("holidays.empty")}
      >
        {page.items.map((h) => (
          <tr key={h.holiday_date}>
            <td>{dayLabel(h.holiday_date)}</td>
            <td>{h.name}</td>
            <td>
              <ApiForm
                action="/api/app/holidays/remove"
                submit={t("holidays.remove")}
                success={t("holidays.removed")}
                values={{ holiday_date: h.holiday_date }}
                plain
                confirm={{
                  title: t("holidays.removeTitle"),
                  object: t("holidays.object", { date: dayLabel(h.holiday_date), name: h.name }),
                  consequence: t("holidays.removeConsequence"),
                  confirmLabel: t("holidays.remove"),
                  cancelLabel: t("holidays.cancel"),
                }}
              />
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager base="/app/quan-ly/ngay-le" params={params} page={page} />
      <section className="card" aria-labelledby="them-ngay-le">
        <h2 id="them-ngay-le">{t("holidays.add")}</h2>
        <ApiForm
          action="/api/app/holidays"
          submit={t("holidays.add")}
          success={t("holidays.added")}
          labelledBy="them-ngay-le"
          reset
        >
          <Field name="holiday_date" label={t("holidays.date")} type="date" required />
          <Field
            name="name"
            label={t("holidays.name")}
            hint={t("holidays.nameHint")}
            maxLength={100}
            required
          />
        </ApiForm>
      </section>
    </>
  );
}
