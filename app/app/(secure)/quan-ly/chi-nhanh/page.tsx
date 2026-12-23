import type { Metadata } from "next";
import { ApiForm } from "@/app/components/api-form";
import { DataTable, Field, Pager } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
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
  return (
    <>
      <h1>{t("org.branches")}</h1>
      <DataTable
        caption={t("org.branches")}
        head={[t("org.code"), t("org.name")]}
        empty={t("org.noBranches")}
      >
        {page.items.map((b) => (
          <tr key={b.id}>
            <td>{b.code}</td>
            <td>{b.name}</td>
          </tr>
        ))}
      </DataTable>
      <Pager base="/app/quan-ly/chi-nhanh" params={params} page={page} />
      {can(actor, "org.manage", { companyId: actor.companyId }) && (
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
