// Giới hạn tần suất của route ghi, trần đơn chờ mỗi người (SPEC-attendance S-AT-80) và phạm vi tính lại khi giải trình (S-AT-81).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { postLeaveLedger } from "../../lib/attendance/leave-routes.ts";
import { createPeriod, explainException } from "../../lib/attendance/period.ts";
import { getPeriodExport, postLock } from "../../lib/attendance/period-routes.ts";
import {
  postAdjustment,
  postDecision,
  postLeave,
  postOt,
  postTrip,
} from "../../lib/attendance/request-routes.ts";
import { postShifts } from "../../lib/attendance/shift-routes.ts";
import { withTx, type Queryable } from "../../lib/db/index.ts";
import { setRateClockForTest } from "../../lib/http/idempotency.ts";
import { postTimesheet } from "../../lib/work/time-routes.ts";
import { postChecklistItem, postFeedback } from "../../lib/work/routes.ts";
import {
  attendanceWorld,
  expectError,
  type Handler,
  type Session,
  type World,
} from "../helpers/attendance.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();

describe("giới hạn ghi", () => {
  let w: World;
  let leaveType: string;
  before(async () => {
    w = await attendanceWorld();
    leaveType = (
      await w.db.admin.query(
        "INSERT INTO leave_type (company_id, code, name, requires_balance) VALUES ($1, 'KL', 'Không lương', false) RETURNING id",
        [w.org.companyId],
      )
    ).rows[0].id;
  });
  after(async () => {
    setRateClockForTest(null);
    await w.db.close();
  });
  beforeEach(async () => {
    await w.db.admin.query("DELETE FROM api_rate_window");
    setRateClockForTest(() => new Date("2026-10-18T10:00:30Z")); // giữa cửa sổ phút, không vắt ranh giới
  });

  /** Gửi thân rỗng tới khi bị chặn: đếm TRƯỚC khi đọc thân nên 400/404 cũng tính. Trả số lần lọt. */
  const passes = async (h: Handler, method: "get" | "post", url: string, s: Session, stop: number) => {
    for (let i = 0; i < stop; i++) {
      const r = method === "get" ? await w.get(h, url, s) : await w.post(h, url, s, {});
      if (r.status === 429) {
        expectError(r, 429, "RATE_LIMITED");
        return i;
      }
    }
    return stop;
  };
  const id = randomUUID();

  test("S-AT-80 đơn từ, giờ dự án, phản hồi việc, checklist: 60 lần/phút mỗi người, chung một bộ đếm; người khác không bị ảnh hưởng", async () => {
    assert.equal(await passes(postLeave, "post", "/leave-requests", w.emp, 70), 60);
    for (const [h, url] of [
      [postOt, "/ot-requests"],
      [postAdjustment, "/adjustments"],
      [postTrip, "/trip-requests"],
      [postTimesheet, "/timesheets"],
      [postFeedback, `/tasks/${id}/feedback`],
      [postChecklistItem, `/tasks/${id}/checklist`],
    ] as [Handler, string][])
      expectError(await w.post(h, url, w.emp, {}), 429, "RATE_LIMITED");
    assert.equal((await w.post(postLeave, "/leave-requests", w.colleague, {})).status, 400);
  });

  test("S-AT-80 giao ca hàng loạt, khoá kỳ, xuất CSV, ghi sổ phép: chặt hơn; duyệt đơn liên tiếp vẫn đủ rộng", async () => {
    assert.equal(await passes(postShifts, "post", "/attendance/shifts", w.hr, 40), 30);
    assert.equal(await passes(postLeaveLedger, "post", "/leave-ledger", w.hr, 40), 30);
    assert.equal(await passes(postLock, "post", `/periods/${id}/lock`, w.hr, 20), 10);
    assert.equal(await passes(getPeriodExport, "get", `/periods/${id}/export`, w.hr, 20), 10);
    assert.equal(await passes(postDecision, "post", `/approvals/leave/${id}/approve`, w.lead, 130), 120);
  });

  test("S-AT-80 quá trần đơn chờ của một người → 409, kể cả gửi đồng thời; đơn được xử lý thì gửi tiếp được", async () => {
    const fill = (n: number) =>
      w.db.admin.query(
        `INSERT INTO leave_request (company_id, employee_id, leave_type_id, start_at, end_at, minutes, created_by_user_id)
         SELECT $1, $2, $3, '2027-01-04T01:00:00Z'::timestamptz + g * interval '1 day', '2027-01-04T05:00:00Z'::timestamptz + g * interval '1 day', 240, $4
           FROM generate_series(1, $5::int) g`,
        [w.org.companyId, w.colleague.employeeId, leaveType, w.colleague.userId, n],
      );
    await fill(48);
    const ot = (n: number) =>
      w.post(postOt, "/ot-requests", w.colleague, {
        business_date: `2026-11-1${n}`,
        minutes: 30,
        reason: "gấp",
        consent: true,
      });
    const many = await Promise.all([1, 2, 3, 4, 5].map(ot));
    assert.deepEqual(many.map((r) => r.status).sort(), [201, 201, 409, 409, 409]);
    expectError(
      many.find((r) => r.status === 409)!,
      409,
      "TOO_MANY_PENDING",
    );
    const leave = {
      leave_type_id: leaveType,
      start_at: "2027-06-01T08:00:00+07:00",
      end_at: "2027-06-01T12:00:00+07:00",
      minutes: 240,
    };
    const adjust = {
      action: "add_event",
      new_kind: "in",
      new_at: "2026-10-05T08:00:00+07:00",
      reason: "quên",
    };
    const trip = {
      kind: "remote",
      start_date: "2027-07-01",
      end_date: "2027-07-01",
      reason: "ở nhà",
      responsible_employee_id: w.lead.employeeId,
    };
    for (const [h, url, body] of [
      [postLeave, "/leave-requests", leave],
      [postAdjustment, "/adjustments", adjust],
      [postTrip, "/trip-requests", trip],
    ] as [Handler, string, object][])
      expectError(await w.post(h, url, w.colleague, body), 409, "TOO_MANY_PENDING");
    // Tạo hộ cũng tính vào trần của nhân viên đó.
    expectError(
      await w.post(postLeave, "/leave-requests", w.lead, { ...leave, employee_id: w.colleague.employeeId }),
      409,
      "TOO_MANY_PENDING",
    );
    await w.db.admin.query(
      "UPDATE leave_request SET status = 'cancelled' WHERE id = (SELECT id FROM leave_request WHERE employee_id = $1 LIMIT 1)",
      [w.colleague.employeeId],
    );
    assert.equal((await w.post(postLeave, "/leave-requests", w.colleague, leave)).status, 201);
  });

  test("S-AT-81 giải trình một ngoại lệ chỉ tính công của đúng nhân viên đó", async () => {
    const hr = await w.actor(w.hr);
    const tpl = (
      await w.db.admin.query(
        `INSERT INTO shift_template (company_id, code, name, start_time, end_time) VALUES ($1, 'GT', 'Ca', '08:00', '17:00') RETURNING id`,
        [w.org.companyId],
      )
    ).rows[0].id;
    const eventOf = async (s: Session, status: string, hour: string) =>
      (
        await w.db.admin.query(
          `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, device, status, review_reason)
           VALUES ($1, $2, $3, 'x', 'in', $4, 'gps', 'd', $5, CASE WHEN $5 = 'needs_review' THEN 'clock_skew' END) RETURNING id`,
          [w.org.companyId, s.employeeId, randomUUID(), `2026-09-07T${hour}:00:00+07:00`, status],
        )
      ).rows[0].id as string;
    for (const s of [w.emp, w.lead]) {
      await w.db.admin.query(
        "INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id) VALUES ($1, $2, '2026-09-07', $3)",
        [w.org.companyId, s.employeeId, tpl],
      );
      await eventOf(s, "accepted", "08");
    }
    const review = await eventOf(w.emp, "needs_review", "09");
    const request = async (sql: string, extra: unknown[]) =>
      (await w.db.admin.query(sql, [w.org.companyId, w.emp.employeeId, w.emp.userId, ...extra])).rows[0]
        .id as string;
    const leave = await request(
      `INSERT INTO leave_request (company_id, employee_id, created_by_user_id, leave_type_id, start_at, end_at, minutes)
       VALUES ($1, $2, $3, $4, '2026-09-08T01:00:00Z', '2026-09-08T05:00:00Z', 240) RETURNING id`,
      [leaveType],
    );
    const ot = await request(
      `INSERT INTO ot_request (company_id, employee_id, created_by_user_id, business_date, minutes, reason)
       VALUES ($1, $2, $3, '2026-09-09', 60, 'x') RETURNING id`,
      [],
    );
    const adjustment = await request(
      `INSERT INTO attendance_adjustment (company_id, employee_id, created_by_user_id, action, new_kind, new_at, reason, after)
       VALUES ($1, $2, $3, 'add_event', 'out', '2026-09-07T10:00:00Z', 'quên', '{}') RETURNING id`,
      [],
    );
    const period = await withTx((tx) =>
      createPeriod(tx, hr, { code: "2026-09", startDate: "2026-09-01", endDate: "2026-09-30" }),
    );
    const seen: unknown[][] = [];
    const explain = (ref: string) =>
      withTx((tx) => {
        const spy = {
          query: (sql: string, params?: unknown[]) => {
            // Câu nạp ca của computeLines (không phải câu tìm ca của một lần chấm, vốn chỉ một người).
            if (
              sql.includes("FROM shift_assignment a JOIN shift_template") &&
              !sql.includes("a.employee_id = $2")
            )
              seen.push(params!);
            return tx.query(sql, params);
          },
        } as unknown as Queryable;
        return explainException(spy, hr, period, ref, "đã đối chiếu");
      });
    const refs = [
      `line:${w.emp.employeeId}:2026-09-07`,
      `event:${review}`,
      `leave:${leave}`,
      `ot:${ot}`,
      `adjustment:${adjustment}`,
    ];
    for (const ref of refs) await explain(ref);
    assert.equal(seen.length > 0 && seen.every((p) => p.length === 4), true, "không lần nào tính cả công ty");
    assert.ok(seen.every((p) => JSON.stringify(p[3]) === JSON.stringify([w.emp.employeeId])));
    const notes = await w.db.admin.query("SELECT ref FROM period_exception_note WHERE period_id = $1", [
      period,
    ]);
    assert.deepEqual(notes.rows.map((r) => r.ref).sort(), refs.sort());
    for (const ref of [
      "x",
      "line:khong-phai-id:2026-09-07",
      `leave:${randomUUID()}`,
      `line:${w.hrOther.employeeId}:2026-09-07`,
    ])
      await assert.rejects(explain(ref), { code: "NOT_FOUND" }, ref);
  });
});
