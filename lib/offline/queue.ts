// Hàng chờ ngoại tuyến (SPEC-pwa) — logic THUẦN, không phụ thuộc IndexedDB/fetch để test bằng Node.
// Trạng thái hiển thị: pending "Đã lưu trên thiết bị" → (gửi 2xx) confirmed "Đã xác nhận" | needs_review "Chờ xác minh";
// lỗi tạm (mạng, 408, 429, 5xx) thử lại lùi luỹ thừa 1 s → 5 phút có jitter, tôn trọng Retry-After; lỗi 4xx khác → rejected, không thử lại.
// id của bản ghi chính là Idempotency-Key: gửi lại sau timeout không tạo bản ghi trùng ở server.
import { daysToMs, hoursToMs, minutesToMs, secondsToMs } from "../nen/units.ts";
import { t } from "../i18n/client-app.ts";

export type QueueState = "pending" | "confirmed" | "needs_review" | "rejected";
/** `task`: người làm chuyển trạng thái việc của mình, kèm `version` lúc bấm (lệch → máy chủ trả 409 → rejected có lý do). */
export type QueueKind = "attendance" | "task";

export interface QueueItem {
  id: string;
  userId: string;
  kind: QueueKind;
  payload: Record<string, unknown>;
  createdAt: string;
  attempts: number;
  nextAttemptAt: number;
  state: QueueState;
  lastError: string | null;
  reviewReason: string | null;
  /** Câu của máy chủ cho `reviewReason`; vắng = bản ghi lưu trước khi có trường này → hiện mã. */
  reviewText?: string | null;
  serverId: string | null;
  /** Lúc máy chủ nhận bản ghi (đồng hồ máy chủ khi nó báo, để so được với `asOf`); vắng = chưa gửi được, hoặc gửi bởi bản cũ. */
  sentAt?: string;
}

export interface QueueStore {
  all(): Promise<QueueItem[]>;
  put(item: QueueItem): Promise<void>;
  remove(id: string): Promise<void>;
}

export type ItemResult =
  | {
      id: string;
      ok: true;
      /** `rejected`: máy chủ có lần chấm này nhưng người quản lý đã bác. */
      status: "accepted" | "needs_review" | "rejected";
      reviewReason?: string | null;
      reviewText?: string | null;
      eventId?: string;
      /** Giờ máy chủ lúc xử lý xong bản ghi. */
      receivedAt?: string;
    }
  | {
      id: string;
      ok: false;
      httpStatus: number;
      code: string;
      message: string;
      /** Giây phải chờ do máy chủ yêu cầu (429 `Retry-After`). */
      retryAfterSec?: number;
    };

/** Gửi một lô; ném lỗi khi hỏng cả request (mất mạng) — mọi bản ghi giữ pending để thử lại. */
export type SendBatch = (items: QueueItem[]) => Promise<ItemResult[]>;

export const MAX_BACKOFF_MS = minutesToMs(5);
export const BATCH_SIZE = 50;

/** Trần tôn trọng `Retry-After`: máy chủ đòi chờ lâu hơn thì vẫn thử lại sau 1 giờ (không treo bản ghi vô hạn). */
export const MAX_RETRY_AFTER_MS = 3_600_000;

/** Mốc lùi luỹ thừa (chưa jitter) — trần của khoảng chờ. */
export function backoffMs(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.max(0, attempts - 1));
}

/** Máy chủ báo phải chờ (429/503 kèm `Retry-After`) — ném từ bộ gửi để `flush` tôn trọng. */
export class RetryAfterError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number,
  ) {
    super(message);
    this.name = "RetryAfterError";
  }
}

/** `Retry-After` dạng số giây hoặc ngày HTTP → mili giây (≥ 0, có trần); thiếu/sai → undefined. */
export function parseRetryAfter(
  value: string | null | undefined,
  now: number = Date.now(),
): number | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  if (/^\d+$/.test(v)) return Math.min(secondsToMs(Number(v)), MAX_RETRY_AFTER_MS);
  if (!/[A-Za-z]{3}/.test(v)) return undefined; // chuỗi số lạ (vd "-5") V8 vẫn đọc thành ngày — không tin
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.min(Math.max(0, at - now), MAX_RETRY_AFTER_MS);
}

