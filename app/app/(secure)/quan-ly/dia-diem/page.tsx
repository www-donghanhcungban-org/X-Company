import type { Metadata } from "next";
import { ApiForm } from "@/app/components/api-form";
import { DataTable, Field, Pager, StatusBadge } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { can } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { EMPTY, formatNumber } from "@/lib/i18n/format";
import { branchOptions, listWorksites } from "@/lib/org/directory";

export const metadata: Metadata = { title: t("org.worksites") };

export default async function WorksitesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess("org.manage");
  const params = await searchParams;
  const db = getPool();
  const [page, branches] = await Promise.all([
    listWorksites(db, actor, { limit: 20, offset: offsetOf(params.offset) }),
    branchOptions(db, actor),
  ]);
  const companyWide = can(actor, "org.manage", { companyId: actor.companyId });
  return (
    <>
      <h1>{t("org.worksites")}</h1>
      <DataTable
        caption={t("org.worksites")}
        head={[
          t("org.code"),
          t("org.name"),
          t("org.branch"),
          t("org.address"),
          t("org.radius"),
          t("org.status"),
        ]}
        empty={t("org.noWorksites")}
      >
        {page.items.map((w) => (
          <tr key={w.id}>
            <td>{w.code}</td>
            <td>{w.name}</td>
            <td>{w.branch_name ?? EMPTY}</td>
            <td>{w.address ?? EMPTY}</td>
            <td>{w.has_location ? formatNumber(w.radius_m) : t("org.noLocation")}</td>
            <td>
              <StatusBadge tone={w.active ? "ok" : "warn"}>
                {w.active ? t("org.active") : t("org.inactive")}
              </StatusBadge>
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager base="/app/quan-ly/dia-diem" params={params} page={page} />
      {(companyWide || branches.length > 0) && (
        <section className="card">
          <h2 id="tao">{t("org.createWorksite")}</h2>
          <ApiForm
            action="/api/app/org/worksites"
            submit={t("org.createWorksite")}
            success={t("org.worksiteCreated")}
            labelledBy="tao"
            reset
          >
            <Field name="code" label={t("org.code")} required maxLength={50} />
            <Field name="name" label={t("org.name")} required maxLength={200} />
            <Field
              name="branch_id"
              label={t("org.branch")}
              required={!companyWide}
              options={[
                { value: "", label: companyWide ? t("org.wholeCompany") : t("org.choose") },
                ...branches.map((b) => ({ value: b.id, label: `${b.code} · ${b.name}` })),
              ]}
            />
            <Field name="address" label={t("org.address")} maxLength={500} />
            <Field
              name="lat"
              label={t("org.lat")}
              hint={t("org.latHint")}
              inputMode="decimal"
              maxLength={20}
            />
            <Field
              name="lng"
              label={t("org.lng")}
              hint={t("org.lngHint")}
              inputMode="decimal"
              maxLength={20}
            />
            <Field name="radius_m" label={t("org.radius")} type="number" min={1} max={100000} />
          </ApiForm>
        </section>
      )}
    </>
  );
}
