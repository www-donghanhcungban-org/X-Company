// Đơn công tác và làm từ xa (SPEC-attendance S-AT-65, S-AT-66): gửi, duyệt, huỷ và tác dụng lên lần chấm. Route thật, Postgres thật.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { POST as postTrip } from "../../app/api/app/trip-requests/route.ts";
import { pendingApprovals } from "../../lib/attendance/approvals.ts";
import { recordEvent, type EventInput } from "../../lib/attendance/events.ts";
import { getMyRequests, postCancelMyRequest } from "../../lib/attendance/leave-routes.ts";
import { postDecision } from "../../lib/attendance/request-routes.ts";
import { tripResponsibles } from "../../lib/attendance/trips.ts";
import { todayView } from "../../lib/today/index.ts";
import { attendanceWorld, expectError, type Session, type World } from "../helpers/attendance.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();

describe("công tác và làm từ xa", () => {
  let w: World;
  let siteA: string, siteB: string;

  const insert = async (sql: string, params: unknown[]): Promise<string> =>
    (await w.db.admin.query<{ id: string }>(sql, params)).rows[0]!.id;
  const send = (s: Session, start: string, end: string, extra: object = {}) =>
    w.post(postTrip, "/trip-requests", s, {
      kind: "business_trip",
      start_date: start,
      end_date: end,
      reason: "khảo sát công trường",
      responsible_employee_id: w.lead.employeeId,
      ...extra,
    });
  const sent = async (s: Session, start: string, end: string, extra: object = {}): Promise<string> => {
    const r = await send(s, start, end, extra);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id;
  };
  const decide = (s: Session, id: string, decision = "approve", note: string | null = null) =>
    w.post(postDecision, `/approvals/trip/${id}/${decision}`, s, { note });
  const cancel = (s: Session, id: string) => w.post(postCancelMyRequest, `/me/requests/trip/${id}/cancel`, s);
  const statusOf = async (id: string) =>
    (await w.db.admin.query("SELECT status FROM attendance_trip WHERE id = $1", [id])).rows[0].status;
  const shift = async (s: Session, date: string, start: string, end: string) => {
    const tpl = await insert(
      `INSERT INTO shift_template (company_id, code, name, start_time, end_time, late_grace_minutes)
       VALUES ($1, $2, 'Ca', $3, $4, 60) RETURNING id`,
      [w.org.companyId, randomUUID().slice(0, 8), start, end],
    );
    await insert(
      `INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id, worksite_id)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [w.org.companyId, s.employeeId, date, tpl, siteA],
    );
  };
  /** Chấm ở địa điểm khác ca, không có bằng chứng vị trí; trả mã lý do. */
  const clock = async (s: Session, kind: "in" | "out", local: string, extra: Partial<EventInput> = {}) => {
    const at = new Date(`${local}:00+07:00`);
    const r = await recordEvent(
      w.db.app,
      { userId: s.userId, companyId: w.org.companyId, employeeId: s.employeeId },
      { idempotencyKey: randomUUID(), kind, deviceTime: at, source: "gps", worksiteId: siteB, ...extra },
      at,
    );
    return r.reviewReason;
  };

  before(async () => {
    w = await attendanceWorld();
    const site = (code: string) =>
      insert(
        "INSERT INTO worksite (company_id, branch_id, code, name) VALUES ($1, $2, $3, $3) RETURNING id",
        [w.org.companyId, w.org.branchId, code],
      );
    siteA = await site("A");
    siteB = await site("B");
    await w.db.admin.query(
      "INSERT INTO attendance_policy (company_id, valid_from, require_location_proof) VALUES ($1, '2026-01-01', true)",
      [w.org.companyId],
    );
    await w.lockedPeriod("2026-07-01", "2026-07-31");
  });
  after(() => w.db.close());

  test("S-AT-65 nhân viên gửi, trưởng nhóm thấy và duyệt; có ở Đơn của tôi; duyệt lần hai → 409", async () => {
    const id = await sent(w.emp, "2027-03-01", "2027-03-03", { kind: "remote" });
    const item = (await pendingApprovals(w.db.app, await w.actor(w.lead))).find((x) => x.id === id)!;
    assert.deepEqual([item.type, item.blockedReason], ["trip", null]);
    assert.equal((await todayView(w.db.app, await w.actor(w.emp))).myPending, 1);
    assert.match(item.summary, /Làm từ xa.*01\/03\/2027.*03\/03\/2027.*khảo sát công trường/);
    const mine = async () =>
      (await w.get(getMyRequests, "/me/requests", w.emp)).body.items.find((x: { id: string }) => x.id === id);
    const { type, trip_kind, business_date, end_date, status } = await mine();
    assert.deepEqual(
      { type, trip_kind, business_date, end_date, status },
      {
        type: "trip",
        trip_kind: "remote",
        business_date: "2027-03-01",
        end_date: "2027-03-03",
        status: "pending",
      },
    );
    assert.equal((await decide(w.lead, id)).status, 200);
    assert.equal((await mine()).status, "approved");
    expectError(await decide(w.hr, id, "reject", "muộn"), 409, "INVALID_STATE");
    expectError(await cancel(w.emp, id), 409, "INVALID_STATE");
    const { rows } = await w.db.admin.query(
      "SELECT action FROM audit_event WHERE object_type = 'attendance_trip' AND object_id = $1 ORDER BY seq",
      [id],
    );
    assert.deepEqual(
      rows.map((r) => r.action),
      ["trip.request", "trip.approve"],
    );
  });

  test("S-AT-65 đầu vào sai: ngày ngược, quá 31 ngày, thiếu lý do, người phụ trách là chính mình, đã nghỉ việc hoặc không có; đúng 31 ngày thì được", async () => {
    expectError(await send(w.emp, "2027-04-02", "2027-04-01"), 422, "VALIDATION");
    expectError(await send(w.emp, "2027-04-01", "2027-05-02"), 422, "VALIDATION");
    assert.equal((await send(w.emp, "2027-04-01", "2027-04-02", { reason: "  " })).status, 400);
    assert.equal((await send(w.emp, "2027-04-01", "2027-04-02", { kind: "nghi" })).status, 400);
    assert.equal((await send(w.emp, "0000-01-01", "0000-01-02")).status, 400);
    for (const responsible of [w.emp.employeeId, w.hrOther.employeeId, randomUUID()])
      expectError(
        await send(w.emp, "2027-04-01", "2027-04-02", { responsible_employee_id: responsible }),
        422,
        "VALIDATION",
      );
    await w.db.admin.query("UPDATE employee SET terminated_on = '2026-01-02' WHERE id = $1", [
      w.outsider.employeeId,
    ]);
    expectError(
      await send(w.emp, "2027-04-01", "2027-04-02", { responsible_employee_id: w.outsider.employeeId }),
      422,
      "VALIDATION",
    );
    await w.db.admin.query("UPDATE employee SET terminated_on = NULL WHERE id = $1", [w.outsider.employeeId]);
    await sent(w.emp, "2027-04-01", "2027-05-01");
  });

  test("S-AT-65 chồng ngày với đơn chờ hoặc đã duyệt → 409 (cả khi gửi cùng lúc); đơn đã huỷ hoặc bị từ chối thì không giữ chỗ; ngày thuộc kỳ đã khoá → 422", async () => {
    const first = await sent(w.colleague, "2027-06-10", "2027-06-12");
    expectError(await send(w.colleague, "2027-06-12", "2027-06-14"), 409, "TRIP_OVERLAP");
    assert.equal((await cancel(w.colleague, first)).status, 200);
    const second = await sent(w.colleague, "2027-06-12", "2027-06-14");
    expectError(await decide(w.lead, second, "reject"), 422, "VALIDATION");
    assert.equal((await decide(w.lead, second, "reject", "không cần")).status, 200);
    const both = await Promise.all([0, 1].map(() => send(w.colleague, "2027-06-12", "2027-06-14")));
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
    await sent(w.colleague, "2027-06-15", "2027-06-15");
    expectError(await send(w.colleague, "2026-07-31", "2026-08-02"), 422, "PERIOD_LOCKED");
  });

  test("S-AT-65 api1-bola POST /api/app/trip-requests — gửi hộ cần quyền duyệt trên nhân viên; người tạo và chính chủ không tự duyệt; đơn người khác không huỷ được", async () => {
    const as = (s: Session, employee_id: string) =>
      send(s, "2027-08-02", "2027-08-03", { employee_id, responsible_employee_id: w.hr.employeeId });
    expectError(await as(w.emp, w.colleague.employeeId), 403, "FORBIDDEN");
    expectError(await as(w.lead, w.outsider.employeeId), 403, "FORBIDDEN");
    expectError(await as(w.hrOther, w.emp.employeeId), 404, "NOT_FOUND");
    const r = await as(w.lead, w.emp.employeeId);
    assert.equal(r.status, 201);
    const id = r.body.id as string;
    expectError(await decide(w.lead, id), 409, "SELF_APPROVAL");
    expectError(await decide(w.emp, id), 403, "FORBIDDEN");
    expectError(await decide(w.hrOther, id), 404, "NOT_FOUND");
    for (const s of [w.lead, w.colleague, w.hrOther]) expectError(await cancel(s, id), 404, "NOT_FOUND");
    assert.equal(await statusOf(id), "pending");
    assert.equal((await decide(w.hr, id)).status, 200);
  });

  test("S-AT-65 người phụ trách để chọn: quản lý trực tiếp và người cùng phòng, phòng cấp trên; không có chính mình, phòng khác, công ty khác", async () => {
    const ids = (await tripResponsibles(w.db.app, await w.actor(w.emp))).map((x) => x.id);
    assert.ok(ids.includes(w.lead.employeeId) && ids.includes(w.colleague.employeeId));
    for (const s of [w.emp, w.outsider, w.hrOther]) assert.ok(!ids.includes(s.employeeId));
    await w.db.admin.query("UPDATE employment_history SET manager_employee_id = $2 WHERE employee_id = $1", [
      w.emp.employeeId,
      w.outsider.employeeId,
    ]);
    const after = (await tripResponsibles(w.db.app, await w.actor(w.emp))).map((x) => x.id);
    assert.ok(after.includes(w.outsider.employeeId));
  });

  describe("S-AT-66 tác dụng lên lần chấm", () => {
    /** Duyệt thật bằng SQL với mốc duyệt cho trước (đơn duyệt qua route lấy giờ hiện tại). */
    const trip = (s: Session, start: string, end: string, status: string, decidedAt: string | null) =>
      insert(
        `INSERT INTO attendance_trip (company_id, employee_id, kind, start_date, end_date, reason, responsible_employee_id, status,
           decided_by_user_id, decided_at, created_by_user_id)
         VALUES ($1, $2, 'business_trip', $3, $4, 'x', $5, $6, $7, $8, $9) RETURNING id`,
        [
          w.org.companyId,
          s.employeeId,
          start,
          end,
          w.hr.employeeId,
          status,
          decidedAt === null ? null : w.hr.userId,
          decidedAt,
          s.userId,
        ],
      );
    const BOTH = "WORKSITE_MISMATCH,NO_LOCATION_PROOF";

    test("đơn đã duyệt: ngày đầu và ngày cuối đều không bị nghi sai địa điểm, thiếu bằng chứng; ngày trước và sau vẫn bị", async () => {
      await trip(w.emp, "2026-09-02", "2026-09-03", "approved", "2026-09-01T00:00:00Z");
      for (const d of ["01", "02", "03", "04"]) await shift(w.emp, `2026-09-${d}`, "08:00", "17:00");
      const reasons: (string | null)[] = [];
      for (const d of ["01", "02", "03", "04"]) reasons.push(await clock(w.emp, "in", `2026-09-${d}T08:00`));
      assert.deepEqual(reasons, [BOTH, null, null, BOTH]);
    });

    test("ca qua đêm bắt đầu trong ngày cuối: lần ra sáng hôm sau vẫn thuộc chuyến; ca đêm của ngày trước chuyến thì không", async () => {
      await trip(w.emp, "2026-09-11", "2026-09-11", "approved", "2026-09-01T00:00:00Z");
      await shift(w.emp, "2026-09-10", "22:00", "06:00");
      await shift(w.emp, "2026-09-11", "22:00", "06:00");
      assert.equal(await clock(w.emp, "out", "2026-09-11T06:00"), BOTH);
      assert.equal(await clock(w.emp, "in", "2026-09-11T22:00"), null);
      assert.equal(await clock(w.emp, "out", "2026-09-12T06:00"), null);
    });

    test("đơn chờ, bị từ chối, đã huỷ, hoặc duyệt sau lúc máy chủ nhận → không có tác dụng, không hồi tố", async () => {
      for (const [date, status, decided] of [
        ["2026-09-15", "pending", null],
        ["2026-09-16", "rejected", "2026-09-01T00:00:00Z"],
        ["2026-09-17", "cancelled", null],
        ["2026-09-18", "approved", "2026-09-18T01:00:01Z"],
      ] as const) {
        await trip(w.emp, date, date, status, decided);
        await shift(w.emp, date, "08:00", "17:00");
        assert.equal(await clock(w.emp, "in", `${date}T08:00`), BOTH, status);
      }
      const { rows } = await w.db.admin.query(
        `SELECT status, review_reason FROM attendance_event WHERE employee_id = $1 AND device_time = '2026-09-18T01:00:00Z'`,
        [w.emp.employeeId],
      );
      assert.deepEqual(rows, [{ status: "needs_review", review_reason: BOTH }]);
    });

    test("lý do khác vẫn giữ: lệch giờ, kỳ đã khoá; đơn của người khác không dùng được", async () => {
      await trip(w.colleague, "2026-09-02", "2026-09-02", "approved", "2026-09-01T00:00:00Z");
      const at = new Date("2026-09-02T08:00:00+07:00");
      const r = await recordEvent(
        w.db.app,
        { userId: w.colleague.userId, companyId: w.org.companyId, employeeId: w.colleague.employeeId },
        { idempotencyKey: randomUUID(), kind: "in", deviceTime: at, source: "gps" },
        new Date(at.getTime() + 3_600_000),
      );
      assert.equal(r.reviewReason, "CLOCK_SKEW");
      await trip(w.colleague, "2026-07-10", "2026-07-10", "approved", "2026-07-01T00:00:00Z");
      assert.equal(await clock(w.colleague, "in", "2026-07-10T08:00"), "LATE_FOR_LOCKED_PERIOD");
      assert.equal(await clock(w.lead, "in", "2026-09-02T08:00"), "NO_LOCATION_PROOF");
    });
  });
});
