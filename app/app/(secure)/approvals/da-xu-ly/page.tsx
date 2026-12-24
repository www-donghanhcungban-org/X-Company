import type { Metadata } from "next";
import Link from "next/link";
import { APPROVAL_TYPE_LABEL, ApprovalTypeFilter, approvalTypeOf } from "@/app/components/approval-filter";
import { EmptyState, Pager, StatusBadge } from "@/app/components/ui";
import { dateParam, offsetOf, pageHref, type SearchParams } from "@/app/server/page-params";
import { requireSession } from "@/app/server/session";
import { decidedApprovals, type DecidedItem } from "@/lib/attendance/approvals";
import { addDays } from "@/lib/attendance/compute";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { EMPTY, formatDate, formatDateTime } from "@/lib/i18n/format";
import { localDate } from "@/lib/nen/time";

export const metadata: Metadata = { title: t("approvals.history.title") };

const BASE = "/app/approvals/da-xu-ly";
const RANGE_DAYS = 30;
const STATUS: Record<DecidedItem["status"], { label: string; tone: "ok" | "warn" | "err" }> = {
  approved: { label: t("approvals.history.status.approved"), tone: "ok" },
  rejected: { label: t("approvals.history.status.rejected"), tone: "err" },
  cancelled: { label: t("approvals.history.status.cancelled"), tone: "warn" },
};

export default async function DecidedPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requireSession();
  const params = await searchParams;
  const type = approvalTypeOf(params);
  const today = localDate(new Date());
  const asked = dateParam(params.den);
  const to = asked !== null && asked < today ? asked : today;
  const from = addDays(to, 1 - RANGE_DAYS);
  const page = await decidedApprovals(
    getPool(),
    actor,
    { type, from, to },
    { limit: 20, offset: offsetOf(params.offset) },
  );
  const at = (den: string) => pageHref(BASE, { loai: type ?? undefined, den }, 0);
  return (
    <>
      <p>
        <Link href="/app/approvals">{t("approvals.history.back")}</Link>
      </p>
      <h1>{t("approvals.history.title")}</h1>
      <p className="muted">{t("approvals.history.intro")}</p>
      <ApprovalTypeFilter base={BASE} current={type} keep={{ den: to === today ? undefined : to }} />
      <h2>{t("approvals.history.range", { from: formatDate(from), to: formatDate(to) })}</h2>
      <nav aria-label={t("approvals.history.rangeNav")} className="row row-actions">
        <Link className="btn" href={at(addDays(to, -RANGE_DAYS))}>
          {t("approvals.history.earlier")}
        </Link>
        {to < today && (
          <Link className="btn" href={at(addDays(to, RANGE_DAYS))}>
            {t("approvals.history.later")}
          </Link>
        )}
      </nav>
      {page.items.length === 0 ? (
        <EmptyState>{t("approvals.history.empty")}</EmptyState>
      ) : (
        <ul className="list">
          {page.items.map((i) => (
            <li key={`${i.type}:${i.id}`}>
              <span className="badge">{APPROVAL_TYPE_LABEL[i.type]}</span> <strong>{i.employeeName}</strong>{" "}
              <StatusBadge tone={STATUS[i.status].tone}>{STATUS[i.status].label}</StatusBadge>
              <br />
              {i.summary}
              <br />
              <span className="muted">
                {t("approvals.history.decided", {
                  name: i.decidedBy ?? EMPTY,
                  time: formatDateTime(i.decidedAt),
                })}
              </span>
              {i.note !== null && i.note !== "" && (
                <>
                  <br />
                  {t("approvals.history.note", { note: i.note })}
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <Pager
        base={BASE}
        params={{ loai: type ?? undefined, den: to === today ? undefined : to }}
        page={page}
        label={t("approvals.history.pager")}
      />
    </>
  );
}
