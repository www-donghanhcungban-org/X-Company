import type { Metadata } from "next";
import { WeekNav } from "@/app/components/week-nav";
import { DataTable } from "@/app/components/ui";
import type { SearchParams } from "@/app/server/page-params";
import { requireSession } from "@/app/server/session";
import { dayLabel, shiftHours, weekOf } from "@/app/server/week";
import { listShifts } from "@/lib/attendance/shifts";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { MAX_PAGE } from "@/lib/nen/pagination";

export const metadata: Metadata = { title: t("shifts.myTitle") };

export default async function MyShiftsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requireSession();
  const week = weekOf((await searchParams).tuan);
  const items = actor.employeeId
    ? (
        await listShifts(
          getPool(),
          actor,
          { from: week.from, to: week.to, employeeId: actor.employeeId },
          MAX_PAGE,
        )
      ).items
    : [];
  return (
    <>
      <h1>{t("shifts.myTitle")}</h1>
      <WeekNav base="/app/ca-cua-toi" week={week} />
      <DataTable
        caption={t("shifts.myTitle")}
        head={[t("shifts.date"), t("shifts.shift"), t("shifts.hours"), t("shifts.worksite")]}
        empty={t("shifts.myEmpty")}
      >
        {items.map((s) => (
          <tr key={s.id}>
            <td>{dayLabel(s.businessDate)}</td>
            <td>{s.shiftName}</td>
            <td>{shiftHours(s.start, s.end)}</td>
            <td>{s.worksite}</td>
          </tr>
        ))}
      </DataTable>
    </>
  );
}
