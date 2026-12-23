"use client";

// Chấm công qua hàng chờ: lưu trên thiết bị trước (id = Idempotency-Key) rồi đồng bộ ngay nếu có mạng.
import { memoryStore, newItem, type QueueItem, type QueueState, type QueueStore } from "@/lib/offline/queue";
import { reportClientError } from "../client-log";
import { openQueue } from "./idb-store";
import { syncQueue } from "./sync-client";

export interface SubmitOutcome {
  state: QueueState;
  reason?: string | null;
}

/**
 * Không lưu được trên thiết bị (bộ nhớ đầy, bị chặn) → vẫn gửi ngay với cùng id qua kho trong bộ nhớ; gửi cũng hỏng thì ném
 * lỗi lưu trữ để giao diện báo — không bao giờ khai "đã lưu" khi chưa lưu (giao-dien-4). `onSaved` gọi ngay khi đã lưu xong,
 * trước lúc gửi: lượt gửi có thể phải chờ lượt đồng bộ nền đang chạy.
 */
export async function submitAttendance(
  userId: string,
  csrf: string,
  input: {
    kind: "in" | "out" | "break_start" | "break_end";
    source: "gps" | "qr" | "kiosk";
    qr?: string;
  },
  onSaved?: () => void,
): Promise<SubmitOutcome> {
  const item = newItem(
    userId,
    "attendance",
    { ...input, device_time: new Date().toISOString() },
    crypto.randomUUID(),
  );
  let store: QueueStore;
  let saveError: unknown = null;
  try {
    store = await openQueue(userId);
    await store.put(item);
  } catch (e) {
    reportClientError("lưu lần chấm công trên thiết bị thất bại", e);
    saveError = e;
    store = memoryStore();
    await store.put(item);
  }
  if (saveError === null) onSaved?.();
  let after: QueueItem | undefined;
  try {
    await syncQueue(store, csrf, true);
    after = (await store.all()).find((i) => i.id === item.id);
  } catch (e) {
    reportClientError("gửi lần chấm công vừa lưu thất bại", e); // bản ghi vẫn nằm trong hàng chờ
  }
  const { state, reviewReason, reviewText, lastError } = after ?? item;
  if (state === "pending" && saveError !== null) throw saveError;
  return { state, reason: state === "needs_review" ? (reviewText ?? reviewReason) : lastError };
}
