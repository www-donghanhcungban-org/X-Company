import type { Metadata } from "next";
import Link from "next/link";
import { ERROR_SOURCE_LABEL, Filters, pick } from "@/app/components/admin-parts";
import { DataTable, Pager } from "@/app/components/ui";
import { canCompany } from "@/app/server/modules";
import { offsetOf, pageHref, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { ERROR_SOURCES, listErrorGroups, RELEASE_RE } from "@/lib/errors";
import { t } from "@/lib/i18n";
import { formatDateTime, formatNumber } from "@/lib/i18n/format";
import { fetchLimit, toPage } from "@/lib/nen/pagination";

export const metadata: Metadata = { title: t("errorsAdmin.title") };
const BASE = "/app/quan-ly/loi";

export default async function ErrorsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  await requirePageAccess((a) => canCompany(a, "errors.read"));
  const params = await searchParams;
  const source = pick(params.source, ERROR_SOURCES) ?? undefined;
  const release =
    typeof params.release === "string" && RELEASE_RE.test(params.release) ? params.release : undefined;
  const req = { limit: 20, offset: offsetOf(params.offset) };
  const page = toPage(await listErrorGroups(getPool(), { source, release }, req, fetchLimit(req)), req);
  return (
    <>
      <h1>{t("errorsAdmin.title")}</h1>
      <Filters
        items={[
          {
            href: pageHref(BASE, { release }, 0),
            label: t("manage.filter.all"),
            current: source === undefined,
          },
          ...ERROR_SOURCES.map((s) => ({
            href: pageHref(BASE, { source: s, release }, 0),
            label: ERROR_SOURCE_LABEL[s],
            current: source === s,
          })),
        ]}
      />
      {release && (
        <p>
          {t("errorsAdmin.filterRelease", { release })}{" "}
          <Link href={pageHref(BASE, { source }, 0)}>{t("manage.filter.all")}</Link>
        </p>
      )}
      <DataTable
        caption={t("errorsAdmin.title")}
        head={[
          t("errorsAdmin.col.error"),
          t("errorsAdmin.col.source"),
          t("errorsAdmin.col.release"),
          t("errorsAdmin.col.count"),
          t("errorsAdmin.col.last"),
        ]}
        empty={t("errorsAdmin.empty")}
      >
        {page.items.map((g) => (
          <tr key={g.id}>
            <td>
              <Link className="module-link" href={`${BASE}/${g.id}`}>
                {g.error_type}
              </Link>
              <span className="muted prewrap">{g.message.slice(0, 160)}</span>
            </td>
            <td>{ERROR_SOURCE_LABEL[g.source]}</td>
            <td>{g.release}</td>
            <td>{formatNumber(g.occurrence_count)}</td>
            <td>{formatDateTime(g.last_seen_at)}</td>
          </tr>
        ))}
      </DataTable>
      <Pager base={BASE} params={params} page={page} />
    </>
  );
}
