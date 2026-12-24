// Xác minh sự kiện chấm công (SPEC-attendance S-AT-63): chấp nhận hoặc bác một lần chấm `needs_review`. Route thật, Postgres thật.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { POST as postReview } from "../../app/api/app/attendance/events/[id]/review/route.ts";
import { computeLines } from "../../lib/attendance/period.ts";
import { listReviews } from "../../lib/attendance/review.ts";
import { postSync } from "../../lib/offline/sync-route.ts";
import { attendanceWorld, expectError, type Session, type World } from "../helpers/attendance.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();
const PAGE = { limit: 100, offset: 0 };

describe("xác minh lần chấm", () => {
  let w: World;

  const insert = async (sql: string, params: unknown[]): Promise<string> =>
    (await w.db.admin.query<{ id: string }>(sql, params)).rows[0]!.id;
  const event = (s: Session, kind: string, at: string | Date, reason: string | null = "CLOCK_SKEW") =>
    insert(
      `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, device, status, review_reason)
       VALUES ($1, $2, $3, 'x', $4, $5, 'gps', 'd1', $6, $7) RETURNING id`,
      [
        w.org.companyId,
        s.employeeId,
        randomUUID(),
        kind,
        at,
        reason === null ? "accepted" : "needs_review",
        reason,
      ],
    );
  const shift = async (s: Session, date: string, start: string, end: string) => {
    const tpl = await insert(
      `INSERT INTO shift_template (company_id, code, name, start_time, end_time, late_grace_minutes)
       VALUES ($1, $2, 'Ca', $3, $4, 240) RETURNING id`,
      [w.org.companyId, randomUUID().slice(0, 8), start, end],
    );
    await insert(
      `INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id) VALUES ($1, $2, $3, $4) RETURNING id`,
      [w.org.companyId, s.employeeId, date, tpl],
    );
  };
  const review = (s: Session, id: string, decision: string, note: string | null = "đã xem camera") =>
    w.post(postReview, `/attendance/events/${id}/review`, s, { decision, note });
  const stored = async (id: string) =>
    (await w.db.admin.query("SELECT status, review_reason FROM attendance_event WHERE id = $1", [id]))
      .rows[0];
  const versionOf = async (code: string): Promise<number> =>
    (
      await w.db.admin.query(
        "SELECT current_version FROM attendance_period WHERE company_id = $1 AND code = $2",
        [w.org.companyId, code],
      )
    ).rows[0].current_version;
  const lockedPeriod = (from: string, to: string) =>
    w.db.admin.query(
      `INSERT INTO attendance_period (company_id, code, start_date, end_date, status, locked_at, current_version)
       VALUES ($1, $2::text, $2::text::date, $3, 'locked', now(), 1)`,
      [w.org.companyId, from, to],
    );
  const present = async (s: Session, date: string) =>
    (await computeLines(w.db.app, w.org.companyId, date, date, s.employeeId)).map((l) => l.presentMinutes);

  before(async () => {
    w = await attendanceWorld();
    await lockedPeriod("2026-07-01", "2026-07-31");
  });
  after(() => w.db.close());

  test("S-AT-63 chấp nhận → tính vào công, lý do cũ nằm ở audit; bác → không tính, giữ lý do; làm lần hai → 409", async () => {
    await shift(w.emp, "2026-09-01", "08:00", "12:00");
    await event(w.emp, "in", "2026-09-01T01:00:00Z", null);
    const out = await event(w.emp, "out", "2026-09-01T05:00:00Z", "CLOCK_SKEW,NO_LOCATION_PROOF");
    assert.deepEqual(await present(w.emp, "2026-09-01"), [0]);
    assert.equal((await review(w.lead, out, "accept")).status, 200);
    assert.deepEqual(await stored(out), { status: "accepted", review_reason: null });
    assert.deepEqual(await present(w.emp, "2026-09-01"), [240]);
    const { rows } = await w.db.admin.query(
      "SELECT before, after, reason FROM audit_event WHERE action = 'attendance.review' AND object_id = $1",
      [out],
    );
    assert.deepEqual(rows, [
      {
        before: { status: "needs_review", reviewReason: "CLOCK_SKEW,NO_LOCATION_PROOF" },
        after: { status: "accepted" },
        reason: "đã xem camera",
      },
    ]);
    expectError(await review(w.lead, out, "reject"), 409, "INVALID_STATE");

    const bad = await event(w.emp, "in", "2026-09-01T02:00:00Z");
    assert.equal((await review(w.hr, bad, "reject")).status, 200);
    assert.deepEqual(await stored(bad), { status: "rejected", review_reason: "CLOCK_SKEW" });
    assert.deepEqual(await present(w.emp, "2026-09-01"), [240]);
    expectError(await review(w.hr, bad, "accept"), 409, "INVALID_STATE");
  });

  test("S-AT-63 thiếu lý do → 400; quyết định lạ → 400; lần chấm đã nhận hoặc đã huỷ → 409; không có → 404", async () => {
    const id = await event(w.emp, "in", "2026-09-02T01:00:00Z");
    for (const note of [null, "", "   "])
      assert.equal((await review(w.lead, id, "accept", note)).status, 400);
    assert.equal((await review(w.lead, id, "duyet")).status, 400);
    assert.deepEqual(await stored(id), { status: "needs_review", review_reason: "CLOCK_SKEW" });
    expectError(
      await review(w.lead, await event(w.emp, "in", "2026-09-02T01:05:00Z", null), "accept"),
      409,
      "INVALID_STATE",
    );
    const adj = await insert(
      `INSERT INTO attendance_adjustment (company_id, employee_id, action, target_event_id, reason, after, status, created_by_user_id)
       VALUES ($1, $2, 'void_event', $3, 'nhầm', '{}', 'approved', $4) RETURNING id`,
      [w.org.companyId, w.emp.employeeId, id, w.emp.userId],
    );
    await w.db.admin.query("UPDATE attendance_event SET voided_by_adjustment_id = $2 WHERE id = $1", [
      id,
      adj,
    ]);
    expectError(await review(w.lead, id, "accept"), 409, "INVALID_STATE");
    expectError(await review(w.lead, randomUUID(), "accept"), 404, "NOT_FOUND");
  });

  test("S-AT-63 giờ thiết bị ở tương lai quá dung sai: không chấp nhận được (422), bác được", async () => {
    const id = await event(w.emp, "out", new Date(Date.now() + 3_600_000), "FUTURE_TIME");
    expectError(await review(w.lead, id, "accept"), 422, "VALIDATION");
    assert.equal((await review(w.lead, id, "reject")).status, 200);
  });

  test("S-AT-63 hai người cùng xử lý một lần chấm: một bên được, một bên 409", async () => {
    const id = await event(w.emp, "in", "2026-09-03T01:00:00Z");
    const r = await Promise.all([review(w.lead, id, "accept"), review(w.hr, id, "reject")]);
    assert.deepEqual(r.map((x) => x.status).sort(), [200, 409]);
    const { rows } = await w.db.admin.query(
      "SELECT 1 FROM audit_event WHERE action = 'attendance.review' AND object_id = $1",
      [id],
    );
    assert.equal(rows.length, 1);
  });

  test("S-AT-63 api1-bola api5-bfla POST /api/app/attendance/events/[id]/review — nhân viên, trưởng nhóm phòng khác → 403; lần chấm của mình → 409; công ty khác → 404", async () => {
    const mine = await event(w.emp, "in", "2026-09-04T01:00:00Z");
    for (const s of [w.emp, w.colleague]) expectError(await review(s, mine, "accept"), 403, "FORBIDDEN");
    const far = await event(w.outsider, "in", "2026-09-04T01:00:00Z");
    expectError(await review(w.lead, far, "accept"), 403, "FORBIDDEN");
    expectError(await review(w.hrOther, mine, "accept"), 404, "NOT_FOUND");
    const own = await event(w.lead, "in", "2026-09-04T01:00:00Z");
    expectError(await review(w.lead, own, "accept"), 409, "SELF_APPROVAL");
    for (const id of [mine, far, own]) assert.equal((await stored(id)).status, "needs_review");
    const ids = async (s: Session) =>
      (await listReviews(w.db.app, await w.actor(s), PAGE)).items.map((x) => x.id);
    const lead = await ids(w.lead);
    assert.ok(lead.includes(mine) && !lead.includes(far) && !lead.includes(own));
    assert.ok((await ids(w.hr)).includes(far));
    assert.deepEqual([await ids(w.emp), await ids(w.hrOther)], [[], []]);
  });

  test("S-AT-63 kỳ đã khoá: trưởng nhóm 403, HR 200 và phát hành phiên bản mới; bác thì không phát hành", async () => {
    await shift(w.emp, "2026-07-10", "08:00", "12:00");
    await event(w.emp, "in", "2026-07-10T01:00:00Z", null);
    const out = await event(w.emp, "out", "2026-07-10T05:00:00Z", "LATE_FOR_LOCKED_PERIOD");
    const row = async (s: Session) =>
      (await listReviews(w.db.app, await w.actor(s), PAGE)).items.find((x) => x.id === out)!;
    assert.deepEqual([(await row(w.lead)).lockedToMe, (await row(w.hr)).lockedToMe], ["own", null]);
    for (const d of ["accept", "reject"]) expectError(await review(w.lead, out, d), 403, "FORBIDDEN");
    assert.equal(await versionOf("2026-07-01"), 1);
    assert.equal((await review(w.hr, out, "accept")).status, 200);
    assert.equal(await versionOf("2026-07-01"), 2);
    const { rows } = await w.db.admin.query(
      `SELECT l.present_minutes FROM period_line l JOIN attendance_period p ON p.id = l.period_id
       WHERE p.code = '2026-07-01' AND l.version = 2 AND l.employee_id = $1 AND l.business_date = '2026-07-10'`,
      [w.emp.employeeId],
    );
    assert.deepEqual(rows, [{ present_minutes: 240 }]);
    const extra = await event(w.emp, "in", "2026-07-11T01:00:00Z", "LATE_FOR_LOCKED_PERIOD");
    assert.equal((await review(w.hr, extra, "reject")).status, 200);
    assert.equal(await versionOf("2026-07-01"), 2);
  });

  test("S-AT-63 lần ra của kỳ đang mở kéo dài ca đêm của kỳ đã khoá: trưởng nhóm không chấp nhận được, HR thì kỳ khoá có bản mới", async () => {
    await shift(w.colleague, "2026-07-31", "22:00", "06:00");
    await shift(w.colleague, "2026-08-01", "06:00", "14:00");
    await event(w.colleague, "in", "2026-07-31T15:00:00Z", null);
    const out = await event(w.colleague, "out", "2026-08-01T07:00:00Z", "LATE_FOR_LOCKED_PERIOD");
    const before = await versionOf("2026-07-01");
    expectError(await review(w.lead, out, "accept"), 403, "FORBIDDEN");
    assert.equal((await stored(out)).status, "needs_review");
    assert.equal((await review(w.hr, out, "accept")).status, 200);
    assert.equal(await versionOf("2026-07-01"), before + 1);
  });

  test("S-AT-63 lần chấm chỉ làm đổi số của kỳ khoá liền kề: trưởng nhóm không chấp nhận được nhưng bác được", async () => {
    await shift(w.emp, "2026-07-31", "22:00", "06:00");
    await shift(w.emp, "2026-08-01", "06:00", "14:00");
    await event(w.emp, "in", "2026-07-31T15:00:00Z", null);
    const out = await event(w.emp, "out", "2026-08-01T07:00:00Z", "LATE_FOR_LOCKED_PERIOD");
    const row = async (s: Session) =>
      (await listReviews(w.db.app, await w.actor(s), PAGE)).items.find((x) => x.id === out)!;
    assert.deepEqual([(await row(w.lead)).lockedToMe, (await row(w.hr)).lockedToMe], ["adjacent", null]);
    expectError(await review(w.lead, out, "accept"), 403, "FORBIDDEN");
    const before = await versionOf("2026-07-01");
    assert.equal((await review(w.lead, out, "reject")).status, 200);
    assert.equal((await stored(out)).status, "rejected");
    assert.equal(await versionOf("2026-07-01"), before);
  });

  test("S-AT-63 gửi lặp lần chấm đã bị bác → rejected kèm câu nói không được tính", async () => {
    const item = {
      id: randomUUID(),
      kind: "attendance",
      created_at: new Date().toISOString(),
      payload: { kind: "in", device_time: new Date(Date.now() + 3_600_000).toISOString(), source: "gps" },
    };
    const send = async () =>
      (await w.post(postSync, "/sync", w.colleague, { items: [item] })).body.results[0];
    const first = await send();
    assert.equal(first.status, "needs_review");
    assert.equal((await review(w.lead, first.eventId, "reject")).status, 200);
    const again = await send();
    assert.deepEqual([again.ok, again.status, again.eventId], [true, "rejected", first.eventId]);
    assert.match(again.reviewText, /không được tính/);
  });
});