/**
 * Khoảng chờ lần thử sau: "equal jitter" trong [mốc/2, mốc] để nhiều thiết bị cùng mất mạng không dồn request cùng lúc
 * (ARC-RES-002); có `retryAfterMs` thì không bao giờ sớm hơn máy chủ yêu cầu (cộng thêm ≤ 10%, tối đa 5 s).
 */
export function nextDelayMs(
  attempts: number,
  opts: { retryAfterMs?: number; random?: () => number } = {},
): number {
  const random = opts.random ?? Math.random;
  const cap = backoffMs(attempts);
  const jittered = Math.floor(cap / 2 + random() * (cap / 2));
  const ra = opts.retryAfterMs;
  if (ra === undefined || !Number.isFinite(ra) || ra < 0) return jittered;
  const wait = Math.min(ra, MAX_RETRY_AFTER_MS);
  return Math.max(wait + Math.floor(random() * Math.min(5000, wait * 0.1)), jittered);
}

export function isRetryable(httpStatus: number): boolean {
  return httpStatus === 0 || httpStatus === 408 || httpStatus === 429 || httpStatus >= 500;
}

export function newItem(
  userId: string,
  kind: QueueKind,
  payload: Record<string, unknown>,
  id: string,
  now: number = Date.now(),
): QueueItem {
  return {
    id,
    userId,
    kind,
    payload,
    createdAt: new Date(now).toISOString(),
    attempts: 0,
    nextAttemptAt: now,
    state: "pending",
    lastError: null,
    reviewReason: null,
    serverId: null,
  };
}

/** Lưu trước rồi mới gửi: dù tab đóng ngay, thao tác vẫn nằm trên thiết bị. */
export async function enqueue(store: QueueStore, item: QueueItem): Promise<void> {
  await store.put(item);
}

export interface FlushReport {
  sent: number;
  confirmed: number;
  needsReview: number;
  rejected: number;
  retried: number;
  networkError: boolean;
}

/** Gửi các bản ghi pending đến hạn (theo thứ tự tạo). `force` bỏ qua lùi thời gian (người dùng bấm Đồng bộ). */
export async function flush(
  store: QueueStore,
  send: SendBatch,
  now: number = Date.now(),
  force = false,
  random: () => number = Math.random,
): Promise<FlushReport> {
  const report: FlushReport = {
    sent: 0,
    confirmed: 0,
    needsReview: 0,
    rejected: 0,
    retried: 0,
    networkError: false,
  };
  const due = (await store.all())
    .filter((i) => i.state === "pending" && (force || i.nextAttemptAt <= now))
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  for (let i = 0; i < due.length; i += BATCH_SIZE) {
    const batch = due.slice(i, i + BATCH_SIZE);
    let results: ItemResult[];
    try {
      results = await send(batch);
    } catch (err) {
      report.networkError = true;
      const retryAfterMs = err instanceof RetryAfterError ? err.retryAfterMs : undefined;
      for (const item of batch) {
        item.attempts++;
        item.nextAttemptAt = now + nextDelayMs(item.attempts, { retryAfterMs, random });
        item.lastError = err instanceof Error ? err.message : t("syncClient.offline");
        await store.put(item);
        report.retried++;
      }
      return report;
    }
    report.sent += batch.length;
    const byId = new Map(results.map((r) => [r.id, r]));
    for (const item of batch) {
      const r = byId.get(item.id);
      if (!r) {
        item.attempts++;
        item.nextAttemptAt = now + nextDelayMs(item.attempts, { random });
        item.lastError = t("syncClient.noResult");
        report.retried++;
      } else if (r.ok && r.status === "rejected") {
        item.state = "rejected";
        item.lastError = r.reviewText ?? null;
        report.rejected++;
      } else if (r.ok) {
        item.state = r.status === "accepted" ? "confirmed" : "needs_review";
        item.reviewReason = r.reviewReason ?? null;
        item.reviewText = r.reviewText;
        item.serverId = r.eventId ?? null;
        item.sentAt = r.receivedAt ?? new Date(now).toISOString();
        item.lastError = null;
        if (item.state === "confirmed") report.confirmed++;
        else report.needsReview++;
      } else if (isRetryable(r.httpStatus) || r.retryAfterSec !== undefined) {
        item.attempts++;
        const retryAfterMs = r.retryAfterSec === undefined ? undefined : secondsToMs(r.retryAfterSec);
        item.nextAttemptAt = now + nextDelayMs(item.attempts, { retryAfterMs, random });
        item.lastError = r.message;
        report.retried++;
      } else {
        item.state = "rejected";
        item.lastError = r.message;
        report.rejected++;
      }
      await store.put(item);
    }
  }
  return report;
}

