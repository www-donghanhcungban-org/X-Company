// Khối server của hai trang kế hoạch tuần (0 KB JS): ngày công, ca, nghỉ, tải việc. Dữ liệu: lib/work/week-plan.ts.
import type { ReactNode } from "react";
import Link from "next/link";
import { dayLabel, shiftHours } from "@/app/server/week";
import { t } from "@/lib/i18n";
import { formatDate, formatNumber } from "@/lib/i18n/format";
import type { Availability, PlanLeave, PlanTask, Workload } from "@/lib/work/week-plan";
import { StatusBadge } from "./ui";
import { priorityLabel, TaskStatusBadge } from "./work-ui";

const hours = (minutes: number): string => formatNumber(minutes / 60, { maximumFractionDigits: 1 });

function leaveText(l: PlanLeave): string {
  if (l.hours === null) return t("weekPlan.leaveDay");
  if (l.hours.allDay) return t("weekPlan.leaveAllDay");
  return l.hours.to === null
    ? t("weekPlan.leaveToEnd", { from: l.hours.from })
    : t("weekPlan.leaveHours", { from: l.hours.from, to: l.hours.to });
}

/** Ca và nghỉ của một ngày, mỗi mục một dòng. */
export const DayItems = ({ a, day }: { a: Availability; day: string }) => (
  <>
    {a.shifts
      .filter((s) => s.date === day)
      .map((s) => (
        <p key={`${s.name}${s.start}`}>
          {t("weekPlan.shift", { name: s.name, hours: shiftHours(s.start, s.end) })}
        </p>
      ))}
    {a.leaves
      .filter((l) => l.date === day)
      .map((l) => (
        <p key={l.hours?.from ?? ""} className="warn">
          {leaveText(l)}
        </p>
      ))}
  </>
);

/** Những ngày có ca hoặc nghỉ của một người. */
export function AvailabilityList({ a, label }: { a: Availability; label: string }) {
  const days = [...new Set([...a.shifts, ...a.leaves].map((x) => x.date))].sort();
  if (days.length === 0) return null;
  return (
    <ul aria-label={label}>
      {days.map((day) => (
        <li key={day}>
          {dayLabel(day)}
          <DayItems a={a} day={day} />
        </li>
      ))}
    </ul>
  );
}

export function LoadLine(p: Workload & Availability) {
  return (
    <p>
      {p.shifts.length > 0
        ? t("weekPlan.load", { estimate: hours(p.estimateMinutes), shift: hours(p.shiftMinutes) })
        : t("weekPlan.loadNoShift", { estimate: hours(p.estimateMinutes) })}{" "}
      {p.overload && <StatusBadge tone="err">{t("weekPlan.overload")}</StatusBadge>}
    </p>
  );
}

/** Một việc trong kế hoạch. `today`: hạn trước hôm nay của việc chưa đóng → "Trễ hạn". */
export function PlanTaskItem({
  task,
  today,
  person = false,
  children,
}: {
  task: PlanTask;
  today: string;
  /** Hiện người thực hiện (danh sách của nhóm). */
  person?: boolean;
  children?: ReactNode;
}) {
  const late = task.status !== "done" && task.due_date !== null && task.due_date < today;
  return (
    <li>
      <Link className="module-link pre" id={`viec-${task.id}`} href={`/app/tasks/${task.id}`}>
        {task.title}
      </Link>
      <TaskStatusBadge status={task.status} />{" "}
      {late && <StatusBadge tone="err">{t("weekPlan.late")}</StatusBadge>}{" "}
      <span className="muted">
        {task.project_name}
        {person && <> · {task.responsible_name}</>} · {priorityLabel(task.priority)}
        {task.due_date && <> · {t("tasks.due", { date: formatDate(task.due_date) })}</>}
      </span>
      {children}
    </li>
  );
}

/** Danh sách không phân trang bị cắt ở trần → nói rõ. */
export const CutNote = ({ page }: { page: { items: readonly unknown[]; next_offset: number | null } }) =>
  page.next_offset === null ? null : (
    <p className="warn">{t("weekPlan.cut", { shown: formatNumber(page.items.length) })}</p>
  );
