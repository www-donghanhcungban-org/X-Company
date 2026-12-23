import type { Metadata } from "next";
import Link from "next/link";
import type { SearchParams } from "@/app/server/page-params";
import { requireSession } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { myTasksPage } from "@/lib/work/routes";
import { TASK_STATUS } from "@/app/components/labels";
import { SyncStatus } from "@/app/components/sync-status";
import { TaskActions } from "@/app/components/task-actions";
import { TaskView, TaskViewNav, viewOf } from "@/app/components/task-views";
import { formatDate, formatNumber } from "@/lib/i18n/format";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("tasks.title") };

export default async function TasksPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requireSession();
  const params = await searchParams;
  const view = viewOf(params);
  const page = view === null ? await myTasksPage(getPool(), actor.companyId, actor.employeeId) : null;
  return (
    <>
      <h1>{t("tasks.title")}</h1>
      <p className="row">
        <Link className="btn" href="/app/ke-hoach-tuan">
          {t("weekPlan.title")}
        </Link>
        <Link className="btn" href="/app/du-an">
          {t("projects.title")}
        </Link>
        <Link className="btn" href="/app/gio-du-an">
          {t("timesheets.title")}
        </Link>
      </p>
      <TaskViewNav base="/app/tasks" current={view} />
      {page === null ? (
        <TaskView base="/app/tasks" params={params} actor={actor} set={null} />
      ) : page.items.length === 0 ? (
        <p className="muted">{t("tasks.empty")}</p>
      ) : (
        <ul className="list">
          {page.items.map((task) => (
            <li key={task.id}>
              <Link className="module-link" href={`/app/tasks/${task.id}`}>
                {task.title}
              </Link>
              <span className="muted">
                {task.project_name} · {TASK_STATUS[task.status] ?? task.status}
                {task.due_date && <> · {t("tasks.due", { date: formatDate(task.due_date) })}</>}
                {task.role === "reviewer" && <> · {t("tasks.youReview")}</>}
              </span>
              <TaskActions
                id={task.id}
                taskTitle={task.title}
                status={task.status}
                version={task.version}
                role={task.role}
              />
            </li>
          ))}
        </ul>
      )}
      {page !== null && page.next_offset !== null && (
        <p className="warn">{t("weekPlan.cut", { shown: formatNumber(page.items.length) })}</p>
      )}
      <SyncStatus />
    </>
  );
}
