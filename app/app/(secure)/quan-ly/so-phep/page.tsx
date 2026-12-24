import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { DataTable, EmptyState, Field, Pager } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { listBalances, listLeaveTypes } from "@/lib/attendance/leave-admin";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDate, formatNumber } from "@/lib/i18n/format";
import { MAX_PAGE } from "@/lib/nen/pagination";
import { localDate } from "@/lib/nen/time";

export const metadata: Metadata = { title: t("leaveLedger.title") };
const PAGE_SIZE = 50;
const hours = (minutes: number) => t("leaveLedger.hours", { hours: formatNumber(minutes / 60) });

export default async function LeaveLedgerPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess("leave.adjust");
  const params = await searchParams;
  const pool = getPool();
  const types = (await listLeaveTypes(pool, actor.companyId, MAX_PAGE)).items.filter(
    (x) => x.requiresBalance,
  );
  const type = types.find((x) => x.id === params.loai) ?? types[0];
  if (!type)
    return (
      <>
        <h1>{t("leaveLedger.title")}</h1>
        <EmptyState>{t("leaveLedger.noTypes")}</EmptyState>
      </>
    );
  const page = await listBalances(pool, actor, type.id, localDate(new Date()), {
    limit: PAGE_SIZE,
    offset: offsetOf(params.offset),
  });
  return (
    <>
      <h1>{t("leaveLedger.title")}</h1>
      <nav aria-label={t("leaveLedger.typeNav")} className="row row-actions">
        {types.map((x) => (
          <Link
            key={x.id}
            className="btn"
            href={`/app/quan-ly/so-phep?loai=${x.id}`}
            aria-current={x.id === type.id ? "true" : undefined}
          >
            {x.name}
          </Link>
        ))}
      </nav>
      <h2>{t("leaveLedger.balances", { type: type.name })}</h2>
      <DataTable
        caption={t("leaveLedger.balances", { type: type.name })}
        head={[
          t("leaveLedger.employee"),
          t("leaveLedger.balance"),
          t("leaveLedger.pending"),
          t("leaveLedger.action"),
        ]}
        empty={t("leaveLedger.empty")}
      >
        {page.items.map((e) => (
          <tr key={e.employeeId}>
            <td>
              {t("shifts.employeeOption", { code: e.code, name: e.fullName })}
              {e.terminatedOn !== null && (
                <p className="muted">{t("employee.terminatedLine", { date: formatDate(e.terminatedOn) })}</p>
              )}
            </td>
            <td>{hours(e.balance)}</td>
            <td>{hours(e.pending)}</td>
            <td>
              <Link
                href={`/app/quan-ly/so-phep/${e.employeeId}`}
                aria-label={t("leaveLedger.historyFor", { name: e.fullName })}
              >
                {t("leaveLedger.history")}
              </Link>
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager base="/app/quan-ly/so-phep" params={params} page={page} />
      {page.items.length > 0 && (
        <>
          <h2 id="ghi">{t("leaveLedger.post")}</h2>
          <ApiForm
            key={type.id}
            action="/api/app/leave-ledger"
            submit={t("leaveLedger.submit")}
            success={t("leaveLedger.posted")}
            labelledBy="ghi"
            values={{ leave_type_id: type.id }}
            reset
            confirm={{
              title: t("leaveLedger.confirmTitle"),
              object: t("leaveLedger.confirmObject", { type: type.name }),
              consequence: t("leaveLedger.confirmConsequence"),
              confirmLabel: t("leaveLedger.submit"),
              cancelLabel: t("leaveLedger.confirmCancel"),
            }}
          >
            <Field
              name="entry_type"
              label={t("leaveLedger.entryType")}
              options={[
                { value: "accrual", label: t("leaveLedger.type.accrual") },
                { value: "adjustment", label: t("leaveLedger.type.adjustment") },
              ]}
              required
            />
            <Field
              name="minutes"
              label={t("leaveLedger.minutes")}
              hint={t("leaveLedger.minutesHint")}
              type="number"
              required
            />
            <Field name="reason" label={t("leaveLedger.reason")} rows={2} maxLength={500} required />
            <Field
              name="employee_ids"
              label={t("shifts.employees")}
              type="checkbox"
              options={page.items.map((e) => ({
                value: e.employeeId,
                label:
                  t("shifts.employeeOption", { code: e.code, name: e.fullName }) +
                  (e.terminatedOn === null
                    ? ""
                    : ` — ${t("employee.terminatedLine", { date: formatDate(e.terminatedOn) })}`),
              }))}
              required
            />
          </ApiForm>
        </>
      )}
    </>
  );
}
