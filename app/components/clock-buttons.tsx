"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n/client-app";
import { nextClockKind } from "@/lib/offline/queue";
import { reportClientError } from "./client-log";
import { KIND_LABEL } from "./labels";
import { syncErrorMessage } from "./messages";
import { useSession } from "./session-context";
import { submitAttendance, type SubmitOutcome } from "./offline/attendance-submit";
import { useSync } from "./offline/sync-provider";

const LABEL: Record<SubmitOutcome["state"], string> = {
  confirmed: t("clock.confirmed"),
  needs_review: t("clock.needs_review"),
  pending: t("clock.pending"),
  rejected: t("clock.rejected"),
};

/** Nút Vào/Ra ca (SPEC-pwa): vùng bấm lớn; trạng thái Đã lưu trên thiết bị / Đã gửi / Đã xác nhận. `events` là lần chấm máy
 *  chủ biết lúc `asOf`; gộp với hàng chờ để vào ca khi mất mạng thì nút thành Ra ca ngay. */
export function ClockButtons({ events, asOf }: { events: { kind: string; at: string }[]; asOf: string }) {
  const { items, err, rev, run } = useSync();
  const nextKind = nextClockKind(events, items ?? [], asOf);
  const { csrf, userId } = useSession();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const reading = items === null && err === null; // chưa biết hàng chờ thì chưa biết lần kế là Vào hay Ra ca
  const [msg, setMsg] = useState<{ text: string; cls: string } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);

  // Nút vô hiệu trong lúc gửi nên mất focus (về <body>): sau khi nút bật lại (và khi `nextKind` đổi sau refresh), trả focus
  // về chính nút này — nó đã thành Ra ca/Vào ca (AUD-A11Y-002).
  useEffect(() => {
    if (!busy && refocus.current) {
      refocus.current = false;
      button.current?.focus();
    }
  }, [busy, nextKind]);

  // Hàng chờ vừa được gửi ở nền → danh sách lần chấm trên màn đã cũ.
  const seen = useRef(rev);
  useEffect(() => {
    if (seen.current === rev) return;
    seen.current = rev;
    router.refresh();
  }, [rev, router]);

  async function clock(kind: "in" | "out") {
    setBusy(true);
    try {
      const label = KIND_LABEL[kind] ?? kind;
      const r = await submitAttendance(userId, csrf, { kind, source: "gps" }, () =>
        setMsg({ text: t("clock.result", { kind: label, state: t("clock.sending") }), cls: "muted" }),
      );
      const params = { kind: label, state: LABEL[r.state] };
      setMsg({
        text: r.reason
          ? t("clock.resultWithReason", { ...params, reason: r.reason })
          : t("clock.result", params),
        cls: r.state === "confirmed" ? "ok" : r.state === "rejected" ? "err" : "warn",
      });
      if (r.state !== "pending") router.refresh();
    } catch (e) {
      reportClientError("chấm công thất bại", e);
      setMsg({ text: syncErrorMessage(e), cls: "err" });
    }
    await run(); // đọc lại hàng chờ trước khi mở nút: nút bật lại đã là Ra ca/Vào ca đúng
    refocus.current = true;
    setBusy(false);
  }

  return (
    <div>
      <div className="row">
        <button
          ref={button}
          className="btn btn-primary btn-big"
          disabled={busy || reading}
          onClick={() => clock(nextKind)}
        >
          {KIND_LABEL[nextKind]}
        </button>
      </div>
      <p role="status" aria-live="polite" className={msg?.cls}>
        {msg?.text}
      </p>
    </div>
  );
}
