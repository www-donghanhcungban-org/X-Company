"use client";

import Link from "next/link";
import { t } from "@/lib/i18n/client-app";
import { formatDateTime } from "@/lib/i18n/format";
import { summarize, type QueueItem } from "@/lib/offline/queue";
import { focusAfterRemoval } from "./focus";
import { EVENT_STATUS, KIND_LABEL } from "./labels";
import { useSync } from "./offline/sync-provider";

/** Trạng thái đồng bộ + nút Đồng bộ (SPEC-pwa); việc tự đồng bộ nằm ở SyncProvider. */
export function SyncStatus() {
  const { items, err, run, sync } = useSync();
  return (
    <SyncStatusView
      items={items}
      err={err}
      onSync={() => void sync(true)}
      onDismiss={(id) => void run((store) => store.remove(id))}
    />
  );
}

/** Phần hiển thị thuần: số bản, lần gửi gần nhất, và từng bản bị từ chối/chờ xác minh kèm lý do (AC-PWA-03). */
export function SyncStatusView({
  items,
  err,
  onSync,
  onDismiss,
}: {
  items: QueueItem[] | null;
  err: string | null;
  onSync: () => void;
  onDismiss: (id: string) => void;
}) {
  const s = items && summarize(items);
  const flagged = (items ?? []).filter((i) => i.state === "rejected" || i.state === "needs_review");
  return (
    <section className="card" aria-labelledby="dong-bo">
      <h2 id="dong-bo">{t("sync.heading")}</h2>
      <p role="status" aria-live="polite">
        {s ? (
          <>
            {t("sync.pending")} <strong>{s.pending}</strong> · {t("sync.needsReview")} {s.needsReview} ·{" "}
            {t("sync.rejected")} {s.rejected}
            {s.lastSentAt && <> · {t("sync.lastSent", { at: formatDateTime(s.lastSentAt) })}</>}
          </>
        ) : (
          !err && t("sync.checking")
        )}
      </p>
      {flagged.length > 0 && (
        <>
          <ul className="list">
            {flagged.map((i) => (
              <li key={i.id}>
                {KIND_LABEL[i.payload.kind as string]} · {formatDateTime(i.createdAt)} ·{" "}
                <span className={`badge ${EVENT_STATUS[i.state]?.cls}`}>{EVENT_STATUS[i.state]?.label}</span>{" "}
                {i.lastError ?? i.reviewReason}{" "}
                <button
                  className="btn"
                  onClick={(e) => {
                    focusAfterRemoval(e.currentTarget);
                    onDismiss(i.id);
                  }}
                >
                  {t("sync.dismiss")}
                </button>
              </li>
            ))}
          </ul>
          <p>
            <Link href="/app/attendance">{t("sync.adjustLink")}</Link>
          </p>
        </>
      )}
      {err && (
        <p role="alert" className="err">
          {err}
        </p>
      )}
      <button className="btn" onClick={onSync}>
        {t("sync.button")}
      </button>
    </section>
  );
}
