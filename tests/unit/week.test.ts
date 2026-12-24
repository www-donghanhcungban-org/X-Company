// Tuần đang xem của trang lịch ca (app/server/week.ts) và ngày của lần giao ca (shiftDates).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { dateParam, dayLabel, shiftHours, weekOf } from "../../app/server/week.ts";
import { shiftDates } from "../../lib/attendance/shifts.ts";

describe("tuần của lịch ca", () => {
  test("Thứ Hai đến Chủ nhật; Chủ nhật thuộc tuần trước đó; qua năm", () => {
    const week = { from: "2026-12-28", to: "2027-01-03", prev: "2026-12-21", next: "2027-01-04" };
    for (const d of ["2026-12-28", "2026-12-31", "2027-01-03"]) assert.deepEqual(weekOf(d), week);
  });

  test("tham số hỏng → tuần hiện tại theo giờ Việt Nam (20:00 UTC Chủ nhật đã là Thứ Hai)", () => {
    const now = new Date("2026-11-01T20:00:00Z");
    for (const bad of [undefined, "", "2026-02-31", "abc", "1999-01-01", ["x"]])
      assert.equal(weekOf(bad, now).from, "2026-11-02");
    assert.equal(dateParam(["2026-11-02", "2026-11-09"]), "2026-11-02");
  });

  test("nhãn ngày kèm thứ; ca qua đêm ghi rõ", () => {
    assert.equal(dayLabel("2026-11-01"), "Chủ nhật, 01/11/2026");
    assert.equal(dayLabel("2026-11-02"), "Thứ Hai, 02/11/2026");
    assert.equal(shiftHours("08:00", "17:00"), "08:00–17:00");
    assert.equal(shiftHours("22:00", "06:00"), "22:00–06:00 (qua đêm)");
  });
});

test("shiftDates: lọc theo thứ (7 = Chủ nhật), đúng 62 ngày thì nhận, 63 thì từ chối", () => {
  assert.deepEqual(shiftDates("2026-11-01", "2026-11-09", [1, 7]), [
    "2026-11-01",
    "2026-11-02",
    "2026-11-08",
    "2026-11-09",
  ]);
  assert.equal(shiftDates("2026-10-01", "2026-12-01").length, 62);
  assert.throws(() => shiftDates("2026-10-01", "2026-12-02"));
  assert.throws(() => shiftDates("2026-10-02", "2026-10-01"));
});
