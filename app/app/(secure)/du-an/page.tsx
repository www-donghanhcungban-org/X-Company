import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { DataTable, Field, Pager, StatusBadge } from "@/app/components/ui";
import { PeoplePager, personOption, PROJECT_STATUS } from "@/app/components/work-ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requireSession } from "@/app/server/session";
import { can } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDate, formatNumber } from "@/lib/i18n/format";
import { MAX_PAGE } from "@/lib/nen/pagination";
import { listPeople, listProjects } from "@/lib/work/project-read";

export const metadata: Metadata = { title: t("projects.title") };

/** Mọi nhân viên mở được trang; danh sách chỉ có dự án họ tham gia, quản lý hoặc được cấp quyền đọc. */
export default async function ProjectsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requireSession();
  const params = await searchParams;
  const pool = getPool();
  const page = await listProjects(pool, actor, { limit: 20, offset: offsetOf(params.offset) });
  const canCreate = can(actor, "project.create", { companyId: actor.companyId });
  const people = canCreate
    ? await listPeople(pool, actor, null, { ...MAX_PAGE, offset: offsetOf(params.people) })
    : null;
  return (
    <>
      <h1>{t("projects.title")}</h1>
      <DataTable
        caption={t("projects.title")}
        head={[
          t("projects.name"),
          t("projects.manager"),
          t("projects.due"),
          t("projects.statusLabel"),
          t("projects.openTasks"),
        ]}
        empty={t("projects.empty")}
      >
        {page.items.map((p) => (
          <tr key={p.id}>
            <td>
              <Link href={`/app/du-an/${p.id}`}>{p.name}</Link>
              <br />
              <span className="muted">{p.code}</span>
            </td>
            <td>{p.manager_name}</td>
            <td>{formatDate(p.due_date)}</td>
            <td>
              <StatusBadge tone={p.status === "active" ? "ok" : undefined}>
                {PROJECT_STATUS[p.status]}
              </StatusBadge>
            </td>
            <td>{formatNumber(p.open_tasks)}</td>
          </tr>
        ))}
      </DataTable>
      <Pager base="/app/du-an" params={params} page={page} />
      {people && (
        <section className="card" aria-labelledby="tao">
          <h2 id="tao">{t("projects.create.heading")}</h2>
          <PeoplePager base="/app/du-an" params={params} page={people} />
          {people.items.length === 0 ? (
            <p className="muted">{t("projects.people.empty")}</p>
          ) : (
            <ApiForm
              key={people.offset}
              action="/api/app/projects"
              submit={t("projects.create.submit")}
              success={t("projects.create.done")}
              labelledBy="tao"
              reset
            >
              <Field
                name="code"
                label={t("projects.code")}
                hint={t("projects.codeHint")}
                required
                maxLength={30}
              />
              <Field name="name" label={t("projects.name")} required maxLength={200} />
              <Field
                name="manager_employee_id"
                label={t("projects.manager")}
                required
                options={people.items.map(personOption)}
              />
              <Field name="start_date" label={t("projects.start")} type="date" />
              <Field name="due_date" label={t("projects.due")} type="date" />
            </ApiForm>
          )}
        </section>
      )}
    </>
  );
}
