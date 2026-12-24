"use client";

import { useEffect, useSyncExternalStore } from "react";
import { t } from "@/lib/i18n/client-app";
import { api } from "./api";
import { reportClientError } from "./client-log";
import { PUSH_CHANGED } from "./push-changed";

const subscribe = (cb: () => void) => {
  window.addEventListener("online", cb);
  window.addEventListener("offline", cb);
  return () => {
    window.removeEventListener("online", cb);
    window.removeEventListener("offline", cb);
  };
};

/** Trình duyệt đã bật thông báo đẩy từ trước: gắn đăng ký sang phiên này; máy chủ không nhận (người khác bật, máy dùng chung, kênh tắt) → huỷ. */
async function refreshPush(reg: ServiceWorkerRegistration, csrf: string): Promise<void> {
  const sub = await reg.pushManager?.getSubscription();
  if (!sub) return;
  const r = await api<{ subscribed: boolean }>("POST", "/api/app/push-subscriptions", {
    csrf,
    body: { ...sub.toJSON(), refresh: true },
  });
  if (r.data?.subscribed !== false) return;
  await sub.unsubscribe();
  window.dispatchEvent(new Event(PUSH_CHANGED)); // trang cài đặt có thể đã đọc trạng thái trước đó
}

/** Đăng ký service worker cho phạm vi /app/ (chỉ HTTPS hoặc localhost — trình duyệt tự chặn ngoài ra), và hiện dải
 *  "Đang ngoại tuyến" khi mất mạng (AUD-A11Y-008). Tải lại khi mất mạng: SW trả `/offline.html` (trang /app/** là
 *  `private, no-store` nên không có bản lưu để hiển thị dữ liệu cũ). */
export function ServiceWorkerRegister({ csrf }: { csrf: string }) {
  const online = useSyncExternalStore(
    subscribe,
    () => navigator.onLine,
    () => true,
  );
  useEffect(() => {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker
        .register("/sw.js", { scope: "/app/" })
        .then((reg) => refreshPush(reg, csrf))
        .catch((e: unknown) => reportClientError("đăng ký service worker thất bại", e));
    }
  }, [csrf]);
  // Vùng role=status luôn có mặt (rỗng khi online) để trình đọc màn hình thông báo khi nội dung đổi.
  return (
    <p role="status" className="net-banner">
      {online ? "" : t("netStatus.offline")}
    </p>
  );
}
