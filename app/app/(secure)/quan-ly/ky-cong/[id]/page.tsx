import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { KIND_LABEL } from "@/app/components/labels";
import { DataTable, Field, Pager, StatusBadge } from "@/app/components/ui";
import { offsetOf, textParam, type SearchParams } from "@/app/server/page-params";
import { EXCEPTION_KIND, PERIOD_STATUS, REVIEW_STATE } from "@/app/server/period-labels";
import { RestWarningList } from "@/app/server/rest-warning-list";
import { ReviewDeadline } from "@/app/server/review-deadline";
import { ReviewSummary, SheetTables } from "@/app/server/timesheet-sheet";
import type { MarkState } from "@/lib/attendance/confirmations";
import { reviewReasonText } from "@/lib/attendance/labels";
import { orNotFound, requirePageAccess } from "@/app/server/session";
import { PERIOD_FLOW } from "@/lib/attendance/period";
import { periodPeople, personSheet, type PeoplePage } from "@/lib/attendance/period-confirm";
import {
  canExportPeriods,
  canManagePeriods,
  canReviewPeriods,
  canViewPeriods,
  getPeriod,
  listExceptions,
  listExports,
  listShortBreaks,
  loadFacts,
  REVIEWABLE,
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

/**
 * Nút sang bước kế tiếp; ở bước HR đã chốt là nút khoá. Còn ngoại lệ chưa giải trình, hoặc còn người cần quản lý xác nhận (`waiting`) ở hai
 * bước có cổng đó, thì nói rõ thay cho nút.
 */
function Step({ p, open, waiting }: { p: PeriodRow; open: number; waiting: number }) {
  if (p.status === "hr_closed" && open > 0)
    return <p className="warn">{t("period.lockBlocked", { count: formatNumber(open) })}</p>;
  if (waiting > 0 && p.status !== "manager_confirmed")
    return <p className="warn">{t("period.reviewBlocked", { count: formatNumber(waiting) })}</p>;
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

/** Tình trạng đối chiếu của từng người trong phạm vi; mỗi dòng mở bảng công của người đó để quản lý xác nhận. */
function People({ p, page, params }: { p: PeriodRow; page: PeoplePage; params: SearchParams }) {
  const { counts } = page;
  return (
    <section aria-labelledby="doi-chieu">
      <h2 id="doi-chieu">{t("period.reviewHeading")}</h2>
      <p>
        {t("period.reviewSummary", {
          confirmed: formatNumber(counts.confirmed),
          none: formatNumber(counts.none),
          disputed: formatNumber(counts.disputed),
          stale: formatNumber(counts.stale),
        })}
      </p>
      <DataTable
        caption={t("period.reviewHeading")}
        head={[
          t("period.employee"),
          t("period.employeeReview"),
          t("period.exceptionsHeading"),
          t("period.managerReview"),
        ]}
        empty={t("period.reviewEmpty")}
      >
        {page.items.map((x) => {
          const s = REVIEW_STATE[x.state];
          return (
            <tr key={x.employeeId}>
              <td>
                <Link
                  className="module-link"
                  href={`${BASE}/${p.id}?nv=${x.employeeId}#bang-cong`}
                  prefetch={false}
                >
                  {x.name}
                </Link>
                <br />
                <span className="muted">{x.code}</span>
              </td>
              <td>
                <StatusBadge tone={s.tone}>{s.label}</StatusBadge>
              </td>
              <td>{formatNumber(x.exceptions)}</td>
              <td>
                <ManagerBadge state={x.managerState} waiting={x.waiting} />
              </td>
            </tr>
          );
        })}
      </DataTable>
      <Pager
        base={`${BASE}/${p.id}`}
        params={params}
        page={page}
        name="doi_chieu"
        label={t("period.reviewPager")}
      />
    </section>
  );
}

function ManagerBadge({ state, waiting }: { state: MarkState; waiting: boolean }) {
  if (state === "disputed") return <StatusBadge tone="err">{t("period.managerDisputed")}</StatusBadge>;
  if (state === "stale") return <StatusBadge tone="warn">{t("sheet.state.stale")}</StatusBadge>;
  if (waiting) return <StatusBadge tone="warn">{t("period.managerWaiting")}</StatusBadge>;
  return state === "confirmed" ? (
    <StatusBadge tone="ok">{t("sheet.state.confirmed")}</StatusBadge>
  ) : (
    <span className="muted">{t("period.managerNotNeeded")}</span>
  );
}

/** Bảng công của một nhân viên và phần quản lý xác nhận hoặc trả lời báo sai. */
function PersonReviewCard({
  sheet,
  self,
}: {
  sheet: Awaited<ReturnType<typeof personSheet>>;
  self: boolean;
}) {
  const { review, dispute, period } = sheet;
  const seen = {
    employee_id: sheet.employeeId,
    line_hash: review?.managerSeen ?? null,
    dispute_id: dispute?.id ?? null,
  };
  const action = api(period.id, "confirm");
  return (
    <section className="card" aria-labelledby="bang-cong">
      <h2 id="bang-cong">{t("period.personHeading", { name: sheet.name, code: sheet.code })}</h2>
      {review && <ReviewSummary review={review} />}
      <SheetTables sheet={sheet} />
      {self ? (
        <p className="muted">{t("period.personSelf")}</p>
      ) : (
        <>
          {review?.settled !== true && (
            <ApiForm
              action={action}
              submit={dispute ? t("period.personReply") : t("period.personConfirm")}
              success={t("period.personConfirmed")}
              values={{ ...seen, decision: "confirmed" }}
              labelledBy="bang-cong"
            >
              <Field
                name="note"
                label={dispute ? t("period.personReplyNote") : t("period.personNote")}
                hint={dispute ? t("period.personReplyHint") : undefined}
                rows={2}
                maxLength={1000}
                required={dispute !== null}
              />
            </ApiForm>
          )}
          <details>
            <summary className="module-link">{t("period.personDispute")}</summary>
            <ApiForm
              action={action}
              submit={t("period.personDisputeSubmit")}
              success={t("period.personDisputed")}
              values={{ ...seen, decision: "disputed" }}
              plain
            >
              <Field name="note" label={t("sheet.disputeNote")} rows={2} maxLength={1000} required />
            </ApiForm>
          </details>
        </>
      )}
      <p>
        <Link href={`${BASE}/${period.id}#doi-chieu`}>{t("period.personBack")}</Link>
      </p>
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
  const { actor } = await requirePageAccess(canViewPeriods);
  const { id } = await props.params;
  const params = await props.searchParams;
  const db = getPool();
  const p = await orNotFound(id, () => getPeriod(db, actor, id));
  const facts = p.status === "locked" || !canManagePeriods(actor) ? null : await loadFacts(db, actor, id);
  const exceptions =
    facts && (await listExceptions(db, actor, id, { limit: 20, offset: offsetOf(params.offset) }, facts));
  const breaks =
    facts && (await listShortBreaks(db, actor, id, { limit: 20, offset: offsetOf(params.nghi_ngan) }, facts));
  const reviewing = REVIEWABLE.includes(p.status) && canReviewPeriods(actor);
  const people = reviewing
    ? await periodPeople(db, actor, p, { limit: 20, offset: offsetOf(params.doi_chieu) }, facts ?? undefined)
    : null;
  const person = textParam(params.nv);
  const sheet =
    reviewing && person !== "" ? await orNotFound(person, () => personSheet(db, actor, id, person)) : null;
  // `key` theo người: API của mọi người trong kỳ là một, thiếu nó thì form giữ mã nhân viên và nội dung đang gõ của người mở trước.
  const personCard = sheet && (
    <PersonReviewCard key={sheet.employeeId} sheet={sheet} self={sheet.employeeId === actor.employeeId} />
  );
  return (
    <>
      <h1>{t("period.detailTitle", { code: p.code })}</h1>
      <p>
        {t("period.rangeValue", { start: formatDate(p.start_date), end: formatDate(p.end_date) })} ·{" "}
        <StatusBadge tone={p.status === "locked" ? "ok" : "warn"}>{PERIOD_STATUS[p.status]}</StatusBadge>
      </p>
      <ReviewDeadline status={p.status} deadline={p.review_deadline} />
      {!exceptions && personCard}
      {!exceptions && people && <People p={p} page={people} params={params} />}
      {exceptions && breaks && (
        <>
          <section className="card" aria-labelledby="buoc">
            <h2 id="buoc">{t("period.stepHeading")}</h2>
            <Step p={p} open={exceptions.open} waiting={people?.waiting ?? 0} />
          </section>
          {personCard}
          {people && <People p={p} page={people} params={params} />}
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
      )}
      {p.status === "locked" && <Exports actor={actor} p={p} params={params} />}
      <p>
        <Link href={BASE}>{t("period.back")}</Link>
      </p>
    </>
  );
}
