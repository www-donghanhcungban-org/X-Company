// Nháp biểu mẫu đơn trên thiết bị (SPEC-pwa S-PWA-10): theo người dùng, có hạn, mất cùng dấu đăng nhập.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { draftValues, unsettled, untouched } from "../../app/components/request-forms.tsx";
import {
  draftKey,
  leaveDevice,
  noteDevice,
  readDrafts,
  saveDraft,
  settleDraft,
  startDevice,
} from "../../app/components/offline/idb-store.ts";
import { DEVICE_KEY, markDevice, parseMarker, putDraft } from "../../lib/offline/device.ts";
import { DRAFT_TTL_MS } from "../../lib/offline/drafts.pure.ts";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const info = { who: "Nhân", until: "2099-01-01T00:00:00.000Z" };
const T0 = Date.parse("2026-12-01T01:00:00Z");

const liveDrafts = (raw: string | null, user: string, now: number) =>
  parseMarker(raw, user, now)?.drafts ?? {};

describe("nháp đơn: logic thuần", () => {
  const saved = JSON.stringify(
    putDraft(JSON.stringify(markDevice(null, A, info)), A, "ot", { date: "x" }, T0),
  );

  test("hết hạn sau 72 giờ tính từ lần sửa cuối của từng đơn; mở ứng dụng thì xoá hẳn khỏi máy", () => {
    assert.equal(DRAFT_TTL_MS, 72 * 3_600_000);
    assert.deepEqual(liveDrafts(saved, A, T0 + DRAFT_TTL_MS - 1).ot?.v, { date: "x" });
    assert.deepEqual(liveDrafts(saved, A, T0 + DRAFT_TTL_MS), {});
    assert.deepEqual(markDevice(saved, A, info, T0 + DRAFT_TTL_MS).drafts, {});
    // Sửa đơn khác không kéo dài hạn của đơn này.
    const later = JSON.stringify(putDraft(saved, A, "adj", { date: "y" }, T0 + DRAFT_TTL_MS - 1));
    assert.deepEqual(Object.keys(liveDrafts(later, A, T0 + DRAFT_TTL_MS)), ["adj"]);
  });

  test("đồng hồ máy bị vặn lùi xa → nháp không sống mãi", () => {
    assert.deepEqual(liveDrafts(saved, A, T0 - DRAFT_TTL_MS), {});
  });

  test("dấu của người khác, dấu hỏng, không có dấu → không đọc, không ghi", () => {
    for (const [raw, user] of [
      [saved, B],
      ["{", A],
      [null, A],
    ] as const) {
      assert.deepEqual(liveDrafts(raw, user, T0), {});
      assert.equal(putDraft(raw, user, "ot", { date: "z" }, T0), null);
    }
    assert.deepEqual(markDevice(saved, B, info, T0).drafts, undefined);
  });

  test("dấu do bản cũ ghi (chưa có nháp) vẫn dùng được", () => {
    const old = JSON.stringify({ ...info, userId: A, v: 2, pending: 1, lost: 0 });
    assert.deepEqual(liveDrafts(old, A, T0), {});
    assert.equal(putDraft(old, A, "ot", { date: "x" }, T0)?.pending, 1);
  });

  test("chỉ giữ ô trong danh sách: lý do nghỉ, ô đồng ý, ô lạ và tệp không bao giờ được lưu", () => {
    const f = new FormData();
    for (const k of ["date", "minutes", "reason", "consent", "password", "code", "latitude"])
      f.set(k, `${k}!`);
    f.set("type", new File(["x"], "a.pdf"));
    assert.deepEqual(draftValues("leave", f), { date: "date!", minutes: "minutes!" });
    for (const k of ["ot", "adj"])
      assert.deepEqual(draftValues(k, f), { date: "date!", minutes: "minutes!", reason: "reason!" });
  });
});

describe("nháp đơn: quyết định thuần của biểu mẫu", () => {
  test("ô còn nguyên: ô nhập so với giá trị mặc định, ô chọn so với lựa chọn đầu tiên", () => {
    assert.ok(untouched({ value: "480", defaultValue: "480" }));
    assert.ok(untouched({ value: "", defaultValue: "" }));
    assert.ok(!untouched({ value: "", defaultValue: "480" })); // xoá trống ô có mặc định cũng là sửa
    const options = [{ value: "in" }, { value: "out" }];
    assert.ok(untouched({ value: "in", options }));
    assert.ok(!untouched({ value: "out", options }));
  });

  test("chỉ quên khoá gửi khi chắc máy chủ không ghi đơn hoặc đã trả lời xong", () => {
    for (const status of [0, 401, 403, 408, 429, 500, 503]) assert.ok(unsettled({ status }), `${status}`);
    assert.ok(unsettled({ status: 409, code: "IDEMPOTENCY_IN_PROGRESS" }));
    for (const status of [201, 400, 404, 422]) assert.ok(!unsettled({ status }), `${status}`);
    assert.ok(!unsettled({ status: 409, code: "INVALID_STATE" }));
    assert.ok(!unsettled({ status: 422, code: "IDEMPOTENCY_KEY_REUSED" }));
  });
});

