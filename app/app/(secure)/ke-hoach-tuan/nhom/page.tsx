import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { NewTaskForm } from "@/app/components/new-task-form";
import { AvailabilityList, CutNote, LoadLine, PlanTaskItem } from "@/app/components/plan-parts";
import { FEEDBACK_KIND } from "@/app/components/task-parts";
import { EmptyState, Field, Pager, StatusBadge } from "@/app/components/ui";
import { WeekNav } from "@/app/components/week-nav";
import { personOption } from "@/app/components/work-ui";
import { orNotFound } from "@/app/server/load";
import { isUuid, offsetOf, textParam, type SearchParams } from "@/app/server/page-params";
import { requireSession } from "@/app/server/session";
import { weekOf } from "@/app/server/week";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { EMPTY, formatDate, formatDateTime } from "@/lib/i18n/format";
import { localDate } from "@/lib/nen/time";
import { listMembers, listWorkPackages, type PersonRow } from "@/lib/work/project-read";
import { teamWeek, type PlanTask } from "@/lib/work/week-plan";

export const metadata: Metadata = { title: t("weekPlan.teamTitle") };

const BASE = "/app/ke-hoach-tuan/nhom";
/** Số dự án hiện để lọc và giao việc; dự án khác mở từ trang dự án. */
const PROJECTS_SHOWN = 50;

/** Giao lại, đặt hạn, đầu ra của một việc: đúng API sửa việc, nên có lịch sử, kiểm phiên bản và báo người liên quan. */
function AssignForm({ task, people }: { task: PlanTask; people: readonly PersonRow[] }) {
  const options = people.map(personOption);
  // Người đang được giao có thể đã nghỉ việc: vẫn phải hiện để biểu mẫu không lặng lẽ đổi người.
  if (!options.some((o) => o.value === task.responsible_employee_id))
    options.unshift({ value: task.responsible_employee_id, label: task.responsible_name });
  return (
    <details>
      <summary className="module-link">{t("weekPlan.assign")}</summary>
      <ApiForm
        action={`/api/app/tasks/${task.id}/update`}
        submit={t("weekPlan.assignSubmit")}
        success={t("weekPlan.assignDone")}
        values={{ version: task.version }}
        labelledBy={`viec-${task.id}`}
      >
        <Field
          name="responsible_employee_id"
          label={t("tasks.field.responsible")}
          hint={task.status === "awaiting_acceptance" ? t("tasks.edit.reassignHint") : undefined}
          required
          options={options}
          defaultValue={task.responsible_employee_id}
        />
        <Field
          name="due_date"
          label={t("projects.due")}
          type="date"
          defaultValue={task.due_date ?? undefined}
        />
        <Field
          name="acceptance_criteria"
          label={t("weekPlan.output")}
          required={task.requires_acceptance}
          rows={3}
          maxLength={5000}
          defaultValue={task.acceptance_criteria ?? undefined}
        />
        <Field
          name="reason"
          label={t("projects.reason")}
          hint={t("tasks.edit.reasonHint")}
          required
          maxLength={1000}
        />
      </ApiForm>
    </details>
  );
}

