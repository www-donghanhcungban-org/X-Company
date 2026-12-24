import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { CommentBlock, commentCounts } from "@/app/components/comment-block";
import { KIND_LABEL } from "@/app/components/labels";
import { TRIP_KIND_LABEL } from "@/app/components/trip-form";
import { EmptyState, Pager, StatusBadge } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requireSession } from "@/app/server/session";
import { listMyRequests, myBalances, type MyRequest, type RequestStatus } from "@/lib/attendance/my-requests";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDate, formatDateTime, formatNumber } from "@/lib/i18n/format";

export const metadata: Metadata = { title: t("myRequests.title") };
const STATUS: Record<RequestStatus, { label: string; tone?: "ok" | "warn" | "err" }> = {
  pending: { label: t("myRequests.status.pending"), tone: "warn" },
  approved: { label: t("myRequests.status.approved"), tone: "ok" },
  rejected: { label: t("myRequests.status.rejected"), tone: "err" },
  cancelled: { label: t("myRequests.status.cancelled") },
};

function summary(r: MyRequest): string {
  if (r.type === "leave")
    return t("myRequests.leave", {
      type: r.leave_type ?? "",
      from: formatDateTime(r.start_at),
      to: formatDateTime(r.end_at),
      minutes: formatNumber(r.minutes),
    });
  if (r.type === "ot")
    return t("myRequests.ot", { date: formatDate(r.business_date), minutes: formatNumber(r.minutes) });
  if (r.type === "trip")
    return t("myRequests.trip", {
      kind: r.trip_kind === null ? "" : TRIP_KIND_LABEL[r.trip_kind],
      from: formatDate(r.business_date),
      to: formatDate(r.end_date),
    });
  const event = { kind: KIND_LABEL[r.event_kind ?? ""] ?? "", at: formatDateTime(r.start_at) };
  return r.action === "void_event"
    ? t("myRequests.adjustmentVoid", event)
    : t("myRequests.adjustmentAdd", event);
}

export default async function MyRequestsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requireSession();
  const params = await searchParams;
  const [page, balances] = await Promise.all([
    listMyRequests(getPool(), actor, { limit: 20, offset: offsetOf(params.offset) }),
    myBalances(getPool(), actor),
  ]);
  const counts = await commentCounts(actor, page.items);
  return (
    <>
      <h1>{t("myRequests.title")}</h1>
      <section className="card" aria-labelledby="phep">
        <h2 id="phep">{t("myRequests.balances")}</h2>
        {balances.length === 0 ? (
          <EmptyState>{t("myRequests.balancesEmpty")}</EmptyState>
        ) : (
          <ul className="list">
            {balances.map((b) => (
              <li key={b.leave_type_id}>
                {b.pending_minutes > 0
                  ? t("myRequests.balancePending", {
                      name: b.name,
                      hours: formatNumber(b.minutes / 60),
                      pending: formatNumber(b.pending_minutes / 60),
                    })
                  : t("myRequests.balance", { name: b.name, hours: formatNumber(b.minutes / 60) })}
              </li>
            ))}
          </ul>
        )}
      </section>
      <h2 id="don">{t("myRequests.list")}</h2>
      <p>
        <Link href="/app/attendance">{t("myRequests.new")}</Link>
        <br />
        <Link href="/app/don-cua-toi/vuot-han-muc">{t("otException.title")}</Link>
      </p>
      {page.items.length === 0 ? (
        <EmptyState>{t("myRequests.empty")}</EmptyState>
      ) : (
        <ul className="list" aria-labelledby="don">
          {page.items.map((r) => {
            const text = summary(r);
            return (
              <li key={`${r.type}:${r.id}`}>
                <StatusBadge tone={STATUS[r.status].tone}>{STATUS[r.status].label}</StatusBadge> {text}
                <br />
                <span className="muted">
                  {t("myRequests.sentAt", { time: formatDateTime(r.created_at) })}
                </span>
                {r.decision_note && <p>{t("myRequests.note", { note: r.decision_note })}</p>}
                {r.awaiting_consent && <p className="warn">{t("myRequests.awaitingConsent")}</p>}
                {r.status === "pending" && (
                  <div className="row row-actions">
                    {r.awaiting_consent && (
                      <ApiForm
                        action={["/api/app/ot-requests", r.id, "consent"].join("/")}
                        submit={t("myRequests.consent")}
                        success={t("myRequests.consented")}
                        confirm={{
                          title: t("myRequests.consentTitle"),
                          object: text,
                          consequence: t("myRequests.consentConsequence"),
                          confirmLabel: t("myRequests.consent"),
                          cancelLabel: t("myRequests.consentCancel"),
                        }}
                      />
                    )}
                    <ApiForm
                      action={["/api/app/me/requests", r.type, r.id, "cancel"].join("/")}
                      submit={t("myRequests.cancel")}
                      success={t("myRequests.cancelled")}
                      plain
                      confirm={{
                        title: t("myRequests.cancelTitle"),
                        object: text,
                        consequence: t("myRequests.cancelConsequence"),
                        confirmLabel: t("myRequests.cancelConfirm"),
                        cancelLabel: t("myRequests.cancelKeep"),
                      }}
                    />
                  </div>
                )}
                <CommentBlock
                  actor={actor}
                  base="/app/don-cua-toi"
                  params={params}
                  type={r.type}
                  id={r.id}
                  counts={counts}
                />
              </li>
            );
          })}
        </ul>
      )}
      <Pager base="/app/don-cua-toi" params={params} page={page} />
    </>
  );
}
