import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  computeShift,
  computeShifts,
  counterpartDevice,
  shiftBounds,
  subtract,
  tzOffsetMinutes,
  union,
  zonedToUtc,
  type ShiftDefinition,
  type ShiftEvent,
} from "../../lib/attendance/compute.ts";

const VN = "Asia/Ho_Chi_Minh";
/** Giờ VN → Date (VN = UTC+7). */
const vn = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+07:00`);
let n = 0;
const ev = (kind: ShiftEvent["kind"], at: Date, device: string | null = null): ShiftEvent => ({
  id: `e${++n}`,
  kind,
  at,
  device,
});

const night: ShiftDefinition = {
  businessDate: "2026-10-18",
  start: "22:00",
  end: "06:00",
  breakMinutes: 30,
  tz: VN,
};
const day: ShiftDefinition = {
  businessDate: "2026-10-19",
  start: "08:00",
  end: "17:00",
  breakMinutes: 60,
  tz: VN,
};

describe("múi giờ", () => {
  test("VN +7, New York có DST", () => {
    assert.equal(tzOffsetMinutes(new Date("2026-10-18T00:00:00Z"), VN), 420);
    assert.equal(tzOffsetMinutes(new Date("2026-07-01T12:00:00Z"), "America/New_York"), -240);
    assert.equal(tzOffsetMinutes(new Date("2026-01-15T12:00:00Z"), "America/New_York"), -300);
    assert.equal(zonedToUtc("2026-10-18", "22:00", VN).toISOString(), "2026-10-18T15:00:00.000Z");
  });

  test("ca qua ngày: business_date là ngày bắt đầu", () => {
    const b = shiftBounds(night);
    assert.equal(b.start.toISOString(), "2026-10-18T15:00:00.000Z");
    assert.equal(b.end.toISOString(), "2026-10-18T23:00:00.000Z");
  });
});

describe("khoảng", () => {
  const t = (h: number) => new Date(Date.UTC(2026, 0, 1, h));
  test("union gộp chồng và nối liền", () => {
    assert.deepEqual(
      union([
        { from: t(8), to: t(12) },
        { from: t(11), to: t(13) },
        { from: t(13), to: t(14) },
        { from: t(15), to: t(15) },
        { from: t(16), to: t(17) },
      ]),
      [
        { from: t(8), to: t(14) },
        { from: t(16), to: t(17) },
      ],
    );
  });
  test("subtract cắt giữa, đầu, cuối, trọn", () => {
    assert.deepEqual(subtract([{ from: t(8), to: t(17) }], [{ from: t(12), to: t(13) }]), [
      { from: t(8), to: t(12) },
      { from: t(13), to: t(17) },
    ]);
    assert.deepEqual(subtract([{ from: t(8), to: t(10) }], [{ from: t(7), to: t(11) }]), []);
    assert.deepEqual(subtract([{ from: t(8), to: t(10) }], [{ from: t(9), to: t(11) }]), [
      { from: t(8), to: t(9) },
    ]);
  });
});

describe("computeShift — SPEC-attendance", () => {
  test("S-AT-01 (AT03): ca 22:00–06:00, vào 21:55, nghỉ ghi 02:00–02:30, ra 06:05 → 460' ; D 125' ; D+1 335'", () => {
    const r = computeShift(night, [
      ev("in", vn("2026-10-18", "21:55")),
      ev("break_start", vn("2026-10-19", "02:00")),
      ev("break_end", vn("2026-10-19", "02:30")),
      ev("out", vn("2026-10-19", "06:05")),
    ]);
    assert.equal(r.status, "ok");
    assert.equal(r.presentMinutes, 460);
    assert.equal(r.breakMode, "recorded");
    assert.equal(r.breakMinutesApplied, 30);
    assert.deepEqual(r.segments, [
      { calendarDate: "2026-10-18", minutes: 125 },
      { calendarDate: "2026-10-19", minutes: 335 },
    ]);
    assert.deepEqual(r.exceptions, []);
  });

  test("S-AT-02 (AT03): hai thiết bị 08:00–12:00 và 11:30–17:00 → hợp 540', trừ nghỉ cố định 60' → 480'", () => {
    const r = computeShift(day, [
      ev("in", vn("2026-10-19", "08:00"), "phone"),
      ev("in", vn("2026-10-19", "11:30"), "kiosk"),
      ev("out", vn("2026-10-19", "12:00"), "phone"),
      ev("out", vn("2026-10-19", "17:00"), "kiosk"),
    ]);
    assert.equal(r.presentMinutes, 480);
    assert.equal(r.breakMode, "fixed");
    assert.deepEqual(r.segments, [{ calendarDate: "2026-10-19", minutes: 480 }]);
  });

  test("nhiều lần vào ra cùng thiết bị, sự kiện đến sai thứ tự vẫn đúng", () => {
    const r = computeShift({ ...day, breakMinutes: 0 }, [
      ev("out", vn("2026-10-19", "17:00")),
      ev("in", vn("2026-10-19", "13:00")),
      ev("out", vn("2026-10-19", "12:00")),
      ev("in", vn("2026-10-19", "08:00")),
    ]);
    assert.equal(r.presentMinutes, 480);
    assert.equal(r.intervals.length, 2);
  });

  test("C3: thiếu checkout → incomplete + MISSING_CHECKOUT, không tự điền giờ ra", () => {
    const inEv = ev("in", vn("2026-10-19", "08:00"));
    const r = computeShift(day, [inEv]);
    assert.equal(r.status, "incomplete");
    assert.deepEqual(r.exceptions, [{ code: "MISSING_CHECKOUT", eventId: inEv.id }]);
    assert.equal(r.presentMinutes, 0);
    // Có một cặp hoàn chỉnh + một lần vào dở → chỉ tính cặp hoàn chỉnh.
    const r2 = computeShift({ ...day, breakMinutes: 0 }, [
      ev("in", vn("2026-10-19", "08:00")),
      ev("out", vn("2026-10-19", "12:00")),
      ev("in", vn("2026-10-19", "13:00")),
    ]);
    assert.equal(r2.presentMinutes, 240);
    assert.equal(r2.status, "incomplete");
  });

  test("vắng: không sự kiện vào/ra → absent, presentMinutes null (không phải 0)", () => {
    const r = computeShift(day, []);
    assert.equal(r.status, "absent");
    assert.equal(r.presentMinutes, null);
    const onlyBreak = computeShift(day, [ev("break_start", vn("2026-10-19", "12:00"))]);
    assert.equal(onlyBreak.status, "absent");
  });

  test("vào hai lần cùng thiết bị → DUPLICATE_IN, giữ lần đầu; ra không có vào → OUT_WITHOUT_IN", () => {
    const dup = ev("in", vn("2026-10-19", "08:05"));
    const stray = ev("out", vn("2026-10-19", "07:30"));
    const r = computeShift({ ...day, breakMinutes: 0 }, [
      stray,
      ev("in", vn("2026-10-19", "08:00")),
      dup,
      ev("out", vn("2026-10-19", "17:00")),
    ]);
    assert.equal(r.presentMinutes, 540);
    assert.deepEqual(
      r.exceptions.map((e) => e.code),
      ["OUT_WITHOUT_IN", "DUPLICATE_IN"],
    );
  });

  test("cửa sổ ca: sự kiện ngoài [start−60', end+240'] không tính; khoảng bị cắt vào cửa sổ", () => {
    const r = computeShift({ ...day, breakMinutes: 0 }, [
      ev("in", vn("2026-10-19", "05:00")), // ngoài cửa sổ (sớm hơn 07:00)
      ev("in", vn("2026-10-19", "07:00")),
      ev("out", vn("2026-10-19", "21:00")),
    ]);
    assert.equal(r.presentMinutes, 14 * 60);
    const later = computeShift({ ...day, breakMinutes: 0 }, [
      ev("in", vn("2026-10-19", "08:00")),
      ev("out", vn("2026-10-19", "21:30")), // sau 21:00 → ngoài cửa sổ, coi như thiếu ra
    ]);
    assert.equal(later.status, "incomplete");
  });

  test("giây bị cắt về phút nguyên; nghỉ cố định không trừ khi có mặt ≤ thời lượng nghỉ", () => {
    const r = computeShift(day, [
      ev("in", new Date(vn("2026-10-19", "08:00").getTime() + 59_000)),
      ev("out", new Date(vn("2026-10-19", "08:45").getTime() + 1_000)),
    ]);
    assert.equal(r.presentMinutes, 45);
    assert.equal(r.breakMode, "none");
  });

  test("nghỉ ghi nằm ngoài khoảng có mặt không bị trừ; nghỉ thiếu cặp → UNPAIRED_BREAK", () => {
    const r = computeShift({ ...day, breakMinutes: 60 }, [
      ev("in", vn("2026-10-19", "08:00")),
      ev("out", vn("2026-10-19", "12:00")),
      ev("break_start", vn("2026-10-19", "12:00")),
      ev("break_end", vn("2026-10-19", "13:00")),
      ev("in", vn("2026-10-19", "13:00")),
      ev("out", vn("2026-10-19", "17:00")),
      ev("break_end", vn("2026-10-19", "15:00")),
    ]);
    assert.equal(r.breakMode, "recorded");
    assert.equal(r.presentMinutes, 480);
    assert.deepEqual(
      r.exceptions.map((e) => e.code),
      ["UNPAIRED_BREAK"],
    );
  });

  test("nghỉ cố định ca đêm trừ vào ngày chứa điểm giữa ca; nếu ngày đó không đủ thì trừ ngày nhiều phút nhất", () => {
    const r = computeShift(night, [
      ev("in", vn("2026-10-18", "22:00")),
      ev("out", vn("2026-10-19", "06:00")),
    ]);
    // Giữa ca 02:00 ngày D+1 → trừ 30' vào D+1.
    assert.deepEqual(r.segments, [
      { calendarDate: "2026-10-18", minutes: 120 },
      { calendarDate: "2026-10-19", minutes: 330 },
    ]);
    const lateHalf = computeShift({ ...night, start: "18:00", end: "06:00" }, [
      ev("in", vn("2026-10-18", "18:00")),
      ev("out", vn("2026-10-18", "23:00")),
    ]);
    // Giữa ca 00:00 D+1 nhưng D+1 không có phút → trừ vào D.
    assert.deepEqual(lateHalf.segments, [{ calendarDate: "2026-10-18", minutes: 270 }]);
  });

  test("S-AT-19: chỉ có giờ ra → incomplete (không phải ok 0 phút); ra lạc trước lần vào hợp lệ vẫn ok", () => {
    const r = computeShift(day, [ev("out", vn("2026-10-19", "17:00"))]);
    assert.equal(r.status, "incomplete");
    assert.equal(r.presentMinutes, 0);
    assert.deepEqual(
      r.exceptions.map((e) => e.code),
      ["OUT_WITHOUT_IN"],
    );
  });

  test("múi giờ có DST: ca 08:00–17:00 New York ngày đổi giờ vẫn tính đúng thời lượng thực", () => {
    // 2026-11-01: lùi giờ lúc 02:00 → ca đêm 22:00–06:00 dài 9 giờ thực.
    const ny: ShiftDefinition = {
      businessDate: "2026-10-31",
      start: "22:00",
      end: "06:00",
      breakMinutes: 0,
      tz: "America/New_York",
    };
    const b = shiftBounds(ny);
    assert.equal((b.end.getTime() - b.start.getTime()) / 3600_000, 9);
    const r = computeShift(ny, [ev("in", b.start), ev("out", b.end)]);
    assert.equal(r.presentMinutes, 540);
    assert.deepEqual(
      r.segments.map((s) => s.calendarDate),
      ["2026-10-31", "2026-11-01"],
    );
  });
});

describe("computeShifts — ca liền kề (S-AT-18)", () => {
  const D = "2026-10-19";
  const base = { businessDate: D, breakMinutes: 0, tz: VN };
  const am: ShiftDefinition = { ...base, start: "08:00", end: "12:00" };
  const pm: ShiftDefinition = { ...base, start: "13:00", end: "17:00" };
  type Mark = [ShiftEvent["kind"], string, string?];
  const run = (defs: ShiftDefinition[], marks: Mark[]) =>
    computeShifts(
      defs,
      marks.map(([k, t, device]) => ev(k, vn(D, t), device ?? null)),
    );
  const brief = (rs: ReturnType<typeof run>) => rs.map((r) => [r.status, r.presentMinutes]);

  test("kết quả theo thứ tự ca truyền vào, không theo giờ", () => {
    const marks: Mark[] = [
      ["in", "08:00"],
      ["out", "17:00"],
    ];
    assert.deepEqual(brief(run([am, pm], marks)), [
      ["ok", 270],
      ["ok", 270],
    ]);
    assert.deepEqual(run([pm, am], marks)[0]!.intervals, run([am, pm], marks)[1]!.intervals);
  });

  test("chỉ làm một ca: vào sớm/ra muộn trong khoảng giữa hai ca không làm ca kia thành có mặt", () => {
    assert.deepEqual(
      brief(
        run(
          [am, pm],
          [
            ["in", "12:20"],
            ["out", "17:00"],
          ],
        ),
      ),
      [
        ["absent", null],
        ["ok", 280],
      ],
    );
    assert.deepEqual(
      brief(
        run(
          [am, pm],
          [
            ["in", "08:00"],
            ["out", "12:40"],
          ],
        ),
      ),
      [
        ["ok", 280],
        ["absent", null],
      ],
    );
  });

  test("S-AT-27: làm liền rồi về giữa ca sau → chia theo ranh giới; ra muộn tới 30' vẫn là ca trước", () => {
    const leave = (out: string) =>
      brief(
        run(
          [am, pm],
          [
            ["in", "08:00"],
            ["out", out],
          ],
        ),
      );
    for (const [out, m] of [
      ["13:31", 61],
      ["14:29", 119],
      ["14:31", 121],
    ] as const)
      assert.deepEqual(leave(out), [
        ["ok", 270],
        ["ok", m],
      ]);
    assert.deepEqual(leave("13:30"), [
      ["ok", 330],
      ["absent", null],
    ]);
  });

  test("S-AT-27: quên chấm vào ca hai rồi về sớm → ca hai thiếu giờ vào, không phải vắng", () => {
    const r = run(
      [am, pm],
      [
        ["in", "08:00"],
        ["out", "12:00"],
        ["out", "14:20"],
      ],
    );
    assert.deepEqual(brief(r), [
      ["ok", 240],
      ["incomplete", 0],
    ]);
    assert.deepEqual(
      r[1]!.exceptions.map((e) => e.code),
      ["OUT_WITHOUT_IN"],
    );
  });

  test("bấm ra lần hai ngay sau ca trước không làm ca sau thành có đi làm", () => {
    assert.deepEqual(
      brief(
        run(
          [am, pm],
          [
            ["in", "08:00"],
            ["out", "12:00"],
            ["out", "12:40"],
          ],
        ),
      ),
      [
        ["ok", 240],
        ["absent", null],
      ],
    );
  });

  test("hai thiết bị chồng nhau ở hai ca: phút chồng chỉ tính một lần", () => {
    const r = run(
      [am, pm],
      [
        ["in", "08:00", "phone"],
        ["in", "12:20", "kiosk"],
        ["out", "12:40", "phone"],
        ["out", "17:00", "kiosk"],
      ],
    );
    assert.equal(
      r.reduce((s, x) => s + x.presentMinutes!, 0),
      540,
    );
  });

  test("nghỉ đã ghi trừ ở ca chứa nó; ca kia vẫn theo nghỉ cố định của mẫu", () => {
    const r = run(
      [am, { ...pm, breakMinutes: 15 }],
      [
        ["in", "08:00"],
        ["break_start", "10:00"],
        ["break_end", "10:20"],
        ["out", "17:00"],
      ],
    );
    assert.deepEqual(
      r.map((x) => [x.breakMode, x.presentMinutes]),
      [
        ["recorded", 250],
        ["fixed", 255],
      ],
    );
  });

  test("hai ca lồng nhau: tổng không vượt thời gian có mặt thật", () => {
    const r = run(
      [
        { ...base, start: "08:00", end: "17:00" },
        { ...base, start: "09:00", end: "12:00" },
      ],
      [
        ["in", "08:00"],
        ["out", "17:00"],
      ],
    );
    assert.deepEqual(brief(r), [
      ["ok", 540],
      ["absent", null],
    ]);
  });

  test("hai ca cách nhau ≥ 12 giờ không nối dù cửa sổ rộng chồng nhau: quên ra hôm trước vẫn là thiếu giờ ra", () => {
    const wide = { ...base, start: "08:00", end: "17:00", earlyGraceMinutes: 720, lateGraceMinutes: 720 };
    const r = computeShifts(
      [wide, { ...wide, businessDate: "2026-10-20" }],
      [ev("in", vn(D, "08:00")), ev("out", vn("2026-10-20", "17:00"))],
    );
    assert.deepEqual(brief(r), [
      ["incomplete", 0],
      ["incomplete", 0],
    ]);
  });
});

describe("counterpartDevice — thiết bị cho sự kiện thêm tay (S-AT-22)", () => {
  const at = (t: string) => vn("2026-10-19", t);
  test("giờ ra → lần vào còn mở gần nhất; giờ vào → lần ra chưa có vào gần nhất phía sau; không khớp → null", () => {
    const list = [ev("in", at("08:00"), "a"), ev("out", at("12:00"), "a"), ev("in", at("09:00"), "b")];
    assert.equal(counterpartDevice(list, "out", at("17:00")), "b", "a đã khép lúc 12:00");
    assert.equal(counterpartDevice(list, "out", at("08:30")), "a");
    assert.equal(counterpartDevice(list, "out", at("07:30")), null);
    assert.equal(counterpartDevice([ev("out", at("17:00"), "c")], "in", at("08:00")), "c");
    assert.equal(counterpartDevice(list, "break_end", at("10:00")), null);
    assert.equal(counterpartDevice([], "in", at("08:00")), null);
  });
});
