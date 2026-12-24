"use client";

import { useRef, useState } from "react";
import { t } from "@/lib/i18n/client-app";
import { summarize } from "@/lib/offline/queue";
import { logoutPlan } from "@/lib/offline/device";
import { api } from "./api";
import { useConfirm, type ConfirmRequest } from "./confirm-dialog";
import { reportClientError } from "./client-log";
import { useRestoreFocus } from "./focus";
import { syncErrorMessage } from "./messages";
import { leaveDevice, openQueue, readDrafts } from "./offline/idb-store";
import { syncQueue } from "./offline/sync-client";
import { useSession } from "./session-context";

/** Chữ do trang (server) dịch sẵn, xem app/server/logout-text.ts: không nằm trong JS tải về của mọi trang nội bộ. */
export interface LogoutText {
  button: string;
  cancelled: string;
  /** Mẫu còn chỗ `{reason}`. */
  failed: string;
  discard: ConfirmRequest;
  /** Vắng = không đồng bộ được từ trang này (còn mật khẩu tạm): luôn hỏi trước khi xoá, không đếm. */
  sync?: ConfirmRequest & {
    /** Mẫu còn chỗ `{count}`. */
    pending: string;
    draft: string;
  };
}

/** Đăng xuất (AT12): còn bản chưa gửi → hỏi đồng bộ hay xoá (xác nhận 2 lần); đăng xuất xong mới xoá DB thiết bị. */
export function LogoutButton({ text }: { text: LogoutText }) {
  const { csrf, userId } = useSession();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const { ask, dialog } = useConfirm();
  const button = useRef<HTMLButtonElement>(null);
  useRestoreFocus(busy, button);

  /** Thứ sẽ mất nếu đăng xuất ngay (để nêu trong hộp thoại xoá); null = không còn gì chưa gửi. */
  async function unsent(sync: NonNullable<LogoutText["sync"]>): Promise<string | null> {
    const lost = Object.keys(readDrafts(userId)).length > 0 ? [sync.draft] : [];
    const pending = (n: number) => sync.pending.replace("{count}", `${n}`);
    try {
      const store = await openQueue(userId);
      let plan = logoutPlan(summarize(await store.all()));
      if (plan.needsConfirmation) {
        if ((await ask({ ...sync, object: pending(plan.pending) })).confirmed) {
          await syncQueue(store, csrf, true);
          plan = logoutPlan(summarize(await store.all()));
        }
      }
      if (plan.needsConfirmation) lost.push(pending(plan.pending));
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
    const object = text.sync ? await unsent(text.sync) : undefined;
    if (object !== null && !(await ask({ ...text.discard, object })).confirmed) {
      setBusy(false);
      setMsg(text.cancelled);
      return;
    }
    const r = await api("POST", "/api/app/auth/logout", { csrf, body: {} });
    // 401 = phiên đã hết ở máy chủ, coi như đã đăng xuất. Lỗi khác: phiên còn sống → giữ nguyên dữ liệu và báo rõ.
    if (r.ok || r.status === 401) return leaveDevice(userId);
    setBusy(false);
    setMsg(text.failed.replace("{reason}", r.error ?? t("common.actionFailed")));
  }

  return (
    <section className="card">
      <button ref={button} className="btn" disabled={busy} onClick={() => void logout()}>
        {text.button}
      </button>
      <p role="status">{msg}</p>
      {dialog}
    </section>
  );
}