export default async function TeamWeekPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requireSession();
  const params = await searchParams;
  const pool = getPool();
  const week = weekOf(params.tuan);
  const wanted = textParam(params["du-an"]);
  const projectId = isUuid(wanted) ? wanted : null;
  const plan = await orNotFound(
    teamWeek(pool, actor, week, {
      projectId,
      backlog: { limit: 20, offset: offsetOf(params.backlog) },
      people: { limit: 20, offset: offsetOf(params.people) },
    }),
  );
  const today = localDate(new Date());
  const target = plan.project?.can_manage ? plan.project : null;
  const [members, packages] = target
    ? await Promise.all([listMembers(pool, actor, target.id), listWorkPackages(pool, actor, target.id)])
    : [null, []];
  return (
    <>
      <h1>{t("weekPlan.teamTitle")}</h1>
      <WeekNav base={BASE} week={week} keep={projectId === null ? {} : { "du-an": projectId }} />
      {plan.project && (
        <p>
          {t("weekPlan.filtered", { project: plan.project.name })}{" "}
          <Link className="btn" href={`${BASE}?tuan=${week.from}`}>
            {t("weekPlan.clearFilter")}
          </Link>
        </p>
      )}
      <section className="card" aria-labelledby="moc">
        <h2 id="moc">{t("weekPlan.milestones")}</h2>
        <CutNote page={plan.milestones} />
        {plan.milestones.items.length === 0 ? (
          <EmptyState>{t("weekPlan.milestonesEmpty")}</EmptyState>
        ) : (
          <ul className="list" aria-labelledby="moc">
            {plan.milestones.items.map((m) => (
              <li key={m.id}>
                <strong className="pre">{m.name}</strong>{" "}
                {m.due_date < today && <StatusBadge tone="err">{t("weekPlan.late")}</StatusBadge>}
                <br />
                <span className="muted">
                  <Link href={`/app/du-an/${m.project_id}/ke-hoach`}>{m.project_name}</Link> ·{" "}
                  {t("tasks.due", { date: formatDate(m.due_date) })}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      {plan.managed.length > 0 && (
        <section className="card" aria-labelledby="phan-hoi">
          <h2 id="phan-hoi">{t("weekPlan.feedback")}</h2>
          <p className="muted">{t("weekPlan.feedbackHint")}</p>
          <CutNote page={plan.feedback} />
          {plan.feedback.items.length === 0 ? (
            <EmptyState>{t("weekPlan.feedbackEmpty")}</EmptyState>
          ) : (
            <ul className="list" aria-labelledby="phan-hoi">
              {plan.feedback.items.map((f) => (
                <li key={f.id}>
                  <Link className="module-link pre" href={`/app/tasks/${f.task_id}`}>
                    {f.task_title}
                  </Link>
                  <StatusBadge tone="warn">{FEEDBACK_KIND[f.kind]}</StatusBadge>{" "}
                  <span className="muted">
                    {f.project_name} ·{" "}
                    {t("tasks.evidence.by", { name: f.by ?? EMPTY, time: formatDateTime(f.at) })}
                  </span>
                  <p className="pre">{f.reason}</p>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      <section className="card" aria-labelledby="ton">
        <h2 id="ton">{t("weekPlan.backlog")}</h2>
        <p className="muted">{t("weekPlan.backlogHint")}</p>
        {plan.backlog.items.length === 0 ? (
          <EmptyState>{t("weekPlan.backlogEmpty")}</EmptyState>
        ) : (
          <ul className="list" aria-labelledby="ton">
            {plan.backlog.items.map((task) => {
              const people = plan.assignable.get(task.project_id);
              return (
                <PlanTaskItem key={task.id} task={task} today={today} person>
                  {people && <AssignForm task={task} people={people} />}
                </PlanTaskItem>
              );
            })}
          </ul>
        )}
        <Pager
          base={BASE}
          params={params}
          page={plan.backlog}
          name="backlog"
          label={t("weekPlan.backlogPager")}
        />
      </section>
      {plan.unlisted.items.length > 0 && (
        <section className="card" aria-labelledby="ngoai-danh-sach">
          <h2 id="ngoai-danh-sach">{t("weekPlan.unlisted")}</h2>
          <p className="warn">{t("weekPlan.unlistedHint")}</p>
          <CutNote page={plan.unlisted} />
          <ul className="list" aria-labelledby="ngoai-danh-sach">
            {plan.unlisted.items.map((task) => {
              const people = plan.assignable.get(task.project_id);
              return (
                <PlanTaskItem key={task.id} task={task} today={today} person>
                  {people && <AssignForm task={task} people={people} />}
                </PlanTaskItem>
              );
            })}
          </ul>
        </section>
      )}
      <section className="card" aria-labelledby="tung-nguoi">
        <h2 id="tung-nguoi">{t("weekPlan.people")}</h2>
        <p className="muted">{t("weekPlan.peopleHint")}</p>
        {plan.tasksCut && <p className="warn">{t("weekPlan.tasksCut")}</p>}
        {plan.people.items.length === 0 && <EmptyState>{t("weekPlan.peopleEmpty")}</EmptyState>}
        {plan.people.items.map((p) => (
          <section key={p.id} aria-labelledby={`nv-${p.id}`}>
            <h3 id={`nv-${p.id}`}>{personOption(p).label}</h3>
            {p.terminatedOn !== null && (
              <p className="warn">{t("employee.terminatedLine", { date: formatDate(p.terminatedOn) })}</p>
            )}
            {p.estimateMinutes + p.shifts.length + p.leaves.length + p.tasks.length === 0 ? (
              <EmptyState>{t("weekPlan.personFree")}</EmptyState>
            ) : (
              <>
                <LoadLine {...p} />
                <AvailabilityList a={p} label={t("weekPlan.days")} />
                {p.tasks.length > 0 && (
                  <ul className="list" aria-label={t("weekPlan.tasksHeading")}>
                    {p.tasks.map((task) => (
                      <PlanTaskItem key={task.id} task={task} today={today} />
                    ))}
                  </ul>
                )}
              </>
            )}
          </section>
        ))}
        <Pager
          base={BASE}
          params={params}
          page={plan.people}
          name="people"
          label={t("weekPlan.peoplePager")}
        />
      </section>
      {target && members ? (
        <section className="card" aria-labelledby="tao-viec">
          <h2 id="tao-viec">{t("projects.newTask.heading")}</h2>
          <p className="muted">{t("projects.newTask.membersOnly")}</p>
          <NewTaskForm
            projectId={target.id}
            packages={packages}
            members={members.items.filter((m) => m.active)}
            labelledBy="tao-viec"
            dueDate={week.to}
          />
        </section>
      ) : (
        plan.managed.length > 0 && (
          <section className="card" aria-labelledby="du-an">
            <h2 id="du-an">{t("weekPlan.projects")}</h2>
            <p className="muted">{t("weekPlan.projectsHint")}</p>
            <ul className="list" aria-labelledby="du-an">
              {plan.managed.slice(0, PROJECTS_SHOWN).map((p) => (
                <li key={p.id}>
                  <Link className="module-link pre" href={`${BASE}?tuan=${week.from}&du-an=${p.id}`}>
                    {t("projects.person", { name: p.name, code: p.code })}
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )
      )}
    </>
  );
}
