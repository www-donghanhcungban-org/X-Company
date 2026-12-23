"use client";

import { useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import type { DeviceInfo } from "@/lib/offline/device";
import type { QueueItem, QueueStore } from "@/lib/offline/queue";
import { reportClientError } from "../client-log";
import { syncErrorMessage } from "../messages";
import { noteDevice, openQueue, startDevice } from "./idb-store";
import { syncQueue } from "./sync-client";

interface SyncState {
  /** Nội dung hàng chờ; null = chưa đọc được. */
  items: QueueItem[] | null;
  err: string | null;
  /** Số bản chờ đã mất vì trình duyệt thu hồi dữ liệu trên thiết bị. */
  lost: number;
  dismissLost: () => unknown;
  /** Làm `work` trên hàng chờ (bỏ trống = chỉ đọc lại) rồi cập nhật `items`; lỗi vào `err`, không ném. */
  run: (work?: (store: QueueStore) => Promise<unknown>) => Promise<void>;
  sync: (force: boolean) => Promise<void>;
}

const noop = () => Promise.resolve();
const Ctx = createContext<SyncState>({
  items: null,
  err: null,
  lost: 0,
  dismissLost: noop,
  run: noop,
  sync: noop,
});
export const useSync = () => useContext(Ctx);

/**
 * Bộ đồng bộ nền của cả khu nội bộ (SPEC-pwa): gửi hàng chờ khi mở app ở BẤT KỲ màn nào, có mạng lại, trở lại foreground và
 * tới hạn thử lại. Gắn ở layout (trong SessionProvider) nên không phụ thuộc người dùng có vào màn Cá nhân hay không (giao-dien-2).
 */
export function SyncProvider({
  csrf,
  userId,
  device,
  children,
}: {
  csrf: string;
  userId: string;
  /** null = thiết bị dùng chung. */
  device: DeviceInfo | null;
  children: ReactNode;
}) {
  const [items, setItems] = useState<QueueItem[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [lost, setLost] = useState(0);
  const router = useRouter();

  const run = useCallback<SyncState["run"]>(
    async (work) => {
      try {
        const store = await openQueue(userId);
        if (work) {
          // Lần đọc đầu không chờ mạng: gửi có thể treo tới hạn 30 giây, trong lúc đó màn phải biết bản đang chờ (giao-dien-6).
          const saved = await store.all();
          setItems((cur) => cur ?? saved);
          await work(store);
        }
        const now = await store.all();
        setLost(noteDevice(userId, now));
        setItems(now);
        setErr(null);
      } catch (e) {
        reportClientError("đồng bộ/đọc hàng chờ thất bại", e);
        setErr(syncErrorMessage(e));
      }
    },
    [userId],
  );
  const sync = useCallback(
    (force: boolean) =>
      run(async (store) => {
        const r = await syncQueue(store, csrf, force);
        if (r.confirmed + r.needsReview + r.rejected > 0) router.refresh(); // dữ liệu trên màn đã cũ
      }),
    [run, csrf, router],
  );

  useEffect(() => {
    startDevice(userId, device).catch((e: unknown) =>
      reportClientError("dọn database người dùng khác thất bại", e),
    );
    // `device` là đối tượng mới sau mỗi lần làm mới trang; chỉ lần mở đầu tiên có nghĩa.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- lý do ở dòng trên
  }, [userId]);

  useEffect(() => {
    // Đồng bộ lần đầu sau khi gắn (không setState đồng bộ trong effect).
    const first = window.setTimeout(() => void sync(false), 0);
    const online = () => void sync(true);
    const visible = () => document.visibilityState === "visible" && void sync(false);
    window.addEventListener("online", online);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.clearTimeout(first);
      window.removeEventListener("online", online);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [sync]);

  // Hẹn lần thử kế theo mốc lùi gần nhất. Đang ngoại tuyến thì không hẹn: sự kiện `online` sẽ gửi.
  useEffect(() => {
    const due = (items ?? []).filter((i) => i.state === "pending").map((i) => i.nextAttemptAt);
    if (due.length === 0 || !navigator.onLine) return;
    const id = window.setTimeout(() => void sync(false), Math.max(1000, Math.min(...due) - Date.now()));
    return () => window.clearTimeout(id);
  }, [items, sync]);

  const dismissLost = () => setLost(noteDevice(userId, items ?? [], true));
  return <Ctx.Provider value={{ items, err, lost, dismissLost, run, sync }}>{children}</Ctx.Provider>;
}
