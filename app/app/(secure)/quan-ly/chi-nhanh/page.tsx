import type { Metadata } from "next";
import { ActiveBadge, EditLink } from "@/app/components/admin-parts";
import { ApiForm } from "@/app/components/api-form";
import { DataTable, Field, Pager } from "@/app/components/ui";
import { offsetOf, pageHref, textParam, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { can } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { listBranches } from "@/lib/org/directory";

export const metadata: Metadata = { title: t("org.branches") };

export default async function BranchesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess("org.manage");
  const params = await searchParams;
  const page = await listBranches(getPool(), actor, { limit: 20, offset: offsetOf(params.offset) });
  const companyWide = can(actor, "org.manage", { companyId: actor.companyId });
  const editing = companyWide ? page.items.find((b) => b.id === textParam(params.sua)) : undefined;
  return (
    <>
      <h1>{t("org.branches")}</h1>
      <DataTable
        caption={t("org.branches")}
        head={[t("org.code"), t("org.name"), t("org.status"), ...(companyWide ? [t("org.action")] : [])]}
        empty={t("org.noBranches")}
      >
        {page.items.map((b) => (
          <tr key={b.id}>
            <td>{b.code}</td>
            <td>{b.name}</td>
            <td>
              <ActiveBadge active={b.active} />
            </td>
            {companyWide && (
              <td>
                <EditLink
                  href={pageHref("/app/quan-ly/chi-nhanh", { ...params, sua: b.id }, page.offset)}
                  name={b.name}
                />
              </td>
            )}
          </tr>
        ))}
      </DataTable>
      <Pager base="/app/quan-ly/chi-nhanh" params={params} page={page} />
      {editing && (
        <section className="card" aria-labelledby="sua">
          <h2 id="sua">{t("org.edit", { name: editing.name })}</h2>
          <ApiForm
            key={editing.id}
            action={`/api/app/org/branches/${editing.id}/update`}
            submit={t("org.save")}
            success={t("org.saved")}
            values={{ version: editing.version }}
            version={editing.version}
            labelledBy="sua"
          >
            <Field name="name" label={t("org.name")} required maxLength={200} defaultValue={editing.name} />
            <Field
              name="active"
              label={t("org.activeField")}
              hint={t("org.activeBranchHint")}
              type="checkbox"
              defaultChecked={editing.active}
            />
          </ApiForm>
        </section>
      )}
      {companyWide && (
        <section className="card">
          <h2 id="tao">{t("org.createBranch")}</h2>
          <ApiForm
            action="/api/app/org/branches"
            submit={t("org.createBranch")}
            success={t("org.branchCreated")}
            labelledBy="tao"
            reset
          >
            <Field name="code" label={t("org.code")} required maxLength={50} />
            <Field name="name" label={t("org.name")} required maxLength={200} />
          </ApiForm>
        </section>
      )}
    </>
  );
}
