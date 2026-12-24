import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { NewTaskForm } from "@/app/components/new-task-form";
import { ObjectComments, ObjectDocuments } from "@/app/components/task-parts";
import { TaskView, TaskViewNav, viewOf } from "@/app/components/task-views";
import { DataTable, Field, Pager, StatusBadge } from "@/app/components/ui";
import {
  Facts,
  personOption,
  PROJECT_STATUS,
  PROJECT_STATUS_OPTIONS,
  ProjectNav,
  TaskStatusBadge,
} from "@/app/components/work-ui";
import { idParam, orNotFound } from "@/app/server/load";
import { canCompany } from "@/app/server/modules";
import { isUuid, offsetOf, textParam, type SearchParams } from "@/app/server/page-params";
import { requireSession } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { listComments, objectAccess } from "@/lib/files";
import { documentVersions, listDocuments } from "@/lib/files/documents";
import { t } from "@/lib/i18n";
import { EMPTY, formatDate, formatNumber } from "@/lib/i18n/format";
import { inquiryOfProject } from "@/lib/inquiry/convert";
import { localDate } from "@/lib/nen/time";
import { projectProgress } from "@/lib/work/progress";
import {
  listMembers,
  listPeople,
  listProjectTasks,
  listWorkPackages,
  projectDetail,
} from "@/lib/work/project-read";

export const metadata: Metadata = { title: t("projects.detailTitle") };

const pct = (v: number | null) => (v === null ? EMPTY : t("projects.pct", { value: formatNumber(v) }));

