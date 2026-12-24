// Hộp Phê duyệt nói trước đơn nào người xem chưa duyệt được và vì sao (SPEC-attendance S-AT-62): đối chiếu với đúng câu trả lời
// của máy chủ khi bấm Duyệt. Route thật, Postgres thật.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { getApprovals, postDecision } from "../../lib/attendance/request-routes.ts";
import { pendingApprovals } from "../../lib/attendance/approvals.ts";
import type { Queryable } from "../../lib/db/index.ts";
import { todayView } from "../../lib/today/index.ts";
import { attendanceWorld, expectError, type Session, type World } from "../helpers/attendance.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();

describe("hộp Phê duyệt: đơn chưa duyệt được", () => {
  let w: World;
  let leaveType: string;

  const insert = async (sql: string, params: unknown[]): Promise<string> =>
    (await w.db.admin.query<{ id: string }>(sql, params)).rows[0]!.id;
  const ot = (date: string, extra: { consent?: boolean; basis?: string; minutes?: number } = {}) =>
    insert(
      `INSERT INTO ot_request (company_id, employee_id, business_date, minutes, reason, employee_consent_at, exception_basis, created_by_user_id)
       VALUES ($1, $2, $3, $7, 'gấp', $4, $5, $6) RETURNING id`,
      [
        w.org.companyId,
        w.emp.employeeId,
        date,
        extra.consent === false ? null : new Date(),
        extra.basis ?? null,
        w.emp.userId,
        extra.minutes ?? 300,
      ],
    );
  const leave = (start: string, type: string = leaveType) =>
    insert(
      `INSERT INTO leave_request (company_id, employee_id, leave_type_id, start_at, end_at, minutes, created_by_user_id)
       VALUES ($1, $2, $3, $4::timestamptz, $4::timestamptz + interval '4 hours', 240, $5) RETURNING id`,
      [w.org.companyId, w.emp.employeeId, type, start, w.emp.userId],
    );
  const addEvent = (kind: string, at: string) =>
    insert(
      `INSERT INTO attendance_adjustment (company_id, employee_id, action, new_kind, new_at, reason, after, created_by_user_id)
       VALUES ($1, $2, 'add_event', $3, $4, 'quên chấm', '{}', $5) RETURNING id`,
      [w.org.companyId, w.emp.employeeId, kind, at, w.emp.userId],
    );
  const clock = (kind: string, at: string) =>
    insert(
      `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, device, status)
       VALUES ($1, $2, $3, 'x', $4, $5, 'gps', 'd1', 'accepted') RETURNING id`,
      [w.org.companyId, w.emp.employeeId, randomUUID(), kind, at],
    );
  const shift = async (date: string, start: string, end: string) => {
    const tpl = await insert(
      `INSERT INTO shift_template (company_id, code, name, start_time, end_time, late_grace_minutes)
       VALUES ($1, $2, 'Ca', $3, $4, 240) RETURNING id`,
      [w.org.companyId, randomUUID().slice(0, 8), start, end],
    );
    await insert(
      `INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id) VALUES ($1, $2, $3, $4) RETURNING id`,
      [w.org.companyId, w.emp.employeeId, date, tpl],
    );
  };
  const reason = async (s: Session, id: string): Promise<string | null> => {
    const items = (await w.get(getApprovals, "/approvals", s)).body.items as {
      id: string;
      blockedReason: string | null;
    }[];
    const item = items.find((x) => x.id === id);
    assert.ok(item, "đơn có trong hộp duyệt");
    return item.blockedReason;
  };
  const decide = (s: Session, type: string, id: string, decision: "approve" | "reject") =>
    w.post(postDecision, `/approvals/${type}/${id}/${decision}`, s, {
      note: decision === "reject" ? "không hợp lệ" : null,
    });

  before(async () => {
    w = await attendanceWorld();
    leaveType = await insert(
      "INSERT INTO leave_type (company_id, code, name, requires_balance) VALUES ($1, 'KL', 'Không lương', false) RETURNING id",
      [w.org.companyId],
    );
    await w.lockedPeriod("2026-07-01", "2026-07-31");
  });
  after(() => w.db.close());

  test("S-AT-62 làm thêm chưa được đồng ý: trưởng nhóm và HR đều chưa duyệt được, từ chối thì được", async () => {
    const id = await ot("2026-10-01", { consent: false });
    for (const s of [w.lead, w.hr]) {
      assert.equal(await reason(s, id), "awaiting_consent");
      expectError(await decide(s, "ot", id, "approve"), 422, "OT_CONSENT_REQUIRED");
    }
    assert.equal((await decide(w.lead, "ot", id, "reject")).status, 200);
  });

  test("S-AT-62 làm thêm có căn cứ vượt hạn mức: trưởng nhóm bị chặn, vẫn từ chối được; HR duyệt được", async () => {
    const id = await ot("2026-10-02", { basis: "Quyết định 12" });
    assert.equal(await reason(w.lead, id), "needs_ot_exception");
    expectError(await decide(w.lead, "ot", id, "approve"), 403, "FORBIDDEN");
    assert.equal(await reason(w.hr, id), null);
    assert.equal((await decide(w.hr, "ot", id, "approve")).status, 200);
    const other = await ot("2026-10-03", { basis: "Quyết định 13" });
    assert.equal((await decide(w.lead, "ot", other, "reject")).status, 200);
  });

  test("S-AT-62 làm thêm có căn cứ nhưng không vượt hạn mức: trưởng nhóm duyệt được", async () => {
    const id = await ot("2026-10-05", { basis: "để phòng hờ", minutes: 60 });
    assert.equal(await reason(w.lead, id), null);
    assert.equal((await decide(w.lead, "ot", id, "approve")).status, 200);
  });

  test("S-AT-62 đơn cùng ngày vừa duyệt làm đơn sau vượt hạn mức mà không có căn cứ: cả trưởng nhóm và HR chỉ từ chối được", async () => {
    const first = await ot("2026-10-06", { minutes: 200 });
    const second = await ot("2026-10-06", { minutes: 200 });
    assert.equal(await reason(w.lead, second), null);
    assert.equal((await decide(w.lead, "ot", first, "approve")).status, 200);
    for (const s of [w.lead, w.hr]) {
      assert.equal(await reason(s, second), "ot_limit_no_basis");
      expectError(await decide(s, "ot", second, "approve"), 422, "OT_LIMIT_DAY");
    }
    assert.equal((await decide(w.lead, "ot", second, "reject")).status, 200);
  });

  test("S-AT-62 đơn nghỉ thiếu số dư hoặc trùng đơn đã duyệt: nêu lý do, từ chối được; đủ số dư thì duyệt được", async () => {
    const annual = await insert(
      "INSERT INTO leave_type (company_id, code, name, requires_balance) VALUES ($1, 'PN', 'Phép năm', true) RETURNING id",
      [w.org.companyId],
    );
    const id = await leave("2026-10-12T01:00:00Z", annual);
    for (const s of [w.lead, w.hr]) {
      assert.equal(await reason(s, id), "leave_balance");
      expectError(await decide(s, "leave", id, "approve"), 422, "INSUFFICIENT_BALANCE");
    }
    await w.db.admin.query(
      `INSERT INTO leave_ledger (company_id, employee_id, leave_type_id, entry_type, minutes, reason, created_by_user_id)
       VALUES ($1, $2, $3, 'accrual', 240, 'cộng phép', $4)`,
      [w.org.companyId, w.emp.employeeId, annual, w.hr.userId],
    );
    assert.equal(await reason(w.lead, id), null);
    assert.equal((await decide(w.lead, "leave", id, "approve")).status, 200);
    const same = await leave("2026-10-12T03:00:00Z");
    assert.equal(await reason(w.lead, same), "leave_overlap");
    expectError(await decide(w.lead, "leave", same, "approve"), 409, "LEAVE_OVERLAP");
    assert.equal((await decide(w.lead, "leave", same, "reject")).status, 200);
  });

  test("số truy vấn của hộp duyệt không tăng theo số đơn xa kỳ đã khoá; trang Hôm nay không xét lý do cho đơn sát kỳ khoá", async () => {
    const lead = await w.actor(w.lead);
    const count = async (run: (db: Queryable) => Promise<unknown>): Promise<number> => {
      let n = 0;
      const query = (sql: string, params?: unknown[]) => (n++, w.db.app.query(sql, params));
      await run({ query } as unknown as Queryable);
      return n;
    };
    const inbox = () => count((db) => pendingApprovals(db, lead));
    const today = () => count((db) => todayView(db, lead));
    // Các lần gọi dùng chung ngày làm thêm: phạm vi xét theo từng cặp nhân viên và ngày.
    const fill = async (date: string) => {
      for (let i = 10; i < 20; i++) await addEvent("in", `${date}T01:${i}:00Z`);
      for (const d of ["01", "02", "03"]) await ot(`2026-11-${d}`, { minutes: 30 });
      for (const d of ["04", "05", "06"]) await leave(`2026-11-${d}T01:00:00Z`);
    };
    await fill("2026-09-20");
    const before = [await inbox(), await today()];
    await fill("2026-09-21");
    assert.deepEqual([await inbox(), await today()], before);
    for (let i = 10; i < 20; i++) await addEvent("in", `2026-08-01T01:${i}:00Z`);
    assert.equal(await today(), before[1]);
  });

  test("S-AT-62 đơn nghỉ, sửa công của ngày thuộc kỳ đã khoá: trưởng nhóm bị chặn, vẫn từ chối được; HR duyệt được", async () => {
    // 31/7 20:00 UTC là 1/8 theo giờ VN: ngoài kỳ đã khoá.
    const outside = await leave("2026-07-31T20:00:00Z");
    assert.equal(await reason(w.lead, outside), null);
    const id = await leave("2026-07-20T01:00:00Z");
    const adj = await addEvent("in", "2026-07-21T01:00:00Z");
    for (const [type, x] of [
      ["leave", id],
      ["adjustment", adj],
    ] as const) {
      assert.equal(await reason(w.lead, x), "locked_period");
      expectError(await decide(w.lead, type, x, "approve"), 403, "FORBIDDEN");
      assert.equal(await reason(w.hr, x), null);
    }
    assert.equal((await decide(w.hr, "leave", id, "approve")).status, 200);
    assert.equal((await decide(w.lead, "adjustment", adj, "reject")).status, 200);
  });

  test("S-AT-62 sửa công của kỳ đang mở nhưng đổi số của ca đêm thuộc kỳ đã khoá → chỉ HR; không đổi số thì trưởng nhóm duyệt được", async () => {
    await shift("2026-07-31", "22:00", "06:00");
    await shift("2026-08-01", "06:00", "14:00");
    await clock("in", "2026-07-31T15:00:00Z");
    const spanning = await addEvent("out", "2026-08-01T07:00:00Z");
    assert.equal(await reason(w.lead, spanning), "locked_period");
    expectError(await decide(w.lead, "adjustment", spanning, "approve"), 403, "FORBIDDEN");
    assert.equal(await reason(w.hr, spanning), null);
    // Ca đêm đủ cặp rồi: vào, ra ca sáng không chạm kỳ đã khoá.
    await clock("out", "2026-07-31T23:00:00Z");
    await clock("in", "2026-07-31T23:30:00Z");
    assert.equal(await reason(w.lead, spanning), null);
    assert.equal((await decide(w.lead, "adjustment", spanning, "approve")).status, 200);
  });
});
