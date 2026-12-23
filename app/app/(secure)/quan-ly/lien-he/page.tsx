import type { Metadata } from "next";
import Link from "next/link";
import { Filters, pick } from "@/app/components/admin-parts";
import { DataTable, Pager, StatusBadge } from "@/app/components/ui";
import { canCompany } from "@/app/server/modules";
import { offsetOf, pageHref, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDateTime } from "@/lib/i18n/format";
import { inquiryStatusLabel } from "@/lib/inquiry";
import { INQUIRY_STATUSES, listInquiryRows, userNames } from "@/lib/inquiry/inbox";

export const metadata: Metadata = { title: t("inbox.title") };
const BASE = "/app/quan-ly/lien-he";

export default async function InboxPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess((a) => canCompany(a, "inquiry.manage"));
  const params = await searchParams;
  const status = pick(params.status, INQUIRY_STATUSES) ?? undefined;
  const mine = pick(params.mine, ["1"]) !== null;
  const db = getPool();
  const page = await listInquiryRows(
    db,
    actor.companyId,
    { status, assigneeUserId: mine ? actor.userId : undefined },
    { limit: 20, offset: offsetOf(params.offset) },
  );
  const names = await userNames(
    db,
    actor.companyId,
    page.items.map((i) => i.assignee_user_id),
  );
  const now = new Date();
  return (
    <>
      <h1>{t("inbox.title")}</h1>
      <p>
        <Link href={`${BASE}/phan-cong`}>{t("inbox.routes")}</Link>
      </p>
      <Filters
        items={[
          { href: BASE, label: t("manage.filter.all"), current: status === undefined && !mine },
          { href: pageHref(BASE, { mine: "1" }, 0), label: t("inbox.mine"), current: mine },
          ...INQUIRY_STATUSES.map((s) => ({
            href: pageHref(BASE, { status: s }, 0),
            label: inquiryStatusLabel(s),
            current: status === s && !mine,
          })),
        ]}
      />
      <DataTable
        caption={t("inbox.title")}
        head={[
          t("inbox.col.code"),
          t("inbox.col.who"),
          t("inbox.col.status"),
          t("inbox.col.assignee"),
          t("inbox.col.due"),
        ]}
        empty={t("inbox.empty")}
      >
        {page.items.map((i) => {
          const late = i.due_at < now && i.status !== "closed" && i.status !== "processing_stopped";
          return (
            <tr key={i.id}>
              <td>
                <Link className="module-link" href={`${BASE}/${i.id}`}>
                  {i.code}
                </Link>
              </td>
              <td>
                {i.name} {i.suspected_spam && <StatusBadge tone="warn">{t("inbox.spam")}</StatusBadge>}
              </td>
              <td>{inquiryStatusLabel(i.status)}</td>
              <td>{names.get(i.assignee_user_id ?? "") ?? t("inbox.unassigned")}</td>
              <td>
                {formatDateTime(i.due_at)}{" "}
                {late && <StatusBadge tone="err">{t("inbox.overdue")}</StatusBadge>}
              </td>
            </tr>
          );
        })}
      </DataTable>
      <Pager base={BASE} params={params} page={page} />
    </>
  );
}
