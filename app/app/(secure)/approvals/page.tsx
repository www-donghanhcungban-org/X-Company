import type { Metadata } from "next";
import Link from "next/link";
import { requireSession } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { pendingApprovalsPage, type BlockedReason } from "@/lib/attendance/approvals";
import { canSomewhere } from "@/lib/authz";
import { ApiForm } from "@/app/components/api-form";
import {
  APPROVAL_TYPE_LABEL,
  ApprovalTypeFilter,
  approvalTypeOf,
  NoApprovals,
} from "@/app/components/approval-filter";
import { CommentBlock, commentCounts } from "@/app/components/comment-block";
import { OnBehalfForms } from "@/app/components/onbehalf-forms";
import { ReviewSection } from "@/app/components/review-section";
import { Pager, StatusBadge } from "@/app/components/ui";
import { offsetOf, pageHref, type SearchParams } from "@/app/server/page-params";
import { formatDateTime } from "@/lib/i18n/format";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("approvals.title") };
/** Tham số trang của danh sách này; `offset` chung dễ lẫn với các danh sách khác trên cùng trang. */
const PAGE_PARAM = "don";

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
  const type = approvalTypeOf(params);
  const page = await pendingApprovalsPage(
    getPool(),
    actor,
    { limit: 20, offset: offsetOf(params[PAGE_PARAM]) },
    type,
  );
  const { items } = page;
  const counts = await commentCounts(actor, items);
  return (
    <>
      <h1>{t("approvals.title")}</h1>
      <p>
        <Link href="/app/approvals/da-xu-ly">{t("approvals.openHistory")}</Link>
      </p>
      <ApprovalTypeFilter base="/app/approvals" current={type} />
      {items.length === 0 ? (
        <NoApprovals
          offset={page.offset}
          first={pageHref("/app/approvals", params, 0, PAGE_PARAM)}
          text={type === null ? t("approvals.empty") : t("approvals.emptyType")}
        />
      ) : (
        <ul className="list">
          {items.map((i) => (
            <li key={`${i.type}:${i.id}`}>
              <span className="badge">{APPROVAL_TYPE_LABEL[i.type]}</span> <strong>{i.employeeName}</strong>
              <br />
              {i.summary}
              <br />
              <span className="muted">{t("approvals.sentAt", { time: formatDateTime(i.createdAt) })}</span>
              {i.dueAt !== null && (
                <>
                  <br />
                  <span className="muted">
                    {t("approvals.dueAt", { time: formatDateTime(i.dueAt) })}
                  </span>{" "}
                  {i.overdue && <StatusBadge tone="err">{t("approvals.overdue")}</StatusBadge>}
                  {i.dueSoon && <StatusBadge tone="warn">{t("approvals.dueSoon")}</StatusBadge>}
                </>
              )}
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
                    object: t("approvals.subject", {
                      type: APPROVAL_TYPE_LABEL[i.type],
                      name: i.employeeName,
                    }),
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
      <Pager
        base="/app/approvals"
        params={params}
        page={page}
        name={PAGE_PARAM}
        label={t("approvals.pager")}
      />
      {canSomewhere(actor, "attendance.approve") && (
        <>
          <ReviewSection actor={actor} params={params} />
          <OnBehalfForms actor={actor} params={params} />
        </>
      )}
    </>
  );
}
