import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { EmptyState, Field, Pager, StatusBadge } from "@/app/components/ui";
import { offsetOf, textParam, type SearchParams } from "@/app/server/page-params";
import { PERIOD_STATUS } from "@/app/server/period-labels";
import { ReviewDeadline } from "@/app/server/review-deadline";
import { orNotFound, requireSession } from "@/app/server/session";
import { ReviewSummary, SheetTables } from "@/app/server/timesheet-sheet";
import { myPeriods, mySheet, type Sheet } from "@/lib/attendance/period-confirm";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDate } from "@/lib/i18n/format";

export const metadata: Metadata = { title: t("sheet.title") };
const BASE = "/app/bang-cong";

/** Xác nhận đúng hoặc báo sai, chỉ khi kỳ đang ở bước nhân viên rà soát. */
function ConfirmForms({ sheet }: { sheet: Sheet }) {
  const { period, review } = sheet;
  if (review === null || period.status !== "employee_review")
    return <p className="muted">{t("sheet.readOnly")}</p>;
  const action = ["/api/app/periods", period.id, "confirm"].join("/");
  return (
    <>
      {review.state !== "confirmed" && (
        <ApiForm
          action={action}
          submit={t("sheet.confirm")}
          success={t("sheet.confirmed")}
          values={{ decision: "confirmed", line_hash: review.hash }}
        />
      )}
      <details>
        <summary className="module-link">{t("sheet.dispute")}</summary>
        <ApiForm
          action={action}
          submit={t("sheet.disputeSubmit")}
          success={t("sheet.disputed")}
          values={{ decision: "disputed", line_hash: review.hash }}
          plain
        >
          <Field
            name="note"
            label={t("sheet.disputeNote")}
            hint={t("sheet.disputeHint")}
            rows={3}
            maxLength={1000}
            required
          />
        </ApiForm>
      </details>
    </>
  );
}

export default async function MyTimesheetPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requireSession();
  const params = await searchParams;
  const db = getPool();
  if (actor.employeeId === null)
    return (
      <>
        <h1>{t("sheet.title")}</h1>
        <EmptyState>{t("sheet.noEmployee")}</EmptyState>
      </>
    );
  const page = await myPeriods(db, actor, { limit: 12, offset: offsetOf(params.offset) });
  const asked = textParam(params.ky);
  const id = asked === "" ? page.items[0]?.id : asked;
  const sheet = id === undefined ? null : await orNotFound(id, () => mySheet(db, actor, id));
  return (
    <>
      <h1>{t("sheet.title")}</h1>
      <p className="muted">{t("sheet.intro")}</p>
      {sheet === null ? (
        <EmptyState>{t("sheet.noPeriod")}</EmptyState>
      ) : (
        <>
          <section aria-labelledby="ky">
            <h2 id="ky">{t("period.detailTitle", { code: sheet.period.code })}</h2>
            <p>
              {t("period.rangeValue", {
                start: formatDate(sheet.period.start_date),
                end: formatDate(sheet.period.end_date),
              })}{" "}
              ·{" "}
              <StatusBadge tone={sheet.period.status === "locked" ? "ok" : "warn"}>
                {PERIOD_STATUS[sheet.period.status]}
              </StatusBadge>
            </p>
            <ReviewDeadline status={sheet.period.status} deadline={sheet.period.review_deadline} />
            <SheetTables sheet={sheet} />
          </section>
          <section className="card" aria-labelledby="doi-chieu">
            <h2 id="doi-chieu">{t("sheet.reviewHeading")}</h2>
            {sheet.review && <ReviewSummary review={sheet.review} />}
            <ConfirmForms sheet={sheet} />
          </section>
          <section aria-labelledby="cac-ky">
            <h2 id="cac-ky">{t("sheet.periods")}</h2>
            <ul className="list" aria-labelledby="cac-ky">
              {page.items.map((p) => (
                <li key={p.id}>
                  <Link
                    className="module-link"
                    href={`${BASE}?ky=${p.id}`}
                    aria-current={p.id === sheet.period.id ? "page" : undefined}
                    prefetch={false}
                  >
                    {p.code}
                  </Link>{" "}
                  <span className="muted">{PERIOD_STATUS[p.status]}</span>
                </li>
              ))}
            </ul>
            <Pager base={BASE} params={params} page={page} />
          </section>
        </>
      )}
    </>
  );
}
