import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { EmptyState, Field, Pager } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { shiftWorksites } from "@/lib/attendance/shifts";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { RangeFields, rangeOptions } from "../range-fields";

export const metadata: Metadata = { title: t("shifts.assignTitle") };

export default async function AssignShiftsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess("shift.manage");
  const params = await searchParams;
  const [{ templates, employees }, worksites] = await Promise.all([
    rangeOptions(actor, offsetOf(params.offset), true),
    shiftWorksites(getPool(), actor.companyId),
  ]);
  return (
    <>
      <h1 id="giao">{t("shifts.assignHeading")}</h1>
      <p>
        <Link href="/app/quan-ly/ca">{t("shifts.back")}</Link>
      </p>
      {templates.length === 0 || employees.items.length === 0 ? (
        <EmptyState>{templates.length === 0 ? t("shifts.noTemplates") : t("shifts.noEmployees")}</EmptyState>
      ) : (
        <ApiForm
          action="/api/app/attendance/shifts"
          submit={t("shifts.assign")}
          success={t("shifts.assigned")}
          reveal="rest_note"
          labelledBy="giao"
        >
          <RangeFields templates={templates} employees={employees.items} />
          <Field
            name="worksite_id"
            label={t("shifts.worksite")}
            options={[
              { value: "", label: t("shifts.noWorksite") },
              ...worksites.map((w) => ({ value: w.id, label: w.name })),
            ]}
          />
        </ApiForm>
      )}
      <Pager base="/app/quan-ly/ca/giao" params={params} page={employees} />
    </>
  );
}
