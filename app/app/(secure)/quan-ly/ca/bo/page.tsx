import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { EmptyState, Pager } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { t } from "@/lib/i18n";
import { RangeFields, rangeOptions } from "../range-fields";

export const metadata: Metadata = { title: t("shifts.unassignHeading") };

export default async function UnassignShiftsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess("shift.manage");
  const params = await searchParams;
  const { templates, employees } = await rangeOptions(actor, offsetOf(params.offset), false);
  return (
    <>
      <h1 id="bo">{t("shifts.unassignHeading")}</h1>
      <p className="muted">{t("shifts.unassignIntro")}</p>
      <p>
        <Link href="/app/quan-ly/ca">{t("shifts.back")}</Link>
      </p>
      {templates.length === 0 || employees.items.length === 0 ? (
        <EmptyState>{templates.length === 0 ? t("shifts.noTemplates") : t("shifts.noEmployees")}</EmptyState>
      ) : (
        <ApiForm
          action="/api/app/attendance/shifts/remove"
          submit={t("shifts.unassign")}
          success={t("shifts.unassigned")}
          labelledBy="bo"
          confirm={{
            title: t("shifts.unassignTitle"),
            object: t("shifts.unassignObject"),
            consequence: t("shifts.removeConsequence"),
            confirmLabel: t("shifts.unassign"),
            cancelLabel: t("shifts.keep"),
          }}
        >
          <RangeFields templates={templates} employees={employees.items} />
        </ApiForm>
      )}
      <Pager base="/app/quan-ly/ca/bo" params={params} page={employees} />
    </>
  );
}
