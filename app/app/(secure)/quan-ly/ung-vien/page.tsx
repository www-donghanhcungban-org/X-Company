import type { Metadata } from "next";
import Link from "next/link";
import { APPLICATION_LABEL, Filters, pick } from "@/app/components/admin-parts";
import { DataTable, Pager, StatusBadge } from "@/app/components/ui";
import { canCompany } from "@/app/server/modules";
import { offsetOf, pageHref, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDateTime } from "@/lib/i18n/format";
import { APPLICATION_STATUSES, listApplicationRows } from "@/lib/inquiry/inbox";

export const metadata: Metadata = { title: t("candidates.title") };
const BASE = "/app/quan-ly/ung-vien";

export default async function CandidatesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess((a) => canCompany(a, "application.read"));
  const params = await searchParams;
  const status = pick(params.status, APPLICATION_STATUSES) ?? undefined;
  const page = await listApplicationRows(
    getPool(),
    actor.companyId,
    { status },
    { limit: 20, offset: offsetOf(params.offset) },
  );
  return (
    <>
      <h1>{t("candidates.title")}</h1>
      <Filters
        items={[
          { href: BASE, label: t("manage.filter.all"), current: status === undefined },
          ...APPLICATION_STATUSES.map((s) => ({
            href: pageHref(BASE, { status: s }, 0),
            label: APPLICATION_LABEL[s],
            current: status === s,
          })),
        ]}
      />
      <DataTable
        caption={t("candidates.title")}
        head={[t("inbox.col.code"), t("candidates.who"), t("inbox.col.status"), t("candidates.receivedAt")]}
        empty={t("candidates.empty")}
      >
        {page.items.map((a) => (
          <tr key={a.id}>
            <td>
              <Link className="module-link" href={`${BASE}/${a.id}`}>
                {a.code}
              </Link>
            </td>
            <td>
              {a.name} {a.suspected_spam && <StatusBadge tone="warn">{t("inbox.spam")}</StatusBadge>}
            </td>
            <td>{APPLICATION_LABEL[a.status]}</td>
            <td>{formatDateTime(a.created_at)}</td>
          </tr>
        ))}
      </DataTable>
      <Pager base={BASE} params={params} page={page} />
    </>
  );
}
