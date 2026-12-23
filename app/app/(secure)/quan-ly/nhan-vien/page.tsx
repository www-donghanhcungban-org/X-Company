import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { DataTable, Field, Pager, StatusBadge } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { EMPTY } from "@/lib/i18n/format";
import { departmentOptions, listEmployees } from "@/lib/org/directory";
import { PlacementFields } from "./placement-fields";

export const metadata: Metadata = { title: t("employee.title") };

export default async function EmployeesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess("employee.manage");
  const params = await searchParams;
  const db = getPool();
  const [page, departments] = await Promise.all([
    listEmployees(db, actor, { limit: 50, offset: offsetOf(params.offset) }),
    departmentOptions(db, actor, "employee.manage"),
  ]);
  return (
    <>
      <h1>{t("employee.title")}</h1>
      <DataTable
        caption={t("employee.title")}
        head={[
          t("employee.code"),
          t("employee.fullName"),
          t("employee.department"),
          t("employee.jobTitle"),
          t("employee.account"),
        ]}
        empty={t("employee.empty")}
      >
        {page.items.map((e) => (
          <tr key={e.id}>
            <td>{e.code}</td>
            <td>
              <Link href={`/app/quan-ly/nhan-vien/${e.id}`}>{e.full_name}</Link>
            </td>
            <td>{e.department_name ?? EMPTY}</td>
            <td>{e.title ?? EMPTY}</td>
            <td>
              <StatusBadge tone={e.user_id === null ? "warn" : "ok"}>
                {e.user_id === null ? t("employee.noAccount") : t("employee.hasAccount")}
              </StatusBadge>
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager base="/app/quan-ly/nhan-vien" params={params} page={page} />
      <section className="card">
        <h2 id="tao">{t("employee.create")}</h2>
        {departments.length === 0 ? (
          <p className="muted">{t("employee.needDepartment")}</p>
        ) : (
          <ApiForm
            action="/api/app/org/employees"
            submit={t("employee.create")}
            success={t("employee.created")}
            labelledBy="tao"
            reset
          >
            <Field name="code" label={t("employee.code")} required maxLength={50} />
            <Field name="full_name" label={t("employee.fullName")} required maxLength={200} />
            <Field name="work_email" label={t("employee.workEmail")} type="email" maxLength={254} />
            <Field name="phone" label={t("employee.phone")} type="tel" maxLength={30} />
            <Field name="hired_on" label={t("employee.hiredOn")} type="date" required />
            <PlacementFields departments={departments} />
          </ApiForm>
        )}
      </section>
    </>
  );
}
