// Tuần đang xem của trang lịch ca (app/server/week.ts) và ngày của lần giao ca (shiftDates).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { calendarOf, dateParam, dayLabel, daysOf, shiftHours, weekOf } from "../../app/server/week.ts";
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

  test("S-WK-57: lịch tháng gồm đủ các tuần, lùi/tiến qua năm; tháng ngắn không nhảy cóc", () => {
    const jan = calendarOf("thang", "2027-01-31");
    assert.deepEqual(jan, {
      kind: "thang",
      from: "2026-12-28",
      to: "2027-01-31",
      prev: "2026-12-01",
      next: "2027-02-01",
      month: "2027-01",
      at: "2027-01-01",
    });
    const feb = calendarOf("thang", jan.next);
    assert.deepEqual(
      [feb.from, feb.to, feb.prev, feb.next],
      ["2027-02-01", "2027-02-28", "2027-01-01", "2027-03-01"],
    );
    assert.equal(daysOf(jan.from, jan.to).length, 35);
  });

  test("lịch: theo tuần trùng tuần của lịch ca; kiểu hoặc ngày hỏng → tháng này theo giờ Việt Nam", () => {
    const { kind, month, at: _at, ...week } = calendarOf("tuan", "2026-12-31");
    assert.deepEqual([kind, month, week], ["tuan", null, weekOf("2026-12-31")]);
    const now = new Date("2026-10-31T20:00:00Z"); // đã là 01/11 ở Việt Nam
    for (const bad of [undefined, "2026-02-31", "abc"])
      assert.equal(calendarOf("x", bad, now).month, "2026-11");
  });

  test("đổi tuần ↔ tháng: khoảng đang xem chứa hôm nay thì sang tuần/tháng của hôm nay", () => {
    const now = new Date("2027-01-20T03:00:00Z");
    assert.equal(calendarOf("thang", undefined, now).at, "2027-01-20");
    assert.equal(calendarOf("thang", "2027-02-01", now).at, "2027-02-01");
    // Tuần 28/12–03/01 vắt qua hai tháng: hôm nay là 02/01 thì sang tháng 1, không phải tháng 12.
    assert.equal(calendarOf("tuan", "2026-12-28", new Date("2027-01-02T03:00:00Z")).at, "2027-01-02");
    assert.equal(calendarOf("tuan", "2026-12-28", now).at, "2026-12-28");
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
