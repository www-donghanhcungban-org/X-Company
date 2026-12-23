// Kiểu xem của danh sách việc (SPEC-work §Màn hình công việc): bảng theo trạng thái và lịch theo hạn, chuyển bằng liên kết (0 KB JS).
// Đổi trạng thái bằng nút của `TaskActionForms`; không kéo thả. Quyền và tập việc: lib/work/task-views.ts.
import Link from "next/link";
import type { SearchParams } from "@/app/server/page-params";
import { calendarOf, dayLabel, daysOf } from "@/app/server/week";
import type { ActorContext } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDate, formatNumber } from "@/lib/i18n/format";
import { taskBoard, taskCalendar, type TaskSet } from "@/lib/work/task-views";
import { TaskActionForms } from "./task-action-forms";
import { EmptyState } from "./ui";
import { priorityLabel, taskStatus } from "./work-ui";

type View = "bang" | "lich";
/** `?xem=bang|lich`; khác → null = danh sách. */
export const viewOf = (params: SearchParams): View | null =>
  params.xem === "bang" || params.xem === "lich" ? params.xem : null;

/** `hash`: neo của khối trên trang có nhiều khối, để chuyển kiểu xem không nhảy về đầu trang. */
interface Place {
  base: string;
  hash?: string;
}

export function TaskViewNav({ base, hash = "", current }: Place & { current: View | null }) {
  const items = [
    [null, "", t("tasks.view.list")],
    ["bang", "?xem=bang", t("tasks.view.board")],
    ["lich", "?xem=lich", t("tasks.view.calendar")],
  ] as const;
  return (
    <nav className="row row-actions" aria-label={t("tasks.view.label")}>
      {items.map(([view, query, label]) => (
        <Link
          key={label}
          className="btn"
          href={`${base}${query}${hash}`}
          aria-current={view === current ? "page" : undefined}
        >
          {label}
        </Link>
      ))}
    </nav>
  );
}

/** Nội dung của kiểu xem đang chọn. `set` null = việc của tôi. */
export function TaskView(p: Place & { params: SearchParams; actor: ActorContext; set: TaskSet }) {
  return p.params.xem === "bang" ? <Board actor={p.actor} set={p.set} /> : <Calendar {...p} />;
}

async function Board({ actor, set }: { actor: ActorContext; set: TaskSet }) {
  const columns = await taskBoard(getPool(), actor, set);
  // Trên trang dự án bảng nằm trong khối đã có tiêu đề cấp 2.
  const Heading = set === null ? "h2" : "h3";
  return (
    <>
      {set === null && <p className="muted">{t("tasks.board.mineHint")}</p>}
      <div className="board">
        {columns.map((c) => (
          <section key={c.status} aria-labelledby={`cot-${c.status}`}>
            <Heading id={`cot-${c.status}`}>
              {t("tasks.board.column", { status: taskStatus(c.status), count: formatNumber(c.total) })}
            </Heading>
            {c.total > c.items.length && (
              <p className="warn">
                {t("tasks.board.cut", { shown: formatNumber(c.items.length), total: formatNumber(c.total) })}
              </p>
            )}
            {c.items.length === 0 ? (
              <EmptyState>{t("tasks.board.empty")}</EmptyState>
            ) : (
              <ul className="list" aria-labelledby={`cot-${c.status}`}>
                {c.items.map((task) => (
                  <li key={task.id}>
                    <Link className="module-link pre" id={`the-${task.id}`} href={`/app/tasks/${task.id}`}>
                      {task.title}
                    </Link>
                    <span className="muted">
                      {set === null ? task.project_name : task.responsible_name} ·{" "}
                      {priorityLabel(task.priority)}
                      {task.due_date && <> · {t("tasks.due", { date: formatDate(task.due_date) })}</>}
                      {set === null && task.role === "reviewer" && <> · {t("tasks.youReview")}</>}
                    </span>
                    {task.actions.length > 0 && (
                      <TaskActionForms
                        id={task.id}
                        title={task.title}
                        version={task.version}
                        actions={task.actions}
                        labelledBy={`the-${task.id}`}
                      />
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))}
      </div>
    </>
  );
}

async function Calendar({
  base,
  hash = "",
  params,
  actor,
  set,
}: Place & { params: SearchParams; actor: ActorContext; set: TaskSet }) {
  const span = calendarOf(params.kieu, params.ngay);
  const { tasks, undated } = await taskCalendar(getPool(), actor, set, span.from, span.to);
  const href = (kind: string, day?: string) =>
    `${base}?xem=lich&kieu=${kind}${day === undefined ? "" : `&ngay=${day}`}${hash}`;
  // Chuyển kiểu giữ ngày đang xem; ngày đầu của lưới tháng có thể thuộc tháng trước.
  const at = span.month === null ? span.from : `${span.month}-01`;
  const [year, month] = (span.month ?? "").split("-");
  const Heading = set === null ? "h2" : "h3";
  return (
    <>
      <nav className="row row-actions" aria-label={t("tasks.calendar.span")}>
        {(
          [
            ["tuan", t("tasks.calendar.week")],
            ["thang", t("tasks.calendar.month")],
          ] as const
        ).map(([kind, label]) => (
          <Link
            key={kind}
            className="btn"
            href={href(kind, at)}
            aria-current={kind === span.kind ? "page" : undefined}
          >
            {label}
          </Link>
        ))}
        <Link className="btn" href={href(span.kind, span.prev)}>
          {t("tasks.calendar.prev")}
        </Link>
        <Link className="btn" href={href(span.kind)}>
          {t("tasks.calendar.today")}
        </Link>
        <Link className="btn" href={href(span.kind, span.next)}>
          {t("tasks.calendar.next")}
        </Link>
      </nav>
      <Heading id="lich-viec">
        {span.month === null
          ? t("shifts.week", { from: formatDate(span.from), to: formatDate(span.to) })
          : t("tasks.calendar.monthTitle", { month: String(Number(month)), year: year ?? "" })}
      </Heading>
      {undated > 0 && (
        <p className="muted">{t("tasks.calendar.undated", { count: formatNumber(undated) })}</p>
      )}
      {tasks.next_offset !== null && (
        <p className="warn">{t("tasks.calendar.cut", { shown: formatNumber(tasks.items.length) })}</p>
      )}
      {tasks.items.length === 0 ? (
        <EmptyState>{t("tasks.calendar.empty")}</EmptyState>
      ) : (
        <ol className="calendar" aria-labelledby="lich-viec">
          {daysOf(span.from, span.to).map((day) => {
            const due = tasks.items.filter((x) => x.due_date === day);
            return (
              <li key={day} className={due.length === 0 ? "calendar-empty" : undefined}>
                <strong>{dayLabel(day)}</strong>
                {due.length > 0 && (
                  <ul className="list">
                    {due.map((task) => (
                      <li key={task.id}>
                        <Link className="module-link" href={`/app/tasks/${task.id}`}>
                          {task.title}
                        </Link>
                        <span className="muted">{taskStatus(task.status)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </>
  );
}
