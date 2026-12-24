// Ca liền kề: sự kiện muộn làm đổi số của kỳ đã khoá bên cạnh, và bỏ ca giữa khi một đầu cặp vào–ra còn chờ xử lý
// (SPEC-attendance S-AT-60, S-AT-61). Postgres thật.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { recordEvent, type Kind } from "../../lib/attendance/events.ts";
import { computeLines } from "../../lib/attendance/period.ts";
import { postShiftRemove, postShiftsRemove } from "../../lib/attendance/shift-routes.ts";
import { attendanceWorld, expectError, type Session, type World } from "../helpers/attendance.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();

describe("ca liền kề", () => {
  let w: World;
  let night: string, morning: string, a: string, b: string, c: string;

  const template = async (code: string, start: string, end: string): Promise<string> =>
    (
      await w.db.admin.query(
        `INSERT INTO shift_template (company_id, code, name, start_time, end_time, late_grace_minutes)
         VALUES ($1, $2::text, $2::text, $3, $4, 240) RETURNING id`,
        [w.org.companyId, code, start, end],
      )
    ).rows[0].id;
  const assign = async (s: Session, tpl: string, date: string): Promise<string> =>
    (
      await w.db.admin.query(
        `INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [w.org.companyId, s.employeeId, date, tpl],
      )
    ).rows[0].id;
  /** Chấm đúng lúc theo giờ Việt Nam; `key` để thử gửi lặp. */
  const clock = (s: Session, kind: Kind, local: string, key: string = randomUUID()) => {
    const at = new Date(`${local}:00+07:00`);
    return recordEvent(
      w.db.app,
      { userId: s.userId, companyId: w.org.companyId, employeeId: s.employeeId },
      { idempotencyKey: key, kind, deviceTime: at, source: "gps", device: "d1" },
      at,
    );
  };
  const lines = async (s: Session, date: string) =>
    (await computeLines(w.db.app, w.org.companyId, date, date, s.employeeId)).map((l) => [
      l.status,
      l.presentMinutes,
    ]);
  /** Sự kiện đã nhận từ trước khi khoá kỳ (giờ UTC). */
  const accepted = async (s: Session, kind: Kind, at: string) => {
    await w.db.admin.query(
      `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, device, status)
       VALUES ($1, $2, $3, 'x', $4, $5, 'gps', 'd1', 'accepted')`,
      [w.org.companyId, s.employeeId, randomUUID(), kind, at],
    );
  };

  before(async () => {
    w = await attendanceWorld();
    night = await template("DEM", "22:00", "06:00");
    morning = await template("SANG", "06:00", "14:00");
    a = await template("A", "08:00", "12:00");
    b = await template("B", "12:00", "17:00");
    c = await template("C", "17:00", "21:00");
    await w.lockedPeriod("2026-07-01", "2026-07-31");
  });
  after(() => w.db.close());

  test("S-AT-60 ra lúc 14:00 kéo dài ca đêm của kỳ đã khoá → cần xác minh, số của kỳ khoá không đổi; gửi lặp trả cùng trạng thái", async () => {
    await assign(w.emp, night, "2026-07-31");
    await assign(w.emp, morning, "2026-08-01");
    await accepted(w.emp, "in", "2026-07-31T15:00:00Z");
    const locked = await lines(w.emp, "2026-07-31");
    assert.deepEqual(locked, [["incomplete", 0]]);
    const key = randomUUID();
    const r = await clock(w.emp, "out", "2026-08-01T14:00", key);
    assert.deepEqual([r.status, r.reviewReason], ["needs_review", "LATE_FOR_LOCKED_PERIOD"]);
    assert.deepEqual(await lines(w.emp, "2026-07-31"), locked);
    const again = await clock(w.emp, "out", "2026-08-01T14:00", key);
    assert.deepEqual([again.replayed, again.status, again.eventId], [true, "needs_review", r.eventId]);
  });

  test("S-AT-60 ca đêm đã đủ cặp: vào, ra ca sáng của kỳ đang mở vẫn được nhận ngay", async () => {
    await assign(w.colleague, night, "2026-07-31");
    await assign(w.colleague, morning, "2026-08-01");
    await accepted(w.colleague, "in", "2026-07-31T15:00:00Z");
    await accepted(w.colleague, "out", "2026-07-31T23:00:00Z");
    const locked = await lines(w.colleague, "2026-07-31");
    const rin = await clock(w.colleague, "in", "2026-08-01T06:05");
    const rout = await clock(w.colleague, "out", "2026-08-01T14:00");
    assert.deepEqual([rin.status, rout.status], ["accepted", "accepted"]);
    assert.deepEqual(await lines(w.colleague, "2026-07-31"), locked);
  });

  test("S-AT-60 kỳ liền kề còn mở → cặp vắt hai ca được nhận", async () => {
    await assign(w.outsider, night, "2026-08-10");
    await assign(w.outsider, morning, "2026-08-11");
    await clock(w.outsider, "in", "2026-08-10T22:00");
    assert.equal((await clock(w.outsider, "out", "2026-08-11T14:00")).status, "accepted");
  });

  describe("S-AT-61 bỏ ca giữa", () => {
    const day = async (s: Session, date: string) => {
      const ids: string[] = [];
      for (const tpl of [a, b, c]) ids.push(await assign(s, tpl, date));
      return ids[1]!;
    };
    const removeOne = (id: string) => w.post(postShiftRemove, `/attendance/shifts/${id}/remove`, w.lead);
    const removeMany = (s: Session, date: string) =>
      w.post(postShiftsRemove, "/attendance/shifts/remove", w.lead, {
        employee_ids: [s.employeeId],
        shift_template_id: b,
        from: date,
        to: date,
      });
    const mark = (eventId: string, status: "needs_review" | "rejected") =>
      w.db.admin.query(
        "UPDATE attendance_event SET status = $2, review_reason = 'CLOCK_SKEW' WHERE id = $1",
        [eventId, status],
      );
    const addEvent = async (s: Session, kind: Kind, local: string): Promise<string> =>
      (
        await w.db.admin.query(
          `INSERT INTO attendance_adjustment (company_id, employee_id, action, new_kind, new_at, reason, after, created_by_user_id)
           VALUES ($1, $2, 'add_event', $3, $4, 'quên chấm', '{}', $5) RETURNING id`,
          [w.org.companyId, s.employeeId, kind, new Date(`${local}:00+07:00`), s.userId],
        )
      ).rows[0].id;

    test("giờ ra đang cần xác minh → 409 SHIFT_HAS_EVENTS, cả bỏ một và bỏ nhiều; giờ ra đã bị bác → bỏ được", async () => {
      const date = "2026-09-01";
      const mid = await day(w.emp, date);
      await clock(w.emp, "in", `${date}T08:00`);
      const out = await clock(w.emp, "out", `${date}T21:00`);
      await mark(out.eventId, "needs_review");
      expectError(await removeOne(mid), 409, "SHIFT_HAS_EVENTS");
      expectError(await removeMany(w.emp, date), 409, "SHIFT_HAS_EVENTS");
      await mark(out.eventId, "rejected");
      assert.equal((await removeOne(mid)).status, 200);
    });

    test("giờ ra đang chờ duyệt ở đơn sửa công → 409; đơn đã huỷ → bỏ được", async () => {
      const date = "2026-09-02";
      await day(w.emp, date);
      await clock(w.emp, "in", `${date}T08:00`);
      const id = await addEvent(w.emp, "out", `${date}T21:00`);
      expectError(await removeMany(w.emp, date), 409, "SHIFT_HAS_EVENTS");
      await w.db.admin.query("UPDATE attendance_adjustment SET status = 'cancelled' WHERE id = $1", [id]);
      assert.deepEqual((await removeMany(w.emp, date)).body, { removed: 1 });
    });

    test("cả hai đầu cặp đều đang chờ (vào cần xác minh, ra ở đơn sửa công) → 409", async () => {
      const date = "2026-09-03";
      const mid = await day(w.emp, date);
      const rin = await clock(w.emp, "in", `${date}T08:00`);
      await mark(rin.eventId, "needs_review");
      await addEvent(w.emp, "out", `${date}T21:00`);
      expectError(await removeOne(mid), 409, "SHIFT_HAS_EVENTS");
    });

    test("không có sự kiện nào, hoặc cặp chờ xác minh chỉ nằm ở ca đầu → bỏ được", async () => {
      const free = await day(w.colleague, "2026-09-01");
      assert.equal((await removeOne(free)).status, 200);
      const mid = await day(w.colleague, "2026-09-03");
      await clock(w.colleague, "in", "2026-09-03T08:00");
      const out = await clock(w.colleague, "out", "2026-09-03T12:00");
      await mark(out.eventId, "needs_review");
      assert.equal((await removeOne(mid)).status, 200);
    });

    test("đơn huỷ giờ ra bấm nhầm đang chờ, đã có giờ ra cuối ngày → 409; đơn huỷ bị rút → bỏ được", async () => {
      const date = "2026-09-04";
      const mid = await day(w.emp, date);
      await clock(w.emp, "in", `${date}T08:00`);
      const wrong = await clock(w.emp, "out", `${date}T12:00`);
      await clock(w.emp, "out", `${date}T21:00`);
      const { rows } = await w.db.admin.query<{ id: string }>(
        `INSERT INTO attendance_adjustment (company_id, employee_id, action, target_event_id, reason, after, created_by_user_id)
         VALUES ($1, $2, 'void_event', $3, 'bấm nhầm', '{}', $4) RETURNING id`,
        [w.org.companyId, w.emp.employeeId, wrong.eventId, w.emp.userId],
      );
      expectError(await removeOne(mid), 409, "SHIFT_HAS_EVENTS");
      await w.db.admin.query("UPDATE attendance_adjustment SET status = 'cancelled' WHERE id = $1", [
        rows[0]!.id,
      ]);
      assert.equal((await removeOne(mid)).status, 200);
    });

    test("một nghìn lần chấm chờ xác minh trong nhóm ca → bỏ ca vẫn trả lời nhanh", async () => {
      const date = "2026-09-05";
      const first = await assign(w.emp, a, date);
      const last = await assign(w.emp, c, date);
      await w.db.admin.query(
        `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, device, status, review_reason, shift_assignment_id)
         SELECT $1, $2, gen_random_uuid(), 'x', CASE WHEN g % 2 = 0 THEN 'in' ELSE 'out' END,
                $3::timestamptz + g * interval '10 seconds', 'gps', 'd1', 'needs_review', 'FUTURE_TIME', $4
         FROM generate_series(1, 1000) g`,
        [w.org.companyId, w.emp.employeeId, `${date}T01:00:00Z`, first],
      );
      const t0 = performance.now();
      assert.equal((await removeOne(last)).status, 200);
      const ms = performance.now() - t0;
      assert.ok(ms < 2000, `mất ${Math.round(ms)} ms`);
    });
  });
});
