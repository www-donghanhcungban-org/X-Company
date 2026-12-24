import type { Metadata } from "next";
import { requireSession } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { pendingApprovals, type BlockedReason } from "@/lib/attendance/approvals";
import { canSomewhere } from "@/lib/authz";
import { ApiForm } from "@/app/components/api-form";
import { CommentBlock, commentCounts } from "@/app/components/comment-block";
import { OnBehalfForms } from "@/app/components/onbehalf-forms";
import { ReviewSection } from "@/app/components/review-section";
import type { SearchParams } from "@/app/server/page-params";
import { formatDateTime } from "@/lib/i18n/format";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("approvals.title") };
const TYPE: Record<string, string> = {
  leave: t("approvals.type.leave"),
  ot: t("approvals.type.ot"),
  adjustment: t("approvals.type.adjustment"),
  timesheet: t("approvals.type.timesheet"),
  trip: t("approvals.type.trip"),
};

const BLOCKED: Record<BlockedReason, (name: string) => string> = {
  awaiting_consent: (name) => t("approvals.blocked.awaiting_consent", { name }),
  needs_ot_exception: () => t("approvals.blocked.needs_ot_exception"),
  ot_limit_no_basis: () => t("approvals.blocked.ot_limit_no_basis"),
  leave_balance: () => t("approvals.blocked.leave_balance"),
  leave_overlap: () => t("approvals.blocked.leave_overlap"),
  locked_period: () => t("approvals.blocked.locked_period"),
};

export default async function ApprovalsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requireSession();
  const params = await searchParams;
  const items = await pendingApprovals(getPool(), actor);
  const counts = await commentCounts(actor, items);
  return (
    <>
      <h1>{t("approvals.title")}</h1>
      {items.length === 0 ? (
        <p className="muted">{t("approvals.empty")}</p>
      ) : (
        <ul className="list">
          {items.map((i) => (
            <li key={`${i.type}:${i.id}`}>
              <span className="badge">{TYPE[i.type]}</span> <strong>{i.employeeName}</strong>
              <br />
              {i.summary}
              <br />
              <span className="muted">{t("approvals.sentAt", { time: formatDateTime(i.createdAt) })}</span>
              {i.blockedReason !== null && <p className="warn">{BLOCKED[i.blockedReason](i.employeeName)}</p>}
              <div className="row row-actions">
                {i.blockedReason === null && (
                  <ApiForm
                    action={["/api/app/approvals", i.type, i.id, "approve"].join("/")}
                    submit={t("approvals.approve")}
                    success={t("approvals.approved")}
                    values={{ note: null }}
                  />
                )}
                <ApiForm
                  action={["/api/app/approvals", i.type, i.id, "reject"].join("/")}
                  submit={t("approvals.reject")}
                  success={t("approvals.rejected")}
                  plain
                  confirm={{
                    title: t("approvals.rejectTitle"),
                    object: t("approvals.subject", { type: TYPE[i.type] ?? i.type, name: i.employeeName }),
                    consequence: t("approvals.rejectConsequence"),
                    confirmLabel: t("approvals.rejectConfirm"),
                    cancelLabel: t("approvals.rejectCancel"),
                    reasonLabel: t("approvals.rejectReason"),
                    reasonField: "note",
                  }}
                />
              </div>
              <CommentBlock
                actor={actor}
                base="/app/approvals"
                params={params}
                type={i.type}
                id={i.id}
                counts={counts}
              />
            </li>
          ))}
        </ul>
      )}
      {canSomewhere(actor, "attendance.approve") && (
        <>
          <ReviewSection actor={actor} params={params} />
          <OnBehalfForms actor={actor} params={params} />
        </>
      )}
    </>
  );
}
