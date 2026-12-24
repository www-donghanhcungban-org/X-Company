import type { Metadata } from "next";
import { ApiForm } from "@/app/components/api-form";
import { EmptyState, Pager } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { listApprovedLeave } from "@/lib/attendance/leave-admin";
import { canManagePeriods } from "@/lib/attendance/period-view";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDateTime, formatNumber } from "@/lib/i18n/format";

export const metadata: Metadata = { title: t("approvedLeave.title") };

export default async function ApprovedLeavePage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess("attendance.approve");
  const params = await searchParams;
  const page = await listApprovedLeave(getPool(), actor, { limit: 20, offset: offsetOf(params.offset) });
  const reissue = canManagePeriods(actor);
  return (
    <>
      <h1>{t("approvedLeave.title")}</h1>
      <p>{t("approvedLeave.intro")}</p>
      {page.items.length === 0 ? (
        <EmptyState>{t("approvedLeave.empty")}</EmptyState>
      ) : (
        <ul className="list" aria-label={t("approvedLeave.listLabel")}>
          {page.items.map((r) => {
            const detail = t("approvedLeave.detail", {
              type: r.leaveType,
              from: formatDateTime(r.startAt),
              to: formatDateTime(r.endAt),
              minutes: formatNumber(r.minutes),
            });
            const blocked = r.lockedPeriod !== null && !reissue;
            return (
              <li key={r.id}>
                <strong>{t("approvedLeave.employee", { code: r.employeeCode, name: r.employeeName })}</strong>
                <br />
                {detail}
                {r.lockedPeriod !== null && (
                  <p className="warn">
                    {blocked
                      ? t("approvedLeave.lockedNoRight", { code: r.lockedPeriod })
                      : t("approvedLeave.locked", { code: r.lockedPeriod })}
                  </p>
                )}
                {!blocked && (
                  <div className="row row-actions">
                    <ApiForm
                      action={["/api/app/leave-requests", r.id, "cancel"].join("/")}
                      submit={t("approvedLeave.cancel")}
                      success={t("approvedLeave.cancelled")}
                      plain
                      confirm={{
                        title: t("approvedLeave.confirmTitle"),
                        object: t("approvedLeave.confirmObject", { name: r.employeeName, detail }),
                        consequence: t("approvedLeave.consequence"),
                        confirmLabel: t("approvedLeave.confirm"),
                        cancelLabel: t("approvedLeave.keep"),
                        reasonLabel: t("approvedLeave.reason"),
                        reasonField: "reason",
                      }}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <Pager base="/app/quan-ly/don-nghi" params={params} page={page} />
    </>
  );
}