describe("nháp đơn: trên thiết bị (AT12)", () => {
  const ls = new Map<string, string>();
  const real = new Map<string, PropertyDescriptor | undefined>();
  const stub = (name: string, value: unknown) => {
    if (!real.has(name)) real.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  };
  const storage = (setItem = (k: string, v: string) => void ls.set(k, v)) => ({
    getItem: (k: string) => ls.get(k) ?? null,
    setItem,
    removeItem: (k: string) => void ls.delete(k),
  });
  beforeEach(() => {
    ls.clear();
    stub("localStorage", storage());
    stub("indexedDB", {
      deleteDatabase: () => {
        const r: { onsuccess?: () => void } = {};
        queueMicrotask(() => r.onsuccess?.());
        return r;
      },
    });
  });
  afterEach(() => {
    for (const [name, d] of real)
      if (d) Object.defineProperty(globalThis, name, d);
      else Reflect.deleteProperty(globalThis, name);
    real.clear();
  });
  const dates = (user: string) => Object.entries(readDrafts(user)).map(([k, d]) => [k, d.v.date]);

  test("lưu, đọc lại, mở lại ứng dụng và cập nhật hàng chờ vẫn còn; gửi xong chỉ xoá nháp của đơn đó", async () => {
    await startDevice(A, info);
    saveDraft(A, "leave", { date: "1" });
    saveDraft(A, "ot", { date: "2" });
    await startDevice(A, info);
    noteDevice(A, []);
    assert.deepEqual(dates(A), [
      ["leave", "1"],
      ["ot", "2"],
    ]);
    saveDraft(A, "leave");
    assert.deepEqual(dates(A), [["ot", "2"]]);
  });

  test("S-PWA-11: gửi lại đúng nội dung (kể cả sửa rồi trả lại, mở lại ứng dụng) → cùng khoá; nội dung khác → khoá mới", async () => {
    await startDevice(A, info);
    const one = { date: "1" };
    const key = draftKey(A, "ot", one);
    assert.match(key ?? "", /^[0-9a-f-]{36}$/);
    saveDraft(A, "ot", { date: "2" });
    saveDraft(A, "ot", one);
    await startDevice(A, info);
    noteDevice(A, []);
    assert.equal(draftKey(A, "ot", one), key);
    assert.notEqual(draftKey(A, "leave", one), key); // khoá theo từng đơn
    const other = draftKey(A, "ot", { date: "2" });
    assert.notEqual(other, key);
    assert.deepEqual(readDrafts(A).ot?.v, { date: "2" });
  });

  test("S-PWA-11: rõ kết quả → quên khoá; đã nhận thì xoá nháp, trừ khi người dùng đã sửa tiếp", async () => {
    await startDevice(A, info);
    const one = { date: "1" };
    const v = JSON.stringify(one);
    const key = draftKey(A, "ot", one);
    settleDraft(A, "ot", v, false); // bị từ chối: nháp còn, gửi lại là lần mới
    assert.deepEqual(dates(A), [["ot", "1"]]);
    assert.notEqual(draftKey(A, "ot", one), key);
    settleDraft(A, "ot", v, true);
    assert.deepEqual(dates(A), []);

    draftKey(A, "ot", one);
    saveDraft(A, "ot", { date: "2" }); // sửa trong lúc chờ
    settleDraft(A, "ot", v, true);
    assert.deepEqual(dates(A), [["ot", "2"]]);
    // Kết quả của lần gửi cũ về muộn không đụng tới lần gửi sau.
    const later = draftKey(A, "ot", { date: "3" });
    settleDraft(A, "ot", v, true);
    assert.equal(draftKey(A, "ot", { date: "3" }), later);
  });

  test("S-PWA-11: thiết bị dùng chung hoặc bộ nhớ đầy → không có khoá từ đĩa (api tự giữ trong trang)", async () => {
    await startDevice(A, null);
    assert.equal(draftKey(A, "ot", { date: "1" }), undefined);
    assert.equal(ls.size, 0);
    await startDevice(A, info);
    const full = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    stub("localStorage", storage(full));
    assert.equal(draftKey(A, "ot", { date: "1" }), undefined);
  });

  test("S-PWA-10: đăng xuất → không còn nháp; trang còn mở ở tab khác gõ tiếp cũng không ghi lại", async () => {
    await startDevice(A, info);
    saveDraft(A, "ot", { date: "2" });
    stub("window", { addEventListener: () => undefined, location: { replace: () => undefined } });
    await leaveDevice(A);
    assert.equal(ls.size, 0);
    saveDraft(A, "ot", { date: "3" });
    assert.equal(ls.size, 0);
  });

  test("S-PWA-10: người khác đăng nhập (người trước quên đăng xuất) → nháp cũ bị xoá khỏi máy, hai bên không ghi chéo", async () => {
    await startDevice(A, info);
    saveDraft(A, "ot", { reason: "riêng của A" });
    assert.deepEqual(readDrafts(B), {});
    await startDevice(B, info);
    assert.ok(!ls.get(DEVICE_KEY)!.includes("riêng của A"));
    saveDraft(A, "ot", { reason: "riêng của A" });
    assert.ok(!ls.get(DEVICE_KEY)!.includes("riêng của A"));
  });

  test("S-PWA-10: thiết bị dùng chung → xoá nháp cũ và không lưu nháp mới", async () => {
    await startDevice(A, info);
    saveDraft(A, "ot", { date: "2" });
    await startDevice(A, null);
    saveDraft(A, "ot", { date: "3" });
    assert.equal(ls.size, 0);
    assert.deepEqual(readDrafts(A), {});
  });

  test("bộ nhớ đầy hoặc bị trình duyệt chặn → biểu mẫu vẫn dùng được, không ném lỗi", async () => {
    await startDevice(A, info);
    const full = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    stub("localStorage", storage(full));
    assert.doesNotThrow(() => saveDraft(A, "ot", { date: "2" }));
    stub("localStorage", { getItem: full, setItem: full });
    assert.doesNotThrow(() => saveDraft(A, "ot", { date: "2" }));
    assert.deepEqual(readDrafts(A), {});
  });
});
