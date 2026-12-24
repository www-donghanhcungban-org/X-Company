import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { KIND_LABEL } from "@/app/components/labels";
import { DataTable, Field, Pager, StatusBadge } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { EXCEPTION_KIND, PERIOD_STATUS } from "@/app/server/period-labels";
import { RestWarningList } from "@/app/server/rest-warning-list";
import { ReviewDeadline } from "@/app/server/review-deadline";
import { reviewReasonText } from "@/lib/attendance/labels";
import { orNotFound, requirePageAccess } from "@/app/server/session";
import { PERIOD_FLOW } from "@/lib/attendance/period";
import {
  canExportPeriods,
  canManagePeriods,
  canReadPeriods,
  getPeriod,
  listExceptions,
  listExports,
  listShortBreaks,
  loadFacts,
  type ExceptionPage,
  type PeriodRow,
} from "@/lib/attendance/period-view";
import { durationText } from "@/lib/attendance/rest-warnings";
import type { ActorContext } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { EMPTY, formatDate, formatDateTime, formatNumber } from "@/lib/i18n/format";
import { localDate } from "@/lib/nen/time";

export const metadata: Metadata = { title: t("period.title") };
const BASE = "/app/quan-ly/ky-cong";
const api = (id: string, action: string) => ["/api/app/periods", id, action].join("/");

/** Nút sang bước kế tiếp; ở bước HR đã chốt là nút khoá (chỉ hiện khi mọi ngoại lệ đã có giải trình). */
function Step({ p, open }: { p: PeriodRow; open: number }) {
  if (p.status === "hr_closed" && open > 0)
    return <p className="warn">{t("period.lockBlocked", { count: formatNumber(open) })}</p>;
  const object = t("period.detailTitle", { code: p.code });
  if (p.status === "hr_closed")
    return (
      <ApiForm
        action={api(p.id, "lock")}
        submit={t("period.lock")}
        success={t("period.locked")}
        confirm={{
          title: t("period.lockTitle"),
          object,
          consequence: t("period.lockConsequence"),
          confirmLabel: t("period.lock"),
          cancelLabel: t("period.cancel"),
        }}
      />
    );
  const next = PERIOD_FLOW[PERIOD_FLOW.indexOf(p.status) + 1]!;
  const step = PERIOD_STATUS[next];
  return (
    <ApiForm
      action={api(p.id, "advance")}
      submit={t("period.advance", { step })}
      success={t("period.advanced")}
      values={{ to: next }}
      confirm={{
        title: t("period.advanceTitle"),
        object,
        consequence: t("period.advanceConsequence", { step }),
        confirmLabel: t("period.advanceConfirm"),
        cancelLabel: t("period.cancel"),
      }}
    >
      {next === "employee_review" ? (
        <Field
          name="review_deadline"
          label={t("period.deadline")}
          hint={t("period.deadlineHint")}
          type="date"
          min={localDate(new Date())}
          required
        />
      ) : undefined}
    </ApiForm>
  );
}

