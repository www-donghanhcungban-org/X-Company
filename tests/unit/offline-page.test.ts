// public/offline.js là bản chép tay của lib/offline (trang tĩnh không dùng được bundle): chạy tệp thật cạnh mã thật, lệch là đỏ.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import vm from "node:vm";
import { DEVICE_KEY, markDevice, noteQueue, SCHEMA_VERSION } from "../../lib/offline/device.ts";
import { newItem, nextClockKind, type QueueItem } from "../../lib/offline/queue.ts";

const U = "11111111-1111-4111-8111-111111111111";
const T0 = Date.parse("2026-10-18T01:00:00Z");
const HOUR = 3_600_000;

interface OfflineLib {
  KEY: string;
  readMarker(raw: string | null, now: number): { userId: string } | null;
  newItem(userId: string, kind: string, id: string, now: number): QueueItem;
  lastClock(items: QueueItem[], now: number): { kind: string; at: number } | undefined;
  note(m: object, items: { state: string }[]): object;
}
function load(): OfflineLib {
  const self: { __xcOffline?: OfflineLib } = {};
  vm.runInNewContext(readFileSync("public/offline.js", "utf8"), { self });
  return self.__xcOffline!;
}
const plain = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown; // đối tượng từ ngữ cảnh vm khác prototype

const lib = load();
const info = { who: "Nhân", until: new Date(T0 + HOUR).toISOString() };

describe("S-PWA-05: trang ngoại tuyến tự chấm công (public/offline.js)", () => {
  test("bản ghi giống hệt bản của luồng thường: cùng hình dạng, cùng payload, giờ là giờ thiết bị", () => {
    const at = new Date(T0).toISOString();
    assert.deepEqual(
      plain(lib.newItem(U, "in", "a", T0)),
      newItem(U, "attendance", { kind: "in", source: "gps", device_time: at }, "a", T0),
    );
  });

  test("Vào hay Ra ca kế tiếp khớp nextClockKind, kể cả quá 20 giờ, bản bị từ chối và bản ghi việc", () => {
    const at = (kind: string, t: number, state: QueueItem["state"] = "pending"): QueueItem => ({
      ...lib.newItem(U, kind, `${kind}${t}`, t),
      state,
    });
    const task = newItem(U, "task", { task_id: U, action: "start", version: 1 }, "t", T0);
    const cases: QueueItem[][] = [
      [],
      [at("in", T0 - HOUR)],
      [at("in", T0 - 9 * HOUR), at("out", T0 - HOUR)],
      [at("out", T0 - HOUR), at("in", T0 - 9 * HOUR)],
      [at("in", T0 - 21 * HOUR)],
      [at("in", T0 - 20 * HOUR)],
      [at("in", T0 - HOUR, "rejected")],
      [at("in", T0 - HOUR), task],
      [task],
    ];
    for (const items of cases) {
      const next = lib.lastClock(items, T0)?.kind === "in" ? "out" : "in";
      assert.equal(
        next,
        nextClockKind([], items, new Date(T0).toISOString()),
        JSON.stringify(items.map((i) => [i.payload.kind, i.createdAt, i.state])),
      );
    }
  });

  test("chỉ nhận dấu còn hạn: không có, hỏng, quá hạn, sai userId, thiếu hạn → không chấm công", () => {
    const m = markDevice(null, U, info);
    assert.equal(lib.KEY, DEVICE_KEY);
    assert.equal(lib.readMarker(JSON.stringify(m), T0)?.userId, U);
    for (const raw of [
      null,
      "",
      "{",
      "null",
      "{}",
      JSON.stringify({ ...m, userId: "../x" }),
      JSON.stringify({ ...m, until: undefined }),
      JSON.stringify({ ...m, until: "x" }),
    ])
      assert.equal(lib.readMarker(raw, T0), null, String(raw));
    assert.equal(lib.readMarker(JSON.stringify(m), T0 + HOUR), null, "đúng mốc hết hạn");
  });

  test("S-PWA-08: đếm bản chờ và phát hiện kho bị thu hồi giống noteQueue", () => {
    const p = { state: "pending" as const };
    const c = { state: "confirmed" as const };
    for (const pending of [0, 2])
      for (const items of [[], [p], [p, c, p], [c]]) {
        const m = { ...markDevice(null, U, info), pending, lost: 1 };
        assert.deepEqual(plain(lib.note(m, items)), noteQueue(JSON.stringify(m), U, items));
      }
  });

  test("mọi id mà offline.js dùng đều có trong offline.html; không script inline (CSP)", () => {
    const js = readFileSync("public/offline.js", "utf8");
    const html = readFileSync("public/offline.html", "utf8");
    const ids = [...js.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]!);
    assert.ok(ids.length >= 8);
    for (const id of ids) assert.ok(html.includes(`id="${id}"`), id);
    assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html));
  });
});

describe("dấu đăng nhập trên thiết bị (SPEC-pwa)", () => {
  test("cùng người: giữ số đếm, cập nhật hạn; khác người hoặc dấu hỏng: đếm lại từ 0", () => {
    const old = JSON.stringify({ ...markDevice(null, U, info), pending: 3, lost: 1 });
    const until = new Date(T0 + 9 * HOUR).toISOString();
    const same = markDevice(old, U, { who: "Nhân", until });
    assert.deepEqual([same.pending, same.lost, same.until, same.v], [3, 1, until, SCHEMA_VERSION]);
    const B = "22222222-2222-4222-8222-222222222222";
    for (const raw of [old, "{", null]) {
      const m = markDevice(raw, B, info);
      assert.deepEqual([m.userId, m.pending, m.lost], [B, 0, 0]);
    }
  });

  test("S-PWA-08: còn bản chờ mà kho trống → báo mất đúng số bản, một lần; gửi xong thì không báo", () => {
    const m = JSON.stringify({ ...markDevice(null, U, info), pending: 2 });
    const lost = noteQueue(m, U, [])!;
    assert.deepEqual([lost.pending, lost.lost], [0, 2]);
    assert.equal(noteQueue(JSON.stringify(lost), U, [])!.lost, 2, "đọc lại không cộng dồn");
    assert.equal(noteQueue(m, U, [{ state: "confirmed" }])!.lost, 0);
  });

  test("đã đăng xuất (không có dấu) hoặc dấu của người khác → không dựng lại dấu", () => {
    assert.equal(noteQueue(null, U, [{ state: "pending" }]), null);
    const other = JSON.stringify(markDevice(null, "22222222-2222-4222-8222-222222222222", info));
    assert.equal(noteQueue(other, U, []), null);
  });
});
