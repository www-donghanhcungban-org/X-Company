import type { Metadata } from "next";
import Link from "next/link";
import { Filters, pick } from "@/app/components/admin-parts";
import { ApiForm } from "@/app/components/api-form";
import { ContentFields, STATE_LABEL, STATE_TONE, STATUS_LABEL, TYPE_LABEL } from "@/app/components/cms-parts";
import { DataTable, Field, Pager, StatusBadge } from "@/app/components/ui";
import { canCompany } from "@/app/server/modules";
import { offsetOf, pageHref, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { getPublished, PAGE_TYPES, pathFor } from "@/lib/cms";
import { listAdminPages, PAGE_FILTERS } from "@/lib/cms/admin";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDateTime } from "@/lib/i18n/format";
import { SLUG_MAX } from "@/lib/nen/text";
import { PRIVACY_SLUG } from "@/lib/site";

export const metadata: Metadata = { title: t("content.title") };
const BASE = "/app/quan-ly/noi-dung";

export default async function ContentPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess((a) => canCompany(a, "cms.edit") || canCompany(a, "cms.approve"));
  const params = await searchParams;
  const state = pick(params.state, PAGE_FILTERS);
  const db = getPool();
  const [page, policy] = await Promise.all([
    listAdminPages(db, actor.companyId, state, { limit: 20, offset: offsetOf(params.offset) }),
    getPublished(db, actor.companyId, "page", PRIVACY_SLUG),
  ]);
  return (
    <>
      <h1>{t("content.title")}</h1>
      {!policy && <p className="warn">{t("content.privacyDefault", { slug: PRIVACY_SLUG })}</p>}
      <Filters
        items={[
          { href: BASE, label: t("manage.filter.all"), current: state === null },
          ...PAGE_FILTERS.map((s) => ({
            href: pageHref(BASE, { state: s }, 0),
            label: STATE_LABEL[s],
            current: state === s,
          })),
        ]}
      />
      <DataTable
        caption={t("content.title")}
        head={[t("content.col.title"), t("content.col.type"), t("content.col.state"), t("content.col.last")]}
        empty={t("content.empty")}
      >
        {page.items.map((p) => (
          <tr key={p.id}>
            <td>
              <Link className="module-link" href={`${BASE}/${p.id}`}>
                {p.title}
              </Link>
              <span className="muted">{pathFor(p.type, p.slug)}</span>
            </td>
            <td>{TYPE_LABEL[p.type]}</td>
            <td>
              <StatusBadge tone={STATE_TONE[p.state]}>{STATE_LABEL[p.state]}</StatusBadge>
              {p.next_publish_at && (
                <p className="muted">{t("content.nextAt", { time: formatDateTime(p.next_publish_at) })}</p>
              )}
            </td>
            <td>
              {t("content.versionStatus", { n: p.last_version, status: STATUS_LABEL[p.last_status] })}
              {p.in_review && p.last_status !== "in_review" && (
                <p className="muted">{t("content.state.in_review")}</p>
              )}
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager base={BASE} params={params} page={page} />
      {canCompany(actor, "cms.edit") && (
        <section className="card row-actions">
          <h2 id="tao">{t("content.create")}</h2>
          <ApiForm
            action="/api/app/cms/pages"
            submit={t("content.create")}
            success={t("content.created")}
            labelledBy="tao"
            reset
          >
            <Field
              name="type"
              label={t("content.field.type")}
              required
              defaultValue="page"
              options={PAGE_TYPES.map((v) => ({ value: v, label: TYPE_LABEL[v] }))}
            />
            <Field
              name="slug"
              label={t("content.field.slug")}
              hint={t("content.field.slugHint")}
              maxLength={SLUG_MAX}
              autoCapitalize="none"
              spellCheck={false}
            />
            <ContentFields />
          </ApiForm>
        </section>
      )}
    </>
  );
}