function Exceptions({ p, page, params }: { p: PeriodRow; page: ExceptionPage; params: SearchParams }) {
  return (
    <section aria-labelledby="ngoai-le">
      <h2 id="ngoai-le">{t("period.exceptionsHeading")}</h2>
      {page.total > 0 && (
        <p>
          {t("period.exceptionsSummary", { total: formatNumber(page.total), open: formatNumber(page.open) })}
        </p>
      )}
      <DataTable
        caption={t("period.exceptionsHeading")}
        head={[t("period.employee"), t("period.date"), t("period.problem"), t("period.note")]}
        empty={t("period.exceptionsEmpty")}
      >
        {page.items.map((e) => (
          <tr key={e.ref}>
            <td>
              {e.employee_name}
              <br />
              <span className="muted">{e.employee_code}</span>
            </td>
            <td>{formatDate(e.date)}</td>
            <td>
              {EXCEPTION_KIND[e.kind]}
              {e.event && (
                <span className="muted">
                  <br />
                  {KIND_LABEL[e.event.kind] ?? e.event.kind} · {formatDateTime(e.event.at)}
                  {e.event.reason && ` (${reviewReasonText(e.event.reason)})`}
                </span>
              )}
            </td>
            <td>
              <ApiForm
                action={api(p.id, "explain")}
                submit={t("period.explain")}
                success={t("period.explained")}
                values={{ ref: e.ref, previous_note: e.note }}
                plain
              >
                <Field
                  name="note"
                  label={t("period.note")}
                  rows={2}
                  required
                  maxLength={1000}
                  defaultValue={e.note ?? undefined}
                />
              </ApiForm>
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager base={`${BASE}/${p.id}`} params={params} page={page} />
    </section>
  );
}

/** Cảnh báo không chặn: nghỉ chấm được ngắn hơn phút nghỉ của mẫu ca. */
function ShortBreaks({
  p,
  page,
  params,
}: {
  p: PeriodRow;
  page: Awaited<ReturnType<typeof listShortBreaks>>;
  params: SearchParams;
}) {
  return (
    <section aria-labelledby="nghi-ngan">
      <h2 id="nghi-ngan">{t("period.shortBreakHeading")}</h2>
      <p className="muted">{t("period.shortBreakIntro")}</p>
      {page.total > 0 && <p>{t("rest.summary", { count: formatNumber(page.total) })}</p>}
      <DataTable
        caption={t("period.shortBreakHeading")}
        head={[t("period.employee"), t("period.date"), t("shifts.shift"), t("period.problem")]}
        empty={t("period.shortBreakEmpty")}
      >
        {page.items.map((x) => (
          <tr key={`${x.employee_code}:${x.date}:${x.shift_name}`}>
            <td>
              {x.employee_name}
              <br />
              <span className="muted">{x.employee_code}</span>
            </td>
            <td>{formatDate(x.date)}</td>
            <td>{x.shift_name}</td>
            <td>
              {t("period.shortBreak", {
                actual: durationText(x.actual_minutes),
                required: durationText(x.required_minutes),
              })}
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager
        base={`${BASE}/${p.id}`}
        params={params}
        page={page}
        name="nghi_ngan"
        label={t("period.shortBreakPager")}
      />
    </section>
  );
}

async function Exports({ actor, p, params }: { actor: ActorContext; p: PeriodRow; params: SearchParams }) {
  const page = await listExports(getPool(), actor, p.id, { limit: 20, offset: offsetOf(params.offset) });
  const manage = canManagePeriods(actor);
  const download = canExportPeriods(actor);
  return (
    <section aria-labelledby="ban-xuat">
      <h2 id="ban-xuat">{t("period.exportsHeading")}</h2>
      {p.locked_at && <p>{t("period.lockedAt", { time: formatDateTime(p.locked_at) })}</p>}
      {!download && <p className="warn">{t("period.needExport")}</p>}
      <DataTable
        caption={t("period.exportsHeading")}
        head={[
          t("period.version"),
          t("period.generatedAt"),
          t("period.rows"),
          t("period.checksum"),
          ...(manage ? [t("period.reason")] : []),
          t("period.receipt"),
          ...(download ? [t("period.file")] : []),
        ]}
        empty={t("period.exportsEmpty")}
      >
        {page.items.map((x) => (
          <tr key={x.version}>
            <td>{x.version}</td>
            <td>{formatDateTime(x.generated_at)}</td>
            <td>{formatNumber(x.row_count)}</td>
            <td>
              <code>{x.checksum}</code>
            </td>
            {manage && <td>{x.reason ?? EMPTY}</td>}
            <td>
              {x.receipts.length === 0 && <StatusBadge tone="warn">{t("period.notReceived")}</StatusBadge>}
              {x.receipts.map((r) => (
                <p key={`${r.name}:${r.received_at}`}>
                  {t("period.receivedBy", { name: r.name, time: formatDateTime(r.received_at) })}
                </p>
              ))}
              {download && !x.received && (
                <ApiForm
                  action={api(p.id, "receipt")}
                  submit={t("period.receive", { version: x.version })}
                  success={t("period.received")}
                  values={{ version: x.version, checksum: x.checksum }}
                  plain
                  confirm={{
                    title: t("period.receiveTitle"),
                    object: t("period.receiveObject", { code: p.code, version: x.version }),
                    consequence: t("period.receiveConsequence", { checksum: x.checksum }),
                    confirmLabel: t("period.receiveConfirm"),
                    cancelLabel: t("period.cancel"),
                  }}
                />
              )}
            </td>
            {download && (
              <td>
                {/* <a> thường: tải tệp, không điều hướng trong ứng dụng (mỗi lần tải ghi audit nên không prefetch). */}
                <a className="module-link" href={`${api(p.id, "export")}?version=${x.version}`} download>
                  {t("period.download", { version: x.version })}
                </a>
              </td>
            )}
          </tr>
        ))}
      </DataTable>
      <Pager base={`${BASE}/${p.id}`} params={params} page={page} />
    </section>
  );
}

export default async function PeriodPage(props: {
  params: Promise<{ id: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { actor } = await requirePageAccess(canReadPeriods);
  const { id } = await props.params;
  const params = await props.searchParams;
  const db = getPool();
  const p = await orNotFound(id, () => getPeriod(db, actor, id));
  const facts = p.status === "locked" ? null : await loadFacts(db, actor, id);
  const exceptions =
    facts && (await listExceptions(db, actor, id, { limit: 20, offset: offsetOf(params.offset) }, facts));
  const breaks =
    facts && (await listShortBreaks(db, actor, id, { limit: 20, offset: offsetOf(params.nghi_ngan) }, facts));
  return (
    <>
      <h1>{t("period.detailTitle", { code: p.code })}</h1>
      <p>
        {t("period.rangeValue", { start: formatDate(p.start_date), end: formatDate(p.end_date) })} ·{" "}
        <StatusBadge tone={p.status === "locked" ? "ok" : "warn"}>{PERIOD_STATUS[p.status]}</StatusBadge>
      </p>
      <ReviewDeadline status={p.status} deadline={p.review_deadline} />
      {exceptions && breaks ? (
        <>
          <section className="card" aria-labelledby="buoc">
            <h2 id="buoc">{t("period.stepHeading")}</h2>
            <Step p={p} open={exceptions.open} />
          </section>
          <Exceptions p={p} page={exceptions} params={params} />
          <RestWarningList
            actor={actor}
            from={p.start_date}
            to={p.end_date}
            action="period.manage"
            base={`${BASE}/${p.id}`}
            params={params}
          />
          <ShortBreaks p={p} page={breaks} params={params} />
        </>
      ) : (
        <Exports actor={actor} p={p} params={params} />
      )}
      <p>
        <Link href={BASE}>{t("period.back")}</Link>
      </p>
    </>
  );
}
