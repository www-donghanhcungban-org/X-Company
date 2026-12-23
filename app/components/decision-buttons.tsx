"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n/client-app";
import { api } from "./api";
import { focusAfterRemoval, focusPageHeading, useRestoreFocus } from "./focus";
import { useConfirm } from "./confirm-dialog";
import { useSession } from "./session-context";

/** Duyệt / từ chối — luôn trực tuyến (SPEC-pwa: phê duyệt không làm ngoại tuyến). Từ chối bắt buộc lý do. */
export function DecisionButtons({ type, id, subject }: { type: string; id: string; subject?: string }) {
  const { csrf } = useSession();
  const { ask, dialog } = useConfirm();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const box = useRef<HTMLDivElement>(null);
  const pressed = useRef<HTMLButtonElement | null>(null);
  useRestoreFocus(busy, pressed); // thất bại → focus về nút vừa bấm thay vì <body>

  const conflict = useRef(false);
  useEffect(
    () => () => {
      if (conflict.current) focusPageHeading(); // đơn đã được người khác xử lý: mục bị gỡ sau khi làm mới
    },
    [],
  );

  async function decide(decision: "approve" | "reject") {
    let note: string | null = null;
    if (decision === "reject") {
      const r = await ask({
        title: t("approvals.rejectTitle"),
        object: subject,
        consequence: t("approvals.rejectConsequence"),
        reasonLabel: t("approvals.rejectReason"),
        confirmLabel: t("approvals.rejectConfirm"),
        cancelLabel: t("approvals.rejectCancel"),
      });
      if (!r.confirmed) return;
      note = r.reason ?? null;
    }
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    const r = await api("POST", `/api/app/approvals/${type}/${id}/${decision}`, { csrf, body: { note } });
    sending.current = false;
    setBusy(false);
    if (r.ok) {
      // Mục đã xử lý sắp biến mất khỏi danh sách → đưa focus sang mục kế trước khi làm mới (AUD-A11Y-002).
      focusAfterRemoval(box.current);
      router.refresh();
    } else {
      setError(r.error ?? t("common.actionFailed"));
      conflict.current = r.status === 409; // trạng thái trên màn đã cũ → tải lại danh sách
      if (conflict.current) router.refresh();
    }
  }

  return (
    <div ref={box} className="row row-actions">
      <button
        className="btn btn-primary"
        disabled={busy}
        aria-busy={busy}
        onClick={(e) => {
          pressed.current = e.currentTarget;
          void decide("approve");
        }}
      >
        {t("approvals.approve")}
      </button>
      <button
        className="btn"
        disabled={busy}
        aria-busy={busy}
        onClick={(e) => {
          pressed.current = e.currentTarget;
          void decide("reject");
        }}
      >
        {t("approvals.reject")}
      </button>
      {error && (
        <span role="alert" className="err">
          {error}
        </span>
      )}
      {dialog}
    </div>
  );
}
