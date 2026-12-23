import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { DataTable, Field, Pager, StatusBadge } from "@/app/components/ui";
import { offsetOf, pageHref, textParam, type SearchParams } from "@/app/server/page-params";
import { requireSession } from "@/app/server/session";
import { canSomewhere } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDate, formatNumber } from "@/lib/i18n/format";
import { localDate } from "@/lib/nen/time";
import { MS_PER_DAY } from "@/lib/nen/units";
import {
  listMyTimesheets,
  listReconcilable,
  loggableTasks,
  reconcile,
  type ReconWarning,
} from "@/lib/work/timesheet";

export const metadata: Metadata = { title: t("timesheets.title") };

const STATUS = {
  submitted: { label: t("timesheets.status.submitted"), tone: "warn" },
  approved: { label: t("timesheets.status.approved"), tone: "ok" },
  rejected: { label: t("timesheets.status.rejected"), tone: "err" },
} as const;
const WARNING: Record<ReconWarning, string> = {
  PROJECT_GT_PRESENT: t("timesheets.recon.overPresent"),
  DIFF_NEEDS_REASON: t("timesheets.recon.needsReason"),
};
/** Số ngày đối chiếu hiện trên màn hình (kết thúc ở ngày chọn). */
const RECON_DAYS = 14;

const base = "/app/gio-du-an";
const shift = (date: string, days: number) =>
  new Date(Date.parse(date) + days * MS_PER_DAY).toISOString().slice(0, 10);
const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));

