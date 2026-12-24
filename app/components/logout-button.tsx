"use client";

import { useRef, useState } from "react";
import { t } from "@/lib/i18n/client-app";
import { summarize } from "@/lib/offline/queue";
import { logoutPlan } from "@/lib/offline/device";
import { api } from "./api";
import { useConfirm } from "./confirm-dialog";
import { reportClientError } from "./client-log";
import { useRestoreFocus } from "./focus";
import { syncErrorMessage } from "./messages";
import { leaveDevice, openQueue, readDrafts } from "./offline/idb-store";
import { syncQueue } from "./offline/sync-client";
import { useSession } from "./session-context";

/** Đăng xuất (AT12): còn bản chưa gửi → hỏi đồng bộ hay xoá (xác nhận 2 lần); đăng xuất xong mới xoá DB thiết bị. */
export function LogoutButton() {
  const { csrf, userId } = useSession();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const { ask, dialog } = useConfirm();
  const button = useRef<HTMLButtonElement>(null);
  useRestoreFocus(busy, button);

  /** Thứ sẽ mất nếu đăng xuất ngay (để nêu trong hộp thoại xoá); null = không còn gì chưa gửi. */
  async function unsent(): Promise<string | null> {
    const lost = Object.keys(readDrafts(userId)).length > 0 ? [t("logout.draftObject")] : [];
    try {
      const store = await openQueue(userId);
      let plan = logoutPlan(summarize(await store.all()));
      if (plan.needsConfirmation) {
        const sync = await ask({
          title: t("logout.syncTitle"),
          object: t("logout.pendingObject", { count: plan.pending }),
          consequence: t("logout.syncConsequence"),
          confirmLabel: t("logout.syncConfirm"),
          cancelLabel: t("logout.syncCancel"),
        });
        if (sync.confirmed) {
          await syncQueue(store, csrf, true);
          plan = logoutPlan(summarize(await store.all()));
        }
      }
      if (plan.needsConfirmation) lost.push(t("logout.pendingObject", { count: plan.pending }));
    } catch (e) {
      // Không đọc được hàng chờ: không biết còn gì → nêu lỗi và để người dùng quyết, không khoá đường đăng xuất.
      reportClientError("đọc/đồng bộ hàng chờ trước khi đăng xuất thất bại", e);
      lost.push(syncErrorMessage(e));
    }
    return lost.length > 0 ? lost.join(" · ") : null;
  }

  async function logout() {
    setBusy(true);
    setMsg(null);
    const object = await unsent();
    if (object !== null) {
      const discard = await ask({
        title: t("logout.discardTitle"),
        object,
        consequence: t("logout.discardConsequence"),
        confirmLabel: t("logout.discardConfirm"),
        cancelLabel: t("logout.discardCancel"),
      });
      if (!discard.confirmed) {
        setBusy(false);
        setMsg(t("logout.cancelled"));
        return;
      }
    }
    const r = await api("POST", "/api/app/auth/logout", { csrf, body: {} });
    // 401 = phiên đã hết ở máy chủ, coi như đã đăng xuất. Lỗi khác: phiên còn sống → giữ nguyên dữ liệu và báo rõ.
    if (r.ok || r.status === 401) return leaveDevice(userId);
    setBusy(false);
    setMsg(t("logout.failed", { reason: r.error ?? t("common.actionFailed") }));
  }

  return (
    <section className="card">
      <button ref={button} className="btn" disabled={busy} onClick={() => void logout()}>
        {t("logout.button")}
      </button>
      <p role="status">{msg}</p>
      {dialog}
    </section>
  );
}
