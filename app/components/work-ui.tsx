// Khối server dùng chung của màn hình dự án, công việc, giờ dự án (0 KB JS). Tệp nạp chuỗi server: không import từ client component.
import type { ReactNode } from "react";
import Link from "next/link";
import type { SearchParams } from "@/app/server/page-params";
import type { Page } from "@/lib/nen/pagination";
import type { PersonRow } from "@/lib/work/project-read";
import { t } from "@/lib/i18n";
import { Pager, StatusBadge, type Option } from "./ui";

export const PROJECT_STATUS: Record<string, string> = {
  active: t("projects.status.active"),
  on_hold: t("projects.status.on_hold"),
  closed: t("projects.status.closed"),
};
export const PROJECT_STATUS_OPTIONS: Option[] = Object.entries(PROJECT_STATUS).map(([value, label]) => ({
  value,
  label,
}));

const TASK_TONE: Record<string, "ok" | "warn" | "err"> = {
  done: "ok",
  blocked: "err",
  awaiting_acceptance: "warn",
};
const TASK_STATUS: Record<string, string> = {
  todo: t("tasks.status.todo"),
  in_progress: t("tasks.status.in_progress"),
  blocked: t("tasks.status.blocked"),
  awaiting_acceptance: t("tasks.status.awaiting_acceptance"),
  done: t("tasks.status.done"),
  cancelled: t("tasks.status.cancelled"),
};
export const taskStatus = (s: string): string => TASK_STATUS[s] ?? s;
export const TaskStatusBadge = ({ status }: { status: string }) => (
  <StatusBadge tone={TASK_TONE[status]}>{taskStatus(status)}</StatusBadge>
);

const PRIORITY: Record<number, string> = {
  1: t("tasks.priority.p1"),
  2: t("tasks.priority.p2"),
  3: t("tasks.priority.p3"),
  4: t("tasks.priority.p4"),
};
export const priorityLabel = (p: number): string => PRIORITY[p] ?? String(p);
export const PRIORITY_OPTIONS: Option[] = Object.entries(PRIORITY).map(([value, label]) => ({
  value,
  label,
}));

export const personOption = (p: PersonRow): Option => ({
  value: p.id,
  label: t("projects.person", { name: p.name, code: p.code }),
});
export const noneOption = (label = t("projects.none")): Option => ({ value: "", label });

/** Phân trang của ô chọn nhân viên (công ty hơn một trang người). Liên kết, không phải form GET: tên người không lên URL. */
export function PeoplePager({
  base,
  params,
  page,
}: {
  base: string;
  params: SearchParams;
  page: Page<PersonRow>;
}) {
  if (page.offset === 0 && page.next_offset === null) return null;
  return (
    <>
      <p className="muted">
        {t("projects.people.range", { from: page.items[0]?.name ?? "", to: page.items.at(-1)?.name ?? "" })}
      </p>
      <Pager base={base} params={params} page={page} name="people" label={t("projects.people.pager")} />
    </>
  );
}

/** Danh sách "nhãn: giá trị" của một bản ghi. */
export function Facts({ items }: { items: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl className="facts">
      {items.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Các trang con của một dự án. */
export function ProjectNav({ id, current }: { id: string; current: "overview" | "plan" | "members" }) {
  const items = [
    ["overview", `/app/du-an/${id}`, t("projects.nav.overview")],
    ["plan", `/app/du-an/${id}/ke-hoach`, t("projects.nav.plan")],
    ["members", `/app/du-an/${id}/thanh-vien`, t("projects.nav.members")],
  ] as const;
  return (
    <nav className="row" aria-label={t("projects.nav.label")}>
      {items.map(([key, href, label]) => (
        <Link key={key} className="btn" href={href} aria-current={key === current ? "page" : undefined}>
          {label}
        </Link>
      ))}
    </nav>
  );
}
