"use client";

// Kho IndexedDB cho hàng chờ (trình duyệt). Database theo người dùng; nâng cấp lược đồ giữ bản ghi chờ.
import {
  dbNameFor,
  DEVICE_KEY,
  foreignDatabases,
  markDevice,
  migrateItem,
  noteQueue,
  parseMarker,
  putDraft,
  SCHEMA_VERSION,
  type DeviceInfo,
} from "@/lib/offline/device";
import type { Drafts } from "@/lib/offline/drafts.pure";
import { memoryStore, type QueueItem, type QueueStore } from "@/lib/offline/queue";
import { newIdempotencyKey } from "../api";
import { reportClientError } from "../client-log";

const STORE = "queue";

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** Ghi chỉ chắc chắn khi giao dịch COMMIT: quota có thể lộ sau `onsuccess` của request (onabort) — giao-dien-4. */
function commit(store: IDBObjectStore): Promise<void> {
  const tx = store.transaction;
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

async function openDisk(userId: string): Promise<QueueStore> {
  const open = indexedDB.open(dbNameFor(userId), SCHEMA_VERSION);
  open.onupgradeneeded = (ev) => {
    const db = open.result;
    if (!db.objectStoreNames.contains(STORE)) {
      db.createObjectStore(STORE, { keyPath: "id" });
      return;
    }
    // Chuyển đổi bản ghi cũ tại chỗ — không drop store (bản chưa gửi phải còn).
    const store = open.transaction!.objectStore(STORE);
    const cursorReq = store.openCursor();
    cursorReq.onsuccess = () => {
      const c = cursorReq.result;
      if (!c) return;
      c.update(migrateItem(ev.oldVersion, c.value as Record<string, unknown>));
      c.continue();
    };
  };
  const db = await req(open);
  db.onversionchange = () => db.close(); // tab khác đăng xuất/xoá database: nhường ngay, không chặn
  const tx = (mode: IDBTransactionMode) => db.transaction(STORE, mode).objectStore(STORE);
  return {
    all: () => req(tx("readonly").getAll() as IDBRequest<QueueItem[]>),
    put: (item) => {
      const s = tx("readwrite");
      s.put(item);
      return commit(s);
    },
    remove: (id) => {
      const s = tx("readwrite");
      s.delete(id);
      return commit(s);
    },
  };
}

/** Xoá một database; bị kết nối khác giữ (onblocked) hay trình duyệt chặn thì ghi nhận và đi tiếp, không treo người gọi. */
async function drop(name: string): Promise<void> {
  try {
    const r = indexedDB.deleteDatabase(name);
    await new Promise<void>((resolve, reject) => {
      r.onsuccess = () => resolve();
      r.onerror = () => reject(r.error);
      r.onblocked = () => reject(new Error("blocked"));
    });
  } catch (e) {
    reportClientError("xoá database trên thiết bị thất bại", e);
  }
}

/** Thiết bị dùng chung: hàng chờ chỉ nằm trong bộ nhớ của trang, mất khi đóng trang. */
let shared = false;
let memory: Promise<QueueStore> | null = null;

/** Bản chờ còn trên đĩa từ lần đăng nhập thường trước của chính người này: đưa vào bộ nhớ để gửi nốt, đĩa xoá sau (`noteDevice`). */
async function takeOver(userId: string): Promise<QueueStore> {
  const mem = memoryStore();
  try {
    for (const i of await (await openDisk(userId)).all()) if (i.state === "pending") await mem.put(i);
  } catch (e) {
    reportClientError("đọc hàng chờ cũ thất bại", e);
  }
  return mem;
}

export const openQueue = (userId: string): Promise<QueueStore> =>
  shared ? (memory ??= takeOver(userId)) : openDisk(userId);

/** Mở trang nội bộ: ghi (hoặc gỡ, thiết bị dùng chung: `info` null) dấu đăng nhập và xoá database của người khác. */
export function startDevice(userId: string, info: DeviceInfo | null): Promise<void> {
  shared = info === null;
  try {
    if (info === null) localStorage.removeItem(DEVICE_KEY);
    else
      localStorage.setItem(
        DEVICE_KEY,
        JSON.stringify(markDevice(localStorage.getItem(DEVICE_KEY), userId, info)),
      );
  } catch (e) {
    reportClientError("ghi dấu thiết bị thất bại", e);
  }
  return removeForeignDatabases(userId);
}

/** Ghi số bản chờ mới biết; trả số bản đã mất vì trình duyệt thu hồi dữ liệu. `seen` = người dùng đã đọc cảnh báo. */
export function noteDevice(userId: string, items: QueueItem[], seen = false): number {
  if (shared) {
    if (!items.some((i) => i.state === "pending")) void deleteUserDatabase(userId);
    return 0;
  }
  try {
    const m = noteQueue(localStorage.getItem(DEVICE_KEY), userId, items);
    if (!m) return 0;
    if (seen) m.lost = 0;
    localStorage.setItem(DEVICE_KEY, JSON.stringify(m));
    return m.lost;
  } catch {
    return 0; // trình duyệt chặn localStorage: startDevice đã báo
  }
}

/**
 * Nháp biểu mẫu đơn nằm TRONG dấu đăng nhập nên mọi đường gỡ dấu (đăng xuất, xoá tài khoản, người khác đăng nhập, thiết bị
 * dùng chung) đều xoá nháp, và không có dấu của đúng người thì không ghi được (tab còn mở sau khi đăng xuất).
 */
export function readDrafts(userId: string): Drafts {
  try {
    return parseMarker(localStorage.getItem(DEVICE_KEY), userId)?.drafts ?? {};
  } catch {
    return {}; // trình duyệt chặn localStorage: startDevice đã báo
  }
}

/** Ghi nháp của một đơn; bỏ trống `values` = xoá. `sent`: xem `putDraft`. */
export function saveDraft(
  userId: string,
  form: string,
  values?: Record<string, string>,
  sent?: Drafts[string]["sent"],
): void {
  try {
    const m = putDraft(localStorage.getItem(DEVICE_KEY), userId, form, values, undefined, sent);
    if (m) localStorage.setItem(DEVICE_KEY, JSON.stringify(m));
  } catch {
    // Bộ nhớ đầy hoặc bị chặn: mất tiện ích lưu nháp, biểu mẫu vẫn gửi được.
  }
}

/**
 * Bắt đầu gửi: ghi khoá cùng nháp TRƯỚC khi gửi, để tải lại trang rồi gửi đúng nội dung ấy thì máy chủ nhận ra đơn cũ. Không ghi
 * được (thiết bị dùng chung, bộ nhớ đầy) → undefined: `api` tự giữ khoá trong bộ nhớ của trang.
 */
export function draftKey(userId: string, form: string, values: Record<string, string>): string | undefined {
  const v = JSON.stringify(values);
  const read = () => readDrafts(userId)[form]?.sent;
  const old = read();
  saveDraft(userId, form, values, old?.v === v ? old : { key: newIdempotencyKey(), v });
  const now = read();
  return now?.v === v ? now.key : undefined;
}

/** Lần gửi nội dung `v` đã rõ kết quả: quên khoá; máy chủ đã nhận mà nháp vẫn đúng nội dung ấy thì xoá nháp. */
export function settleDraft(userId: string, form: string, v: string, accepted: boolean): void {
  const d = readDrafts(userId)[form];
  if (d?.sent?.v === v)
    saveDraft(userId, form, accepted && JSON.stringify(d.v) === v ? undefined : d.v, null);
}

/** Xoá database của người dùng khác (thiết bị dùng chung, AT12). */
async function removeForeignDatabases(currentUserId: string | null): Promise<void> {
  const list = typeof indexedDB.databases === "function" ? await indexedDB.databases() : [];
  for (const name of foreignDatabases(list.map((d) => d.name ?? "").filter(Boolean), currentUserId)) {
    await drop(name);
  }
}

export const deleteUserDatabase = (userId: string): Promise<void> => drop(dbNameFor(userId));

/**
 * Huỷ đăng ký Web Push của trình duyệt: phiên hết hạn trước lúc bấm Đăng xuất thì máy chủ có thể chưa gỡ. Trình duyệt phải báo dịch vụ push nên
 * chờ tối đa 2 giây, không giữ người dùng lại.
 */
async function dropPush(): Promise<void> {
  try {
    const reg = await navigator.serviceWorker?.getRegistration("/app/");
    const sub = await reg?.pushManager?.getSubscription();
    if (sub) await Promise.race([sub.unsubscribe(), new Promise((r) => setTimeout(r, 2_000))]);
  } catch (e) {
    reportClientError("huỷ đăng ký thông báo đẩy thất bại", e);
  }
}

/**
 * Rời thiết bị sau khi máy chủ đã huỷ phiên (đăng xuất, xoá tài khoản): xoá dữ liệu cục bộ rồi điều hướng CỨNG — Router Cache
 * của Next nằm trong bộ nhớ trang, `router.replace` giữ nó nên bấm Back vẫn hiện trang của người trước (giao-dien-1).
 */
export async function leaveDevice(userId: string): Promise<void> {
  try {
    localStorage.removeItem(DEVICE_KEY); // trước tiên: từ đây trang ngoại tuyến không nhận chấm công nữa
  } catch (e) {
    reportClientError("gỡ dấu thiết bị thất bại", e);
  }
  await deleteUserDatabase(userId);
  await dropPush();
  navigator.serviceWorker?.controller?.postMessage({ type: "logout" });
  window.addEventListener("pageshow", () => window.location.reload()); // trang này sống lại từ bfcache → hỏi lại máy chủ
  window.location.replace("/app/login");
}
