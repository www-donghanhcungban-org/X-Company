import type { Metadata } from "next";
import Link from "next/link";
import { CutNote, DayItems, LoadLine, PlanTaskItem } from "@/app/components/plan-parts";
import { FEEDBACK_KIND, TaskFeedbackForm } from "@/app/components/task-parts";
import { EmptyState } from "@/app/components/ui";
import { WeekNav } from "@/app/components/week-nav";
import type { SearchParams } from "@/app/server/page-params";
import { requireSession } from "@/app/server/session";
import { dayLabel, daysOf, weekOf } from "@/app/server/week";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { localDate } from "@/lib/nen/time";
import { canOpenTeamPlan, myWeek, type MyWeek, type PlanTask } from "@/lib/work/week-plan";

export const metadata: Metadata = { title: t("weekPlan.title") };

/** Việc kèm phản hồi đang chờ và biểu mẫu phản hồi (việc đã đóng thì không phản hồi được). */
function Tasks({ plan, tasks, label }: { plan: MyWeek; tasks: readonly PlanTask[]; label: string }) {
  const today = localDate(new Date());
  return (
    <ul className="list" aria-labelledby={label}>
      {tasks.map((task) => (
        <PlanTaskItem key={task.id} task={task} today={today}>
          {plan.feedback
            .filter((f) => f.task_id === task.id)
            .map((f) => (
              <p key={f.id} className="warn pre">
                {t("tasks.feedback.pending", { kind: FEEDBACK_KIND[f.kind], reason: f.reason })}
              </p>
            ))}
          {task.status !== "done" && (
            <details>
              <summary className="module-link">{t("tasks.feedback.heading")}</summary>
              <TaskFeedbackForm taskId={task.id} version={task.version} labelledBy={`viec-${task.id}`} />
            </details>
          )}
        </PlanTaskItem>
      ))}
    </ul>
  );
}

export default async function MyWeekPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requireSession();
  const week = weekOf((await searchParams).tuan);
  const pool = getPool();
  const [plan, team] = await Promise.all([myWeek(pool, actor, week), canOpenTeamPlan(pool, actor)]);
  return (
    <>
      <h1>{t("weekPlan.title")}</h1>
      {team && (
        <p>
          <Link className="btn" href={`/app/ke-hoach-tuan/nhom?tuan=${week.from}`}>
            {t("weekPlan.teamTitle")}
          </Link>
        </p>
      )}
      <WeekNav base="/app/ke-hoach-tuan" week={week} />
      {plan === null ? (
        <EmptyState>{t("weekPlan.noEmployee")}</EmptyState>
      ) : (
        <>
          <section className="card" aria-labelledby="lich">
            <h2 id="lich">{t("weekPlan.days")}</h2>
            <LoadLine {...plan} />
            <p className="muted">{t("weekPlan.loadHint")}</p>
            <ol className="list" aria-labelledby="lich">
              {daysOf(week.from, week.to).map((day) => {
                const due = plan.tasks.items.filter((x) => x.due_date === day);
                const free =
                  due.length === 0 && ![...plan.shifts, ...plan.leaves].some((x) => x.date === day);
                return (
                  <li key={day}>
                    <strong>{dayLabel(day)}</strong>
                    {free && <EmptyState>{t("weekPlan.nothing")}</EmptyState>}
                    <DayItems a={plan} day={day} />
                    {due.map((x) => (
                      <p key={x.id} className="pre">
                        {t("weekPlan.dueOn")}
                        <a href={`#viec-${x.id}`}>{x.title}</a>
                      </p>
                    ))}
                  </li>
                );
              })}
            </ol>
          </section>
          <section className="card" aria-labelledby="trong-tuan">
            <h2 id="trong-tuan">{t("weekPlan.tasksHeading")}</h2>
            <CutNote page={plan.tasks} />
            {plan.tasks.items.length === 0 ? (
              <EmptyState>{t("weekPlan.tasksEmpty")}</EmptyState>
            ) : (
              <Tasks plan={plan} tasks={plan.tasks.items} label="trong-tuan" />
            )}
          </section>
          <section className="card" aria-labelledby="ton">
            <h2 id="ton">{t("weekPlan.backlog")}</h2>
            <p className="muted">{t("weekPlan.backlogHint")}</p>
            <CutNote page={plan.backlog} />
            {plan.backlog.items.length === 0 ? (
              <EmptyState>{t("weekPlan.backlogEmpty")}</EmptyState>
            ) : (
              <Tasks plan={plan} tasks={plan.backlog.items} label="ton" />
            )}
          </section>
        </>
      )}
    </>
  );
}
