import type { Metadata } from "next";
import { ApiForm } from "@/app/components/api-form";
import { DataTable, Field, Pager, StatusBadge } from "@/app/components/ui";
import { PeoplePager, personOption, ProjectNav } from "@/app/components/work-ui";
import { idParam, orNotFound } from "@/app/server/load";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requireSession } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { MAX_PAGE } from "@/lib/nen/pagination";
import { listPeople, listMembers, projectDetail } from "@/lib/work/project-read";

export const metadata: Metadata = { title: t("projects.members.title") };

export default async function MembersPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { actor } = await requireSession();
  const id = idParam((await params).id);
  const query = await searchParams;
  const pool = getPool();
  const project = await orNotFound(projectDetail(pool, actor, id));
  const manage = project.access.canManage;
  const page = await listMembers(pool, actor, id, { limit: 50, offset: offsetOf(query.offset) });
  const people = manage
    ? await listPeople(pool, actor, id, { ...MAX_PAGE, offset: offsetOf(query.people) })
    : null;
  const base = `/app/du-an/${id}/thanh-vien`;
  return (
    <>
      <h1>{t("projects.members.heading", { project: project.name })}</h1>
      <ProjectNav id={id} current="members" />
      <DataTable
        caption={t("projects.members.title")}
        head={[t("projects.members.name"), t("projects.members.role"), t("projects.members.actions")]}
        empty={t("projects.members.empty")}
      >
        {page.items.map((m) => (
          <tr key={m.id}>
            <td>
              {m.name}
              <br />
              <span className="muted">{m.code}</span>
            </td>
            <td>
              {m.id === project.managerEmployeeId ? t("projects.manager") : t("projects.members.member")}
              {!m.active && (
                <>
                  <br />
                  <StatusBadge tone="warn">{t("projects.members.left")}</StatusBadge>
                </>
              )}
            </td>
            <td>
              {manage && m.id !== project.managerEmployeeId && (
                <ApiForm
                  action={`/api/app/projects/${id}/members/${m.id}/remove`}
                  submit={t("projects.members.remove")}
                  success={t("projects.members.removed")}
                  plain
                  confirm={{
                    title: t("projects.members.removeTitle"),
                    object: m.name,
                    consequence: t("projects.members.removeConsequence"),
                    confirmLabel: t("projects.members.removeConfirm"),
                  }}
                />
              )}
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager base={base} params={query} page={page} />
      {people && (
        <section className="card" aria-labelledby="them">
          <h2 id="them">{t("projects.members.add")}</h2>
          <PeoplePager base={base} params={query} page={people} />
          {people.items.length === 0 ? (
            <p className="muted">{t("projects.people.empty")}</p>
          ) : (
            <ApiForm
              key={people.offset}
              action={`/api/app/projects/${id}/members`}
              submit={t("projects.members.addSubmit")}
              success={t("projects.members.added")}
              labelledBy="them"
              reset
            >
              <Field
                name="employee_id"
                label={t("projects.members.name")}
                required
                options={people.items.map(personOption)}
              />
            </ApiForm>
          )}
        </section>
      )}
    </>
  );
}
