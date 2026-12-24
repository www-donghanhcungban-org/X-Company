import type { Metadata } from "next";
import Link from "next/link";
import { ActiveBadge } from "@/app/components/admin-parts";
import { ApiForm } from "@/app/components/api-form";
import { DataTable, Field, Pager } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { EMPTY } from "@/lib/i18n/format";
import { branchOptions, departmentOptions, listDepartments } from "@/lib/org/directory";

export const metadata: Metadata = { title: t("org.departments") };

export default async function DepartmentsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess("org.manage");
  const params = await searchParams;
  const db = getPool();
  const page = await listDepartments(db, actor, { limit: 20, offset: offsetOf(params.offset) });
  const [branches, parents] = await Promise.all([
    branchOptions(db, actor),
    departmentOptions(db, actor, "org.manage"),
  ]);
  return (
    <>
      <h1>{t("org.departments")}</h1>
      <DataTable
        caption={t("org.departments")}
        head={[t("org.code"), t("org.name"), t("org.branch"), t("org.parent"), t("org.status")]}
        empty={t("org.noDepartments")}
      >
        {page.items.map((d) => (
          <tr key={d.id}>
            <td>{d.code}</td>
            <td>
              <Link href={`/app/quan-ly/phong-ban/${d.id}`}>{d.name}</Link>
            </td>
            <td>{d.branch_name}</td>
            <td>{d.parent_name ?? EMPTY}</td>
            <td>
              <ActiveBadge active={d.active} />
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager base="/app/quan-ly/phong-ban" params={params} page={page} />
      <section className="card">
        <h2 id="tao">{t("org.createDepartment")}</h2>
        <ApiForm
          action="/api/app/org/departments"
          submit={t("org.createDepartment")}
          success={t("org.departmentCreated")}
          labelledBy="tao"
          reset
        >
          <Field name="code" label={t("org.code")} required maxLength={50} />
          <Field name="name" label={t("org.name")} required maxLength={200} />
          <Field
            name="parent_id"
            label={t("org.parent")}
            hint={t("org.parentHint")}
            options={[
              { value: "", label: t("org.noParent") },
              ...parents.map((d) => ({ value: d.id, label: `${d.code} · ${d.name}` })),
            ]}
          />
          <Field
            name="branch_id"
            label={t("org.branch")}
            hint={t("org.branchHint")}
            options={[
              { value: "", label: t("org.sameAsParent") },
              ...branches.map((b) => ({ value: b.id, label: `${b.code} · ${b.name}` })),
            ]}
          />
        </ApiForm>
      </section>
    </>
  );
}
