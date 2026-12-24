// Hàng chờ phía trình duyệt: IndexedDB hỏng, mạng hỏng (giao-dien-4, -10). IndexedDB giả tối thiểu — trình duyệt thật ở e2e.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { submitAttendance } from "../../app/components/offline/attendance-submit.ts";
import {
  deleteUserDatabase,
  noteDevice,
  openQueue,
  startDevice,
} from "../../app/components/offline/idb-store.ts";
import { sendBatch, syncQueue } from "../../app/components/offline/sync-client.ts";
import { DEVICE_KEY, markDevice } from "../../lib/offline/device.ts";
import { memoryStore, newItem, type QueueItem } from "../../lib/offline/queue.ts";

const U = "11111111-1111-4111-8111-111111111111";
const input = { kind: "in", source: "gps" } as const;
const realFetch = globalThis.fetch;
const g = globalThis as unknown as { indexedDB?: unknown };

type Mode = "ok" | "abort-on-commit" | "open-throws" | "delete-blocked";
type Cb = (() => void) | undefined;

/** Yêu cầu bắn onsuccess trước, giao dịch bắn oncomplete/onabort sau — đúng thứ tự của trình duyệt. */
function fakeIndexedDb(mode: Mode): unknown {
  const rows = new Map<string, QueueItem>();
  const request = (result: unknown) => {
    const r: Record<string, unknown> = { result };
    queueMicrotask(() => (r.onsuccess as Cb)?.());
    return r;
  };
  const db = {
    transaction(_store: string, kind: string) {
      const tx: Record<string, unknown> = { error: null };
      let undo: Cb;
      if (kind === "readwrite")
        setImmediate(() => {
          if (mode !== "abort-on-commit") {
            (tx.oncomplete as Cb)?.();
            return;
          }
          undo?.();
          tx.error = new DOMException("Encountered full disk while committing", "QuotaExceededError");
          (tx.onabort as Cb)?.();
        });
      tx.objectStore = () => ({
        transaction: tx,
        getAll: () => request([...rows.values()].map((i) => ({ ...i }))),
        put: (i: QueueItem) => {
          rows.set(i.id, { ...i });
          undo = () => void rows.delete(i.id);
          return request(i.id);
        },
        delete: (id: string) => request(rows.delete(id)),
      });
      return tx;
    },
  };
  const denied = () => {
    if (mode === "open-throws") throw new DOMException("denied", "SecurityError");
  };
  return {
    open: () => {
      denied();
      return request(db);
    },
    deleteDatabase: () => {
      denied();
      if (mode !== "delete-blocked") return request(undefined);
      const r: Record<string, unknown> = {};
      queueMicrotask(() => (r.onblocked as Cb)?.());
      return r;
    },
  };
}

const accept = (seen: string[]) =>
  (async (_url: unknown, init?: RequestInit) => {
    const { items } = JSON.parse(init?.body as string) as { items: { id: string }[] };
    seen.push(...items.map((i) => i.id));
    return Response.json({ results: items.map((i) => ({ id: i.id, ok: true, status: "accepted" })) });
  }) as typeof fetch;
const failWith = (err: Error) =>
  (async () => {
    throw err;
  }) as typeof fetch;
const offline = failWith(new TypeError("Failed to fetch"));

