import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { TaskView, TaskViewNav, viewOf } from "@/app/components/task-views";
import { DataTable, Field, Pager, StatusBadge } from "@/app/components/ui";
import {
  Facts,
  noneOption,
  personOption,
  PRIORITY_OPTIONS,
  PROJECT_STATUS,
  PROJECT_STATUS_OPTIONS,
  ProjectNav,
  TaskStatusBadge,
} from "@/app/components/work-ui";
import { idParam, orNotFound } from "@/app/server/load";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requireSession } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { EMPTY, formatDate, formatNumber } from "@/lib/i18n/format";
import { localDate } from "@/lib/nen/time";
import { projectProgress } from "@/lib/work/progress";
import { listMembers, listProjectTasks, listWorkPackages, projectDetail } from "@/lib/work/project-read";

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
  const [progress, tasks, packages] = await Promise.all([
    projectProgress(pool, id, localDate(new Date())),
    view === null ? listProjectTasks(pool, actor, id, { limit: 20, offset: offsetOf(query.offset) }) : null,
    listWorkPackages(pool, actor, id),
  ]);
  const manage = project.access.canManage;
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
      {manage && project.status !== "closed" && (
        <section className="card" aria-labelledby="tao-viec">
          <h2 id="tao-viec">{t("projects.newTask.heading")}</h2>
          <p className="muted">{t("projects.newTask.membersOnly")}</p>
          <ApiForm
            action="/api/app/tasks"
            submit={t("projects.newTask.submit")}
            success={t("projects.newTask.done")}
            values={{ project_id: id }}
            labelledBy="tao-viec"
            reset
          >
            <Field name="title" label={t("tasks.field.title")} required maxLength={300} />
            <Field name="description" label={t("tasks.field.description")} rows={3} maxLength={5000} />
            <Field
              name="work_package_id"
              label={t("projects.workPackage")}
              options={[
                noneOption(),
                ...packages.filter((w) => w.leaf).map((w) => ({ value: w.id, label: w.name })),
              ]}
            />
            <Field
              name="responsible_employee_id"
              label={t("tasks.field.responsible")}
              required
              options={members.map(personOption)}
            />
            <Field
              name="reviewer_employee_id"
              label={t("tasks.field.reviewer")}
              hint={t("tasks.field.reviewerHint")}
              options={[noneOption(), ...members.map(personOption)]}
            />
            <Field name="due_date" label={t("projects.due")} type="date" />
            <Field
              name="priority"
              label={t("tasks.field.priority")}
              kind="int"
              options={PRIORITY_OPTIONS}
              defaultValue="2"
            />
            <Field name="estimate_minutes" label={t("tasks.field.estimate")} type="number" min={1} />
            <Field
              name="requires_acceptance"
              label={t("tasks.field.requiresAcceptance")}
              type="checkbox"
              defaultChecked
            />
            <Field
              name="acceptance_criteria"
              label={t("tasks.field.criteria")}
              hint={t("tasks.field.criteriaHint")}
              rows={3}
              maxLength={5000}
            />
            <Field name="evidence_required" label={t("tasks.field.evidenceRequired")} type="checkbox" />
          </ApiForm>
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
