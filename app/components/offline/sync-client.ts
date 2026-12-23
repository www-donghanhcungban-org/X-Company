"use client";

import { t } from "@/lib/i18n/client-app";
import { isTimeoutError, SYNC_FETCH_TIMEOUT_MS } from "@/lib/nen/timeouts";
import {
  flush,
  parseRetryAfter,
  prune,
  RetryAfterError,
  type FlushReport,
  type ItemResult,
  type QueueItem,
  type QueueStore,
  type SendBatch,
} from "@/lib/offline/queue";

/** Lỗi mạng của trình duyệt ("Failed to fetch") → câu tiếng Việt; lý do này hiện trên giao diện (UX-STATE-005). */
function networkError(e: unknown): never {
  throw new Error(isTimeoutError(e) ? t("api.timeout") : t("syncClient.offline"));
}

/** Gửi lô lên /api/app/sync. Mất mạng → ném lỗi (giữ pending). 401 → ném lỗi (phiên hết hạn, giữ bản ghi). */
export function sendBatch(csrf: string): SendBatch {
  return async (items: QueueItem[]): Promise<ItemResult[]> => {
    const res = await fetch("/api/app/sync", {
      method: "POST",
      credentials: "same-origin",
      signal: AbortSignal.timeout(SYNC_FETCH_TIMEOUT_MS), // hết hạn → ném lỗi, bản ghi giữ pending
      headers: { "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({
        items: items.map((i) => ({ id: i.id, kind: i.kind, payload: i.payload, created_at: i.createdAt })),
      }),
    }).catch(networkError);
    if (res.status === 401) throw new Error(t("syncClient.sessionExpired"));
    if (!res.ok) {
      const wait = parseRetryAfter(res.headers.get("retry-after"));
      if (wait !== undefined)
        throw new RetryAfterError(t("syncClient.serverError", { status: res.status }), wait);
      throw new Error(t("syncClient.serverError", { status: res.status }));
    }
    // Thân đọc không được (cổng wifi trả HTML, đứt giữa chừng) → không có kết quả: `flush` giữ bản ghi để gửi lại.
    const body = (await res.json().catch(() => null)) as { results?: ItemResult[] } | null;
    return body?.results ?? [];
  };
}

/**
 * Một lượt đồng bộ + dọn bản đã xong. Mọi nơi gọi (nền, nút Đồng bộ, chấm công, đăng xuất) và mọi tab đi qua cùng khoá Web
 * Locks: lượt sau đọc lại kho sau khi lượt trước ghi xong, không gửi trùng hay ghi đè trạng thái của nhau.
 */
export async function syncQueue(store: QueueStore, csrf: string, force: boolean): Promise<FlushReport> {
  const run = async () => {
    const report = await flush(store, sendBatch(csrf), Date.now(), force);
    await prune(store);
    return report;
  };
  return (navigator.locks as LockManager | undefined)?.request("xc-sync", run) ?? run();
}
