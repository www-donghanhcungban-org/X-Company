import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { z } from "zod";
import { DataTable, Pager } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { listLedger, type LedgerEntry } from "@/lib/attendance/leave-admin";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDateTime, formatNumber } from "@/lib/i18n/format";

export const metadata: Metadata = { title: t("leaveLedger.historyTitle") };
const TYPE: Record<LedgerEntry["entryType"], string> = {
  accrual: t("leaveLedger.type.accrual"),
  taken: t("leaveLedger.type.taken"),
  adjustment: t("leaveLedger.type.adjustment"),
  reversal: t("leaveLedger.type.reversal"),
};

export default async function LeaveHistoryPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { actor } = await requirePageAccess("leave.adjust");
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) notFound();
  const query = await searchParams;
  const page = await listLedger(getPool(), actor, id, { limit: 50, offset: offsetOf(query.offset) });
  if (!page) notFound();
  return (
    <>
      <h1>{t("leaveLedger.historyTitle")}</h1>
      <p>
        <strong>{page.employeeName}</strong>
      </p>
      <p>
        <Link href="/app/quan-ly/so-phep">{t("leaveLedger.back")}</Link>
      </p>
      <DataTable
        caption={t("leaveLedger.historyTitle")}
        head={[
          t("leaveLedger.time"),
          t("leaveLedger.leaveType"),
          t("leaveLedger.entryType"),
          t("leaveLedger.minutes"),
          t("leaveLedger.reason"),
          t("leaveLedger.by"),
        ]}
        empty={t("leaveLedger.historyEmpty")}
      >
        {page.items.map((l) => (
          <tr key={l.id}>
            <td>{formatDateTime(l.createdAt)}</td>
            <td>{l.leaveType}</td>
            <td>{TYPE[l.entryType]}</td>
            <td>{formatNumber(l.minutes)}</td>
            <td>{l.reason}</td>
            <td>{l.createdBy}</td>
          </tr>
        ))}
      </DataTable>
      <Pager base={`/app/quan-ly/so-phep/${id}`} params={query} page={page} />
    </>
  );
}