export interface QueueSummary {
  pending: number;
  needsReview: number;
  rejected: number;
  /** Lần gần nhất máy chủ nhận một bản ghi. */
  lastSentAt: string | null;
}

export function summarize(items: QueueItem[]): QueueSummary {
  return {
    pending: items.filter((i) => i.state === "pending").length,
    needsReview: items.filter((i) => i.state === "needs_review").length,
    rejected: items.filter((i) => i.state === "rejected").length,
    lastSentAt:
      items
        .flatMap((i) => i.sentAt ?? [])
        .sort()
        .at(-1) ?? null,
  };
}

/** Cửa sổ sự kiện "hôm nay" — cùng số giờ với TODAY_EVENTS_SQL (lib/today). */
const CLOCK_WINDOW_MS = hoursToMs(20);

/**
 * Lần bấm kế tiếp là Vào hay Ra ca (giao-dien-6): theo lần vào/ra mới nhất giữa máy chủ (`events`, đọc lúc `asOf`) và hàng
 * chờ trên thiết bị. Hàng chờ chỉ tính bản máy chủ chưa kể trong `events`: đang chờ gửi, hoặc vừa gửi sau `asOf`.
 */
export function nextClockKind(
  events: readonly { kind: string; at: string }[],
  items: readonly QueueItem[],
  asOf: string,
): "in" | "out" {
  const from = Date.parse(asOf) - CLOCK_WINDOW_MS;
  const last = items
    .filter((i) => i.state === "pending" || (i.sentAt !== undefined && i.sentAt > asOf))
    .map((i) => ({ kind: i.payload.kind, at: i.payload.device_time as string }))
    .filter((e) => Date.parse(e.at) >= from)
    .concat(events)
    .filter((e) => e.kind === "in" || e.kind === "out")
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .at(-1);
  return last?.kind === "in" ? "out" : "in";
}

/** Bỏ bản ghi máy chủ đã nhận từ hơn `keepMs` trước (tính từ lúc gửi: bản gửi muộn không biến mất ngay — `noteQueue`). Bản pending không bao giờ bị xoá ở đây; bản bị từ chối ở lại tới khi người dùng
 *  bấm Đã hiểu (họ cần biết lần chấm nào mất để gửi đề nghị sửa công). */
export async function prune(
  store: QueueStore,
  now: number = Date.now(),
  keepMs = daysToMs(7),
): Promise<number> {
  let n = 0;
  for (const i of await store.all()) {
    if (
      i.state !== "pending" &&
      i.state !== "rejected" &&
      now - Date.parse(i.sentAt ?? i.createdAt) > keepMs
    ) {
      await store.remove(i.id);
      n++;
    }
  }
  return n;
}

/** Bộ nhớ trong (test, chế độ thiết bị dùng chung — không lưu bền). */
export function memoryStore(): QueueStore & { items: Map<string, QueueItem> } {
  const items = new Map<string, QueueItem>();
  return {
    items,
    all: async () => [...items.values()].map((i) => ({ ...i })),
    put: async (i) => void items.set(i.id, { ...i }),
    remove: async (id) => void items.delete(id),
  };
}
