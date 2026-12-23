import type { Metadata } from "next";
import { ApiForm } from "@/app/components/api-form";
import { EVENT_STATUS, KIND_LABEL } from "@/app/components/labels";
import { QrField } from "@/app/components/qr-client";
import { EmptyState, StatusBadge } from "@/app/components/ui";
import { reviewReasonText } from "@/app/server/review-reasons";
import { requireSession } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDateTime } from "@/lib/i18n/format";
import { nextClockKind } from "@/lib/offline/queue";
import { recentEvents } from "@/lib/today";

export const metadata: Metadata = { title: t("qr.scanTitle") };

/** Trang mở từ camera sau khi quét QR ở địa điểm. Gửi thẳng (không qua hàng chờ): mã hết hạn thì báo quét lại, không lưu. */
export default async function ScanPage() {
  const { actor } = await requireSession();
  if (!actor.employeeId)
    return (
      <>
        <h1>{t("qr.scanTitle")}</h1>
        <p>{t("qr.noEmployee")}</p>
      </>
    );
  const events = await recentEvents(getPool(), actor.employeeId);
  const next = nextClockKind(events, [], new Date().toISOString());
  return (
    <>
      <h1>{t("qr.scanTitle")}</h1>
      <p>{t("qr.scanIntro")}</p>
      <noscript>
        <p className="err">{t("qr.scanNoScript")}</p>
      </noscript>
      <div className="qr-actions">
        {[next, next === "in" ? "out" : "in"].map((kind) => (
          <ApiForm
            key={kind}
            action="/api/app/attendance/events"
            submit={KIND_LABEL[kind]!}
            success={t("qr.sent")}
            values={{ kind, source: "qr" }}
            plain={kind !== next}
          >
            <QrField />
          </ApiForm>
        ))}
      </div>
      <h2 id="gan-day">{t("qr.recent")}</h2>
      {events.length === 0 ? (
        <EmptyState>{t("qr.recentEmpty")}</EmptyState>
      ) : (
        <ul className="list" aria-labelledby="gan-day">
          {events.toReversed().map((e) => (
            <li key={`${e.kind}:${e.at}`}>
              {KIND_LABEL[e.kind] ?? e.kind} · {formatDateTime(e.at)} ·{" "}
              <StatusBadge tone={e.status === "accepted" ? "ok" : "warn"}>
                {EVENT_STATUS[e.status]?.label ?? e.status}
              </StatusBadge>
              {e.reviewReason && <span className="muted"> ({reviewReasonText(e.reviewReason)})</span>}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
