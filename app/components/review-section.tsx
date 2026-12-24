// Mục "Chấm công cần xác minh" ở trang Phê duyệt (server component). `id="can-xac-minh"` là điểm neo cho trang khác liên kết tới.
import { ApiForm } from "@/app/components/api-form";
import { EmptyState, Pager } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { CLOCK_KIND_LABEL, reviewReasonText } from "@/lib/attendance/labels";
import { listReviews } from "@/lib/attendance/review";
import type { ActorContext } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDateTime } from "@/lib/i18n/format";

/** Tham số trang của danh sách này trên URL. */
const PAGE_PARAM = "xm";

export async function ReviewSection({ actor, params }: { actor: ActorContext; params: SearchParams }) {
  const page = await listReviews(getPool(), actor, { limit: 20, offset: offsetOf(params[PAGE_PARAM]) });
  return (
    <section aria-labelledby="can-xac-minh">
      <h2 id="can-xac-minh">{t("reviews.title")}</h2>
      {page.items.length === 0 ? (
        <EmptyState>{t("reviews.empty")}</EmptyState>
      ) : (
        <ul className="list" aria-labelledby="can-xac-minh">
          {page.items.map((r) => {
            const what = { kind: CLOCK_KIND_LABEL[r.kind] ?? r.kind, time: formatDateTime(r.deviceTime) };
            const shared = {
              action: ["/api/app/attendance/events", r.id, "review"].join("/"),
              plain: true,
            };
            const dialog = {
              object: t("reviews.object", { ...what, name: r.employeeName }),
              cancelLabel: t("reviews.keep"),
              reasonLabel: t("reviews.note"),
              reasonField: "note",
            };
            return (
              <li key={r.id}>
                <strong>{r.employeeName}</strong> · {t("reviews.item", what)}
                <br />
                {t("reviews.reason", { reason: reviewReasonText(r.reason) })}
                <br />
                <span className="muted">
                  {t("reviews.receivedAt", { time: formatDateTime(r.receivedAt) })}
                </span>
                {r.lockedToMe === "own" && <p className="warn">{t("reviews.locked")}</p>}
                {r.lockedToMe === "adjacent" && <p className="warn">{t("reviews.lockedAccept")}</p>}
                {r.lockedToMe !== "own" && (
                  <div className="row row-actions">
                    {r.lockedToMe === null && (
                      <ApiForm
                        {...shared}
                        submit={t("reviews.accept")}
                        success={t("reviews.accepted")}
                        values={{ decision: "accept" }}
                        confirm={{
                          ...dialog,
                          title: t("reviews.acceptTitle"),
                          consequence: t("reviews.acceptConsequence"),
                          confirmLabel: t("reviews.accept"),
                        }}
                      />
                    )}
                    <ApiForm
                      {...shared}
                      submit={t("reviews.reject")}
                      success={t("reviews.rejected")}
                      values={{ decision: "reject" }}
                      confirm={{
                        ...dialog,
                        title: t("reviews.rejectTitle"),
                        consequence: t("reviews.rejectConsequence"),
                        confirmLabel: t("reviews.reject"),
                      }}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <Pager base="/app/approvals" params={params} page={page} name={PAGE_PARAM} label={t("reviews.pager")} />
    </section>
  );
}
