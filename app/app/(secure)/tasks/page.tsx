import type { Metadata } from "next";
import Link from "next/link";
import { requireSession } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { myTasks } from "@/lib/work/routes";
import { TASK_STATUS } from "@/app/components/labels";
import { SyncStatus } from "@/app/components/sync-status";
import { TaskActions } from "@/app/components/task-actions";
import { formatDate } from "@/lib/i18n/format";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("tasks.title") };

export default async function TasksPage() {
  const { actor } = await requireSession();
  const tasks = await myTasks(getPool(), actor.companyId, actor.employeeId);
  return (
    <>
      <h1>{t("tasks.title")}</h1>
      <p className="row">
        <Link className="btn" href="/app/du-an">
          {t("projects.title")}
        </Link>
        <Link className="btn" href="/app/gio-du-an">
          {t("timesheets.title")}
        </Link>
      </p>
      {tasks.length === 0 ? (
        <p className="muted">{t("tasks.empty")}</p>
      ) : (
        <ul className="list">
          {tasks.map((task) => (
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
      <SyncStatus />
    </>
  );
}
