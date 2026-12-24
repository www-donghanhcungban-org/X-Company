// `reachableShifts` (S-AT-61) đối chiếu với cách làm chậm mà chắc: thử MỌI cách duyệt các mục đang chờ rồi tính công thật.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeShifts,
  counterpartDevice,
  type ShiftDefinition,
  type ShiftEvent,
} from "../../lib/attendance/compute.ts";
import { reachableShifts, type Mark } from "../../lib/attendance/shift-usage.ts";

const shift = (start: string, end: string, businessDate = "2026-09-01"): ShiftDefinition => ({
  businessDate,
  start,
  end,
  breakMinutes: 0,
  tz: "Asia/Ho_Chi_Minh",
});
const SHIFTS = [
  shift("08:00", "12:00"),
  shift("12:00", "17:00"),
  shift("17:00", "21:00"),
  shift("22:00", "06:00"),
];
const MIN = 60_000;
const T0 = Date.parse("2026-09-01T07:00:00+07:00");

/** Thử mọi tập con của các mục chưa chắc. Lần xin thêm mang thiết bị của lần nó khép lại, theo thứ tự duyệt = thứ tự trong `marks`. */
function bruteForce(marks: readonly Mark[]): Set<number> {
  const open = marks.filter((m) => m.state !== "sure");
  const hit = new Set<number>();
  for (let bits = 0; bits < 2 ** open.length; bits++) {
    const on = (m: Mark) => m.state === "sure" || (bits & (1 << open.indexOf(m))) !== 0;
    const events: ShiftEvent[] = marks.filter((m) => m.state !== "add" && on(m));
    for (const m of marks)
      if (m.state === "add" && on(m)) events.push({ ...m, device: counterpartDevice(events, m.kind, m.at) });
    computeShifts(SHIFTS, events).forEach((r, i) => r.status !== "absent" && hit.add(i));
  }
  return hit;
}

/** Bộ sinh giả ngẫu nhiên cố định để lần chạy nào cũng như nhau. */
function random(seed: number): (n: number) => number {
  let x = seed;
  return (n) => {
    x = (x * 48271) % 2147483647;
    return x % n;
  };
}
function sample(seed: number, states: readonly Mark["state"][], devices: number): Mark[] {
  const r = random(seed);
  return Array.from({ length: 1 + r(6) }, (_, i) => {
    const state = states[r(states.length)]!;
    return {
      id: String(i),
      kind: r(2) === 0 ? "in" : "out",
      at: new Date(T0 + r(27 * 12) * 5 * MIN),
      device: state === "add" ? null : `d${r(devices)}`,
      state,
    };
  });
}
const sorted = (s: ReadonlySet<number>) => [...s].sort();

test("một thiết bị, không có lần xin thêm: khớp đúng với thử mọi tổ hợp", () => {
  for (let seed = 1; seed <= 600; seed++) {
    const marks = sample(seed, ["sure", "void", "review"], 1);
    assert.deepEqual(
      sorted(reachableShifts(SHIFTS, marks)),
      sorted(bruteForce(marks)),
      JSON.stringify(marks),
    );
  }
});

test("nhiều thiết bị và lần xin thêm: không bỏ sót ca nào có thể có công", () => {
  for (let seed = 1; seed <= 600; seed++) {
    const marks = sample(seed, ["sure", "void", "review", "add"], 2);
    const got = reachableShifts(SHIFTS, marks);
    for (const i of bruteForce(marks)) assert.ok(got.has(i), `ca ${i}: ${JSON.stringify(marks)}`);
  }
});

test("không có lần chấm, hoặc lần chấm ngoài mọi cửa sổ → không ca nào", () => {
  const far: Mark = { id: "x", kind: "in", at: new Date(T0 - 1e9), device: null, state: "sure" };
  assert.deepEqual([reachableShifts(SHIFTS, []).size, reachableShifts(SHIFTS, [far]).size], [0, 0]);
});

test("ba nghìn lần chấm, mỗi lần một thiết bị, cộng 200 lần xin thêm: trong 2 giây", () => {
  const at = (i: number) => new Date(T0 + i * 10_000);
  const marks: Mark[] = Array.from({ length: 3200 }, (_, i) => ({
    id: String(i),
    kind: i % 2 === 0 ? "in" : "out",
    at: at(i),
    device: i % 16 === 0 ? null : `d${i}`,
    state: i % 16 === 0 ? "add" : "review",
  }));
  const t0 = performance.now();
  assert.ok(reachableShifts(SHIFTS, marks).has(0));
  const ms = performance.now() - t0;
  assert.ok(ms < 2000, `mất ${Math.round(ms)} ms`);
});
