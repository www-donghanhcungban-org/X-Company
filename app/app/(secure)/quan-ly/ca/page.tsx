import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { DataTable, Pager } from "@/app/components/ui";
import { WeekNav } from "@/app/components/week-nav";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { RestWarningList } from "@/app/server/rest-warning-list";
import { dayLabel, shiftHours, weekOf } from "@/app/server/week";
import { listShifts } from "@/lib/attendance/shifts";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDate } from "@/lib/i18n/format";

export const metadata: Metadata = { title: t("shifts.title") };
const PAGE_SIZE = 50;

export default async function ShiftsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess("shift.manage");
  const params = await searchParams;
  const week = weekOf(params.tuan);
  const page = await listShifts(
    getPool(),
    actor,
    { from: week.from, to: week.to },
    { limit: PAGE_SIZE, offset: offsetOf(params.offset) },
  );
  return (
    <>
      <h1>{t("shifts.title")}</h1>
      <p className="row">
        <Link className="btn" href="/app/quan-ly/ca/giao">
          {t("shifts.assignTitle")}
        </Link>
        <Link className="btn" href="/app/quan-ly/ca/bo">
          {t("shifts.unassignHeading")}
        </Link>
      </p>
      <WeekNav base="/app/quan-ly/ca" week={week} />
      <DataTable
        caption={t("shifts.title")}
        head={[
          t("shifts.date"),
          t("shifts.employee"),
          t("shifts.shift"),
          t("shifts.worksite"),
          t("shifts.action"),
        ]}
        empty={t("shifts.empty")}
      >
        {page.items.map((s) => (
          <tr key={s.id}>
            <td>{dayLabel(s.businessDate)}</td>
            <td>{t("shifts.employeeOption", { code: s.employeeCode, name: s.employeeName })}</td>
            <td>
              {s.shiftName}
              <br />
              <span className="muted">{shiftHours(s.start, s.end)}</span>
            </td>
            <td>{s.worksite}</td>
            <td>
              <ApiForm
                action={["/api/app/attendance/shifts", s.id, "remove"].join("/")}
                submit={t("shifts.remove")}
                success={t("shifts.removed")}
                plain
                confirm={{
                  title: t("shifts.removeTitle"),
                  object: t("shifts.removeObject", {
                    shift: s.shiftName,
                    date: formatDate(s.businessDate),
                    name: s.employeeName,
                  }),
                  consequence: t("shifts.removeConsequence"),
                  confirmLabel: t("shifts.removeConfirm"),
                  cancelLabel: t("shifts.keep"),
                }}
              />
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager base="/app/quan-ly/ca" params={params} page={page} />
      <RestWarningList
        actor={actor}
        from={week.from}
        to={week.to}
        action="shift.manage"
        base="/app/quan-ly/ca"
        params={params}
      />
    </>
  );
}
