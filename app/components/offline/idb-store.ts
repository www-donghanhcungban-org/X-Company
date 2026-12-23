"use client";

// Kho IndexedDB cho hàng chờ (trình duyệt). Database theo người dùng; nâng cấp lược đồ giữ bản ghi chờ.
import { dbNameFor, foreignDatabases, migrateItem, SCHEMA_VERSION } from "@/lib/offline/device";
import type { QueueItem, QueueStore } from "@/lib/offline/queue";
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

export async function openQueue(userId: string): Promise<QueueStore> {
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

/** Xoá database của người dùng khác (thiết bị dùng chung, AT12). */
export async function removeForeignDatabases(currentUserId: string | null): Promise<void> {
  const list = typeof indexedDB.databases === "function" ? await indexedDB.databases() : [];
  for (const name of foreignDatabases(list.map((d) => d.name ?? "").filter(Boolean), currentUserId)) {
    await drop(name);
  }
}

export const deleteUserDatabase = (userId: string): Promise<void> => drop(dbNameFor(userId));

/**
 * Rời thiết bị sau khi máy chủ đã huỷ phiên (đăng xuất, xoá tài khoản): xoá dữ liệu cục bộ rồi điều hướng CỨNG — Router Cache
 * của Next nằm trong bộ nhớ trang, `router.replace` giữ nó nên bấm Back vẫn hiện trang của người trước (giao-dien-1).
 */
export async function leaveDevice(userId: string): Promise<void> {
  await deleteUserDatabase(userId);
  navigator.serviceWorker?.controller?.postMessage({ type: "logout" });
  window.addEventListener("pageshow", () => window.location.reload()); // trang này sống lại từ bfcache → hỏi lại máy chủ
  window.location.replace("/app/login");
}