export default async function ProjectPage({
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
  const view = viewOf(query);
  const docId = textParam(query["tai-lieu"]);
  const [progress, tasks, packages, comments, docs, versions, object, inquiry] = await Promise.all([
    projectProgress(pool, id, localDate(new Date())),
    view === null ? listProjectTasks(pool, actor, id, { limit: 20, offset: offsetOf(query.offset) }) : null,
    listWorkPackages(pool, actor, id),
    listComments(pool, actor, "project", id, { limit: 50, offset: offsetOf(query.comments) }),
    listDocuments(pool, actor, "project", id, { limit: 10, offset: offsetOf(query.documents) }),
    isUuid(docId)
      ? orNotFound(
          documentVersions(pool, actor, "project", id, docId, {
            limit: 20,
            offset: offsetOf(query.versions),
          }),
        )
      : null,
    objectAccess(pool, actor, "project", id),
    canCompany(actor, "inquiry.manage") ? inquiryOfProject(pool, actor.companyId, id) : null,
  ]);
  const manage = project.access.canManage;
  const heirs = project.canReplaceManager
    ? await listPeople(pool, actor, null, { limit: 200, offset: offsetOf(query.nguoi) })
    : null;
  const members = manage ? (await listMembers(pool, actor, id)).items.filter((m) => m.active) : [];
  const wpName = new Map(packages.map((w) => [w.id, w.name]));
  const share = (ratio: number) => pct(Number((ratio * 100).toFixed(1)));
  const managers = [
    { value: project.managerEmployeeId, label: project.managerName },
    ...members.filter((m) => m.id !== project.managerEmployeeId).map(personOption),
  ];
  return (
    <>
      <h1>{project.name}</h1>
      <ProjectNav id={id} current="overview" />
      <Facts
        items={[
          [t("projects.code"), project.code],
          [t("projects.statusLabel"), PROJECT_STATUS[project.status]],
          [t("projects.manager"), project.managerName],
          [t("projects.start"), formatDate(project.startDate)],
          [t("projects.due"), formatDate(project.dueDate)],
        ]}
      />
      {inquiry && (
        <p>
          {t("projects.sourceInquiry")}{" "}
          <Link href={`/app/quan-ly/lien-he/${inquiry.id}`}>{inquiry.code}</Link>
        </p>
      )}
      {heirs && (
        <section className="card" aria-labelledby="doi-quan-ly">
          <h2 id="doi-quan-ly">{t("projects.replace.heading")}</h2>
          <p>{t("projects.replace.intro", { name: project.managerName })}</p>
          <ApiForm
            action={`/api/app/projects/${id}/manager`}
            submit={t("projects.replace.submit")}
            success={t("projects.replace.done")}
            values={{ version: project.version }}
            labelledBy="doi-quan-ly"
          >
            <Field
              name="manager_employee_id"
              label={t("projects.replace.manager")}
              required
              options={[{ value: "", label: t("org.choose") }, ...heirs.items.map(personOption)]}
            />
            <Field name="reason" label={t("projects.reason")} required maxLength={1000} />
          </ApiForm>
          <Pager
            base={`/app/du-an/${id}`}
            params={query}
            page={heirs}
            name="nguoi"
            label={t("projects.replace.pager")}
          />
        </section>
      )}
      <section className="card" aria-labelledby="tien-do">
        <h2 id="tien-do">{t("projects.progress.heading")}</h2>
        <p className="muted">
          {progress.baselineVersion === null
            ? t("projects.progress.noBaseline")
            : t("projects.progress.baseline", { version: progress.baselineVersion })}
        </p>
        <Facts
          items={[
            [t("projects.progress.planned"), pct(progress.plannedPct)],
            [t("projects.progress.reported"), pct(progress.reportedPct)],
            [t("projects.progress.accepted"), pct(progress.acceptedPct)],
          ]}
        />
        {progress.tasksOutside > 0 && (
          <p className="warn">
            {t("projects.progress.outside", { count: formatNumber(progress.tasksOutside) })}
          </p>
        )}
        {progress.leaves.length > 0 && (
          <DataTable
            caption={t("projects.progress.byPackage")}
            head={[
              t("projects.workPackage"),
              t("projects.weight"),
              t("projects.progress.planned"),
              t("projects.progress.reported"),
              t("projects.progress.accepted"),
            ]}
            empty=""
          >
            {progress.leaves.map((l) => (
              <tr key={l.workPackageId}>
                <td>{wpName.get(l.workPackageId) ?? EMPTY}</td>
                <td>{formatNumber(l.weight)}</td>
                <td>{share(l.planned)}</td>
                <td>{share(l.reported)}</td>
                <td>{share(l.accepted)}</td>
              </tr>
            ))}
          </DataTable>
        )}
      </section>
      <section className="card" aria-labelledby="viec">
        <h2 id="viec">{t("projects.tasks.heading")}</h2>
        <TaskViewNav base={`/app/du-an/${id}`} hash="#viec" current={view} />
        {tasks === null ? (
          <TaskView
            base={`/app/du-an/${id}`}
            hash="#viec"
            params={query}
            actor={actor}
            set={{ projectId: id }}
          />
        ) : (
          <>
            <DataTable
              caption={t("projects.tasks.heading")}
              head={[
                t("projects.tasks.title"),
                t("projects.tasks.responsible"),
                t("projects.due"),
                t("projects.statusLabel"),
                t("projects.tasks.reported"),
              ]}
              empty={t("projects.tasks.empty")}
            >
              {tasks.items.map((task) => (
                <tr key={task.id}>
                  <td>
                    <Link href={`/app/tasks/${task.id}`}>{task.title}</Link>
                  </td>
                  <td>
                    {task.responsible_name}
                    {task.on_leave && (
                      <>
                        <br />
                        <StatusBadge tone="warn">{t("projects.tasks.onLeave")}</StatusBadge>
                      </>
                    )}
                  </td>
                  <td>{formatDate(task.due_date)}</td>
                  <td>
                    <TaskStatusBadge status={task.status} />
                  </td>
                  <td>{pct(task.reported_pct)}</td>
                </tr>
              ))}
            </DataTable>
            <Pager base={`/app/du-an/${id}`} params={query} page={tasks} />
          </>
        )}
      </section>
      <ObjectDocuments
        type="project"
        id={id}
        base={`/app/du-an/${id}`}
        params={query}
        docs={docs}
        history={versions}
        canAttach={object.canWrite}
      />
      <ObjectComments type="project" id={id} base={`/app/du-an/${id}`} params={query} comments={comments} />
      {manage && project.status !== "closed" && (
        <section className="card" aria-labelledby="tao-viec">
          <h2 id="tao-viec">{t("projects.newTask.heading")}</h2>
          <p className="muted">{t("projects.newTask.membersOnly")}</p>
          <NewTaskForm projectId={id} packages={packages} members={members} labelledBy="tao-viec" />
        </section>
      )}
      {manage && (
        <section className="card" aria-labelledby="sua">
          <h2 id="sua">{t("projects.edit.heading")}</h2>
          <ApiForm
            action={`/api/app/projects/${id}/update`}
            submit={t("projects.edit.submit")}
            success={t("projects.edit.done")}
            values={{ version: project.version }}
            labelledBy="sua"
          >
            <Field
              name="name"
              label={t("projects.name")}
              required
              maxLength={200}
              defaultValue={project.name}
            />
            <Field
              name="manager_employee_id"
              label={t("projects.manager")}
              hint={t("projects.edit.managerHint")}
              required
              options={managers}
              defaultValue={project.managerEmployeeId}
            />
            <Field
              name="start_date"
              label={t("projects.start")}
              type="date"
              defaultValue={project.startDate ?? undefined}
            />
            <Field
              name="due_date"
              label={t("projects.due")}
              type="date"
              defaultValue={project.dueDate ?? undefined}
            />
            <Field
              name="status"
              label={t("projects.statusLabel")}
              hint={t("projects.edit.statusHint")}
              required
              options={PROJECT_STATUS_OPTIONS}
              defaultValue={project.status}
            />
            <Field name="reason" label={t("projects.reason")} required maxLength={1000} />
          </ApiForm>
        </section>
      )}
    </>
  );
}