describe("hàng chờ phía trình duyệt", () => {
  beforeEach(() => {
    g.indexedDB = fakeIndexedDb("ok");
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    delete g.indexedDB;
  });

  test("giao-dien-4: quota lộ lúc commit (onabort) → put báo lỗi, không khai đã lưu", async () => {
    g.indexedDB = fakeIndexedDb("abort-on-commit");
    const s = await openQueue(U);
    await assert.rejects(s.put(newItem(U, "attendance", {}, "a")), { name: "QuotaExceededError" });
  });

  for (const mode of ["abort-on-commit", "open-throws"] as const) {
    test(`giao-dien-4: ${mode}, có mạng → gửi thẳng, được xác nhận`, async () => {
      g.indexedDB = fakeIndexedDb(mode);
      const seen: string[] = [];
      globalThis.fetch = accept(seen);
      assert.deepEqual(await submitAttendance(U, "c", input), { state: "confirmed", reason: null });
      assert.equal(seen.length, 1);
    });

    test(`giao-dien-4: ${mode}, mất mạng → ném lỗi lưu trữ (không treo, không khai đã lưu)`, async () => {
      g.indexedDB = fakeIndexedDb(mode);
      globalThis.fetch = offline;
      await assert.rejects(submitAttendance(U, "c", input), {
        name: mode === "open-throws" ? "SecurityError" : "QuotaExceededError",
      });
    });
  }

  test("giao-dien-6: báo đã lưu ngay khi ghi xong, trước lúc gửi; không lưu được thì không báo", async () => {
    const log: string[] = [];
    const ok = accept([]);
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      log.push("gửi");
      return ok(url, init);
    }) as typeof fetch;
    await submitAttendance(U, "c", input, () => log.push("đã lưu"));
    assert.deepEqual(log, ["đã lưu", "gửi"]);
    g.indexedDB = fakeIndexedDb("abort-on-commit");
    log.length = 0;
    await submitAttendance(U, "c", input, () => log.push("đã lưu"));
    assert.deepEqual(log, ["gửi"]);
  });

  test("giao-dien-4: xoá database bị chặn hoặc ném lỗi → vẫn xong (đăng xuất không treo)", async () => {
    for (const mode of ["delete-blocked", "open-throws"] as const) {
      g.indexedDB = fakeIndexedDb(mode);
      await assert.doesNotReject(deleteUserDatabase(U), mode);
    }
  });

  test("giao-dien-10: mất mạng → lưu trên thiết bị, lý do tiếng Việt; quá giờ có câu riêng", async () => {
    globalThis.fetch = offline;
    assert.deepEqual(await submitAttendance(U, "c", input), { state: "pending", reason: "Mất kết nối" });
    globalThis.fetch = failWith(
      new DOMException("The operation was aborted due to timeout", "TimeoutError") as Error,
    );
    const r = await submitAttendance(U, "c", input);
    assert.deepEqual([r.state, r.reason], ["pending", "Máy chủ phản hồi quá lâu, vui lòng thử lại"]);
  });

  test("cần xác minh: lý do là câu của máy chủ, lưu cùng bản ghi; máy chủ bản cũ không gửi câu thì còn mã", async () => {
    const reply = (extra: object) =>
      (async (_url: unknown, init?: RequestInit) => {
        const { items } = JSON.parse(init?.body as string) as { items: { id: string }[] };
        const r = { ok: true, status: "needs_review", reviewReason: "CLOCK_SKEW", ...extra };
        return Response.json({ results: items.map((i) => ({ id: i.id, ...r })) });
      }) as typeof fetch;
    globalThis.fetch = reply({ reviewText: "giờ thiết bị lệch giờ máy chủ" });
    assert.deepEqual(await submitAttendance(U, "c", input), {
      state: "needs_review",
      reason: "giờ thiết bị lệch giờ máy chủ",
    });
    const [kept] = await (await openQueue(U)).all();
    assert.deepEqual([kept?.reviewReason, kept?.reviewText], ["CLOCK_SKEW", "giờ thiết bị lệch giờ máy chủ"]);
    globalThis.fetch = reply({});
    assert.equal((await submitAttendance(U, "c", input)).reason, "CLOCK_SKEW");
  });

  test("giao-dien-10: 200 nhưng thân không phải JSON (cổng wifi) → giữ bản ghi, không lộ lỗi của trình duyệt", async () => {
    globalThis.fetch = (async () => new Response("<html>")) as typeof fetch;
    assert.deepEqual(await sendBatch("c")([]), []);
    const r = await submitAttendance(U, "c", input);
    assert.deepEqual([r.state, r.reason], ["pending", "Máy chủ không trả kết quả cho bản ghi này"]);
  });

  test("giao-dien-2: nhiều nơi cùng đồng bộ → mỗi bản ghi chỉ gửi một lần", async () => {
    // Web Locks giả (Node 22 chưa có): xếp hàng độc quyền như trình duyệt.
    let tail: Promise<unknown> = Promise.resolve();
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: { request: (_name: string, f: () => Promise<unknown>) => (tail = tail.then(f)) },
    });
    try {
      const seen: string[] = [];
      globalThis.fetch = accept(seen);
      const s = memoryStore();
      await s.put(newItem(U, "attendance", {}, "a"));
      await Promise.all([syncQueue(s, "c", true), syncQueue(s, "c", true), syncQueue(s, "c", false)]);
      assert.deepEqual(seen, ["a"]);
    } finally {
      Reflect.deleteProperty(navigator, "locks");
    }
  });

  test("S-PWA-07: thiết bị dùng chung → gỡ dấu, nhận nốt bản chờ cũ vào bộ nhớ, không ghi gì xuống IndexedDB", async () => {
    const info = { who: "Nhân", until: "2099-01-01T00:00:00.000Z" };
    const ls = new Map<string, string>();
    const real = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => ls.get(k) ?? null,
        setItem: (k: string, v: string) => void ls.set(k, v),
        removeItem: (k: string) => void ls.delete(k),
      },
    });
    try {
      await startDevice(U, info);
      const disk = await openQueue(U);
      await disk.put(newItem(U, "attendance", {}, "cũ"));
      assert.equal(noteDevice(U, await disk.all()), 0);
      assert.deepEqual(JSON.parse(ls.get(DEVICE_KEY)!), { ...markDevice(null, U, info), pending: 1 });
      // Kho bị thu hồi lúc còn bản chờ → cảnh báo tới khi người dùng đã đọc.
      assert.equal(noteDevice(U, []), 1);
      assert.equal(noteDevice(U, [], true), 0);
      assert.equal(noteDevice(U, []), 0);

      await startDevice(U, null);
      assert.equal(ls.size, 0);
      globalThis.fetch = offline;
      const r = await submitAttendance(U, "c", input);
      assert.equal(r.state, "pending");
      const mem = await openQueue(U);
      assert.equal((await mem.all()).length, 2, "bản cũ và bản mới cùng ở bộ nhớ");
      assert.deepEqual(
        (await disk.all()).map((i) => i.id),
        ["cũ"],
      );
      assert.equal(noteDevice(U, await mem.all()), 0);
      assert.equal(ls.size, 0, "không dựng lại dấu");
    } finally {
      if (real) Object.defineProperty(globalThis, "localStorage", real);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });
});