export default async function TimesheetPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requireSession();
  const params = await searchParams;
  const pool = getPool();
  const today = localDate(new Date());
  const [tasks, mine] = await Promise.all([
    loggableTasks(pool, actor),
    listMyTimesheets(pool, actor, { limit: 20, offset: offsetOf(params.offset) }),
  ]);
  const others = canSomewhere(actor, "attendance.read");
  const people = others
    ? await listReconcilable(pool, actor, { limit: 20, offset: offsetOf(params.people) })
    : null;
  const asked = textParam(params.employee);
  // Người chọn trên URL phải nằm trong danh sách đã lọc quyền; `reconcile` vẫn kiểm quyền lại.
  const person = people?.items.find((p) => p.id === asked);
  const employeeId = person?.id ?? actor.employeeId;
  const askedTo = textParam(params.to);
  const to = isDate(askedTo) && askedTo <= today ? askedTo : today;
  const from = shift(to, 1 - RECON_DAYS);
  const days = employeeId ? await reconcile(pool, actor, employeeId, from, to) : [];
  const rangeHref = (end: string) =>
    pageHref(base, { ...params, to: end < today ? end : undefined }, 0, "offset");
  return (
    <>
      <h1>{t("timesheets.title")}</h1>
      <section className="card" aria-labelledby="khai">
        <h2 id="khai">{t("timesheets.log.heading")}</h2>
        {tasks.length === 0 ? (
          <p className="muted">{t("timesheets.log.noTasks")}</p>
        ) : (
          <ApiForm
            action="/api/app/timesheets"
            submit={t("timesheets.log.submit")}
            success={t("timesheets.log.done")}
            labelledBy="khai"
            reset
          >
            <Field
              name="task_id"
              label={t("timesheets.task")}
              required
              options={tasks.map((x) => ({
                value: x.id,
                label: t("timesheets.taskOption", { task: x.title, project: x.project_name }),
              }))}
            />
            <Field
              name="business_date"
              label={t("timesheets.date")}
              type="date"
              required
              max={today}
              defaultValue={today}
            />
            <Field
              name="minutes"
              label={t("timesheets.minutes")}
              hint={t("timesheets.log.minutesHint")}
              type="number"
              min={1}
              max={1440}
              required
            />
            <Field name="note" label={t("timesheets.note")} rows={2} maxLength={1000} />
          </ApiForm>
        )}
      </section>
      <section className="card" aria-labelledby="da-khai">
        <h2 id="da-khai">{t("timesheets.mine.heading")}</h2>
        <DataTable
          caption={t("timesheets.mine.heading")}
          head={[
            t("timesheets.date"),
            t("timesheets.task"),
            t("timesheets.minutes"),
            t("projects.statusLabel"),
          ]}
          empty={t("timesheets.mine.empty")}
        >
          {mine.items.map((e) => (
            <tr key={e.id}>
              <td>{formatDate(e.business_date)}</td>
              <td>
                {e.task_title}
                <br />
                <span className="muted">{e.project_name}</span>
              </td>
              <td>{formatNumber(e.minutes)}</td>
              <td>
                <StatusBadge tone={STATUS[e.status].tone}>{STATUS[e.status].label}</StatusBadge>
                {e.decision_note && (
                  <>
                    <br />
                    {e.decision_note}
                  </>
                )}
              </td>
            </tr>
          ))}
        </DataTable>
        <Pager base={base} params={params} page={mine} />
      </section>
      <section className="card" aria-labelledby="doi-chieu">
        <h2 id="doi-chieu">{t("timesheets.recon.heading")}</h2>
        <p className="muted">{t("timesheets.recon.intro")}</p>
        {people && (
          <details open={params.people !== undefined}>
            <summary id="chon-nguoi">{t("timesheets.recon.employee")}</summary>
            <ul className="list" aria-labelledby="chon-nguoi">
              {people.items.map((p) => (
                <li key={p.id}>
                  <Link
                    href={pageHref(base, { ...params, employee: p.id }, people.offset, "people")}
                    aria-current={p.id === employeeId ? "true" : undefined}
                  >
                    {t("projects.person", { name: p.name, code: p.code })}
                  </Link>
                </li>
              ))}
            </ul>
            <Pager
              base={base}
              params={params}
              page={people}
              name="people"
              label={t("projects.people.pager")}
            />
          </details>
        )}
        <h3>
          {t("timesheets.recon.result", {
            name: person?.name ?? t("timesheets.recon.me"),
            from: formatDate(from),
            to: formatDate(to),
          })}
        </h3>
        <nav className="row" aria-label={t("timesheets.recon.range")}>
          <Link className="btn" href={rangeHref(shift(from, -1))}>
            {t("timesheets.recon.earlier")}
          </Link>
          {to < today && (
            <Link className="btn" href={rangeHref(shift(to, RECON_DAYS))}>
              {t("timesheets.recon.later")}
            </Link>
          )}
        </nav>
        <DataTable
          caption={t("timesheets.recon.heading")}
          head={[
            t("timesheets.date"),
            t("timesheets.recon.present"),
            t("timesheets.recon.ot"),
            t("timesheets.recon.project"),
            t("timesheets.recon.pending"),
            t("timesheets.recon.diff"),
            t("timesheets.recon.note"),
          ]}
          empty={t("timesheets.recon.empty")}
        >
          {days.map((d) => (
            <tr key={d.businessDate}>
              <td>{formatDate(d.businessDate)}</td>
              <td>{formatNumber(d.presentMinutes)}</td>
              <td>{formatNumber(d.otApprovedMinutes)}</td>
              <td>{formatNumber(d.projectApprovedMinutes)}</td>
              <td>{formatNumber(d.projectPendingMinutes)}</td>
              <td>{formatNumber(d.diffMinutes)}</td>
              <td>
                {d.warnings.map((w) => (
                  <StatusBadge key={w} tone="warn">
                    {WARNING[w]}
                  </StatusBadge>
                ))}
                {d.note && <p className="pre">{d.note}</p>}
              </td>
            </tr>
          ))}
        </DataTable>
        {days.length > 0 && employeeId && (
          <>
            <h3 id="giai-trinh">{t("timesheets.explain.heading")}</h3>
            <ApiForm
              key={employeeId}
              action="/api/app/reconcile"
              submit={t("timesheets.explain.submit")}
              success={t("timesheets.explain.done")}
              values={{ employee_id: employeeId }}
              labelledBy="giai-trinh"
              reset
            >
              <Field
                name="business_date"
                label={t("timesheets.date")}
                required
                options={days.map((d) => ({ value: d.businessDate, label: formatDate(d.businessDate) }))}
              />
              <Field name="note" label={t("timesheets.explain.note")} rows={2} required maxLength={1000} />
            </ApiForm>
          </>
        )}
      </section>
    </>
  );
}
