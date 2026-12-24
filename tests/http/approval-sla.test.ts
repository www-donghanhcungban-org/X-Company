// Hạn xử lý đơn, lịch sử quyết định và chi phí truy vấn của hộp Phê duyệt (SPEC-attendance S-AT-74, S-AT-76..78). Postgres thật.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import {
  APPROVAL_SLA_HOURS,
  decidedApprovals,
  pendingApprovals,
  pendingApprovalsPage,
} from "../../lib/attendance/approvals.ts";
import { postCancelApprovedLeave } from "../../lib/attendance/leave-routes.ts";
import { getApprovals, postDecision } from "../../lib/attendance/request-routes.ts";
import { dashboard } from "../../lib/dashboard/index.ts";
import type { Queryable } from "../../lib/db/index.ts";
import { localDate } from "../../lib/nen/time.ts";
import { MS_PER_DAY } from "../../lib/nen/units.ts";
import { todayView } from "../../lib/today/index.ts";
import { runOnce, scanReminders } from "../../lib/worker/index.ts";
import { attendanceWorld, type Session, type World } from "../helpers/attendance.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const PAGE = { limit: 50, offset: 0 };

describe("hạn xử lý và lịch sử phê duyệt", () => {
  let w: World;
  let leaveType: string;

  const insert = async (sql: string, params: unknown[]): Promise<string> =>
    (await w.db.admin.query<{ id: string }>(sql, params)).rows[0]!.id;
  const leave = (createdAt: Date, startAt: Date, s: Session = w.emp) =>
    insert(
      `INSERT INTO leave_request (company_id, employee_id, leave_type_id, start_at, end_at, minutes, created_by_user_id, created_at)
       VALUES ($1, $2, $3, $4::timestamptz, $4::timestamptz + interval '4 hours', 240, $5, $6) RETURNING id`,
      [w.org.companyId, s.employeeId, leaveType, startAt, s.userId, createdAt],
    );
  const ot = (createdAt: Date, consentAt: Date | null = createdAt, date = "2026-11-03", s: Session = w.emp) =>
    insert(
      `INSERT INTO ot_request (company_id, employee_id, business_date, minutes, reason, employee_consent_at, created_by_user_id, created_at)
       VALUES ($1, $2, $3, 60, 'Đổ bê tông sàn 3', $4, $5, $6) RETURNING id`,
      [w.org.companyId, s.employeeId, date, consentAt, s.userId, createdAt],
    );
  const decide = (
    s: Session,
    type: string,
    id: string,
    decision: "approve" | "reject",
    note: string | null,
  ) => w.post(postDecision, `/approvals/${type}/${id}/${decision}`, s, { note });
  /** Đếm câu SQL và số dòng mang về của một lần đọc. */
  const measure = async (run: (db: Queryable) => Promise<unknown>) => {
    let queries = 0;
    let rows = 0;
    const query = async (sql: string, params?: unknown[]) => {
      queries++;
      const r = await w.db.app.query(sql, params);
      rows += r.rows.length;
      return r;
    };
    await run({ query } as unknown as Queryable);
    return { queries, rows };
  };

  before(async () => {
    w = await attendanceWorld();
    leaveType = await insert(
      "INSERT INTO leave_type (company_id, code, name, requires_balance) VALUES ($1, 'KL', 'Không lương', false) RETURNING id",
      [w.org.companyId],
    );
  });
  after(() => w.db.close());
  beforeEach(async () => {
    for (const x of ["notification", "processed_message", "outbox_event", "leave_request", "ot_request"])
      await w.db.admin.query(`DELETE FROM ${x}`);
  });

  test("S-AT-74 hạn = lúc gửi + số giờ theo loại đơn; nghỉ bắt đầu sớm hơn thì hạn là lúc bắt đầu; làm thêm tính từ lúc đồng ý", async () => {
    const sent = ago(1);
    const far = await leave(sent, new Date(Date.now() + 30 * MS_PER_DAY));
    const soonStart = new Date(Date.now() + 5 * HOUR);
    const soon = await leave(sent, soonStart);
    const retro = await leave(sent, ago(48)); // nghỉ ốm khai sau: hạn vẫn đủ giờ kể từ lúc gửi
    const consented = await ot(ago(200), sent);
    const waiting = await ot(ago(200), null);
    const items = (await w.get(getApprovals, "/approvals?limit=200", w.lead)).body.items as {
      id: string;
      dueAt: string | null;
      overdue: boolean;
    }[];
    const due = (id: string) => items.find((x) => x.id === id)!.dueAt;
    const plus = (h: number) => new Date(sent.getTime() + h * HOUR).toISOString();
    assert.equal(due(far), plus(APPROVAL_SLA_HOURS.leave));
    assert.equal(due(retro), plus(APPROVAL_SLA_HOURS.leave));
    assert.equal(due(soon), soonStart.toISOString());
    assert.equal(due(consented), plus(APPROVAL_SLA_HOURS.ot));
    assert.equal(due(waiting), null, "chưa có đồng ý thì người duyệt chưa làm gì được");
    assert.ok(items.every((x) => !x.overdue));
    // Hạn gần nhất đứng đầu, đơn chưa tính hạn đứng cuối.
    assert.equal(items[0]!.id, soon);
    assert.equal(items.at(-1)!.id, waiting);
  });

  test("S-AT-74 quá hạn: đánh dấu ở hộp duyệt và Tổng quan, không tự đổi trạng thái; người ngoài phạm vi không thấy", async () => {
    const id = await leave(ago(24 * 30), new Date(Date.now() + MS_PER_DAY));
    const lead = await w.actor(w.lead);
    const item = (await pendingApprovals(w.db.app, lead)).find((x) => x.id === id)!;
    assert.equal(item.overdue, true);
    const alerts = async (s: Session) =>
      (await dashboard(w.db.app, await w.actor(s), localDate(new Date()))).alerts.filter(
        (a) => a.code === "APPROVAL_OVERDUE",
      );
    const [alert, ...rest] = await alerts(w.lead);
    assert.equal(rest.length, 0, "một cảnh báo gộp");
    assert.match(alert!.title, /^1 đơn/);
    assert.equal(alert!.href, "/app/approvals");
    assert.deepEqual(await alerts(w.emp), []);
    assert.deepEqual(await alerts(w.hrOther), []);
    await scanReminders(w.db.app);
    await runOnce({ batchSize: 200, now: () => new Date(Date.now() + HOUR) });
    const status = await w.db.admin.query("SELECT status FROM leave_request WHERE id = $1", [id]);
    assert.equal(status.rows[0].status, "pending");
  });

  test("S-AT-74 nhắc quá hạn: đúng người duyệt được, mỗi kỳ ba ngày một lần, tối đa bốn lần, hai worker không trùng; đã xử lý thì thôi", async () => {
    const created = ago(APPROVAL_SLA_HOURS.leave + 1);
    const id = await leave(created, new Date(Date.now() + 60 * MS_PER_DAY));
    const fresh = await leave(ago(1), new Date(Date.now() + 60 * MS_PER_DAY));
    const count = async () =>
      Number(
        (
          await w.db.admin.query(
            "SELECT count(*) AS n FROM outbox_event WHERE topic = 'approval.overdue' AND payload->>'requestId' = $1",
            [id],
          )
        ).rows[0].n,
      );
    const at = (days: number) => new Date(Date.now() + days * MS_PER_DAY);
    await Promise.all([scanReminders(w.db.app), scanReminders(w.db.app)]);
    assert.equal(await count(), 1);
    await scanReminders(w.db.app, at(2));
    assert.equal(await count(), 1);
    for (const d of [3, 6, 9, 12, 15, 30]) await scanReminders(w.db.app, at(d));
    assert.equal(await count(), 4);
    await w.db.admin.query(
      "DELETE FROM outbox_event WHERE payload->>'requestId' = $1 OR topic <> 'approval.overdue'",
      [fresh],
    );
    const s = await runOnce({ batchSize: 200, now: () => new Date(Date.now() + HOUR) });
    assert.equal(s.dead + s.retried, 0);
    const got = await w.db.admin.query<{ user_id: string; ref_type: string }>(
      "SELECT DISTINCT user_id, ref_type FROM notification WHERE topic = 'approval.overdue' AND ref_id = $1",
      [id],
    );
    assert.deepEqual(
      got.rows.map((r) => r.user_id).sort(),
      [w.lead.userId, w.hr.userId].sort(),
      "không báo chủ đơn, người ngoài phạm vi, công ty khác",
    );
    assert.equal(got.rows[0]!.ref_type, "leave_request");
    // Mục quá hạn nhưng đã được xử lý trước khi worker chạy: không báo.
    await w.db.admin.query("DELETE FROM notification");
    await w.db.admin.query("DELETE FROM processed_message");
    await w.db.admin.query("DELETE FROM outbox_event");
    await scanReminders(w.db.app);
    assert.equal((await decide(w.lead, "leave", id, "reject", "trùng lịch")).status, 200);
    await runOnce({ batchSize: 200, now: () => new Date(Date.now() + HOUR) });
    const left = await w.db.admin.query("SELECT 1 FROM notification WHERE topic = 'approval.overdue'");
    assert.equal(left.rows.length, 0);
  });

  test("S-AT-74 đơn đã quá hạn từ lâu lúc nâng cấp vẫn được nhắc đủ bốn lần, tính từ lúc nâng cấp", async () => {
    const id = await ot(ago(24 * 60)); // hai tháng trước khi có hạn xử lý
    const keys = async () =>
      (
        await w.db.admin.query<{ job_key: string }>(
          "SELECT job_key FROM outbox_event WHERE topic = 'approval.overdue' AND payload->>'requestId' = $1 ORDER BY job_key",
          [id],
        )
      ).rows.map((r) => r.job_key.split(":").at(-1));
    await scanReminders(w.db.app);
    assert.deepEqual(await keys(), ["0"]);
    for (const d of [1, 3, 6, 9, 12, 40])
      await scanReminders(w.db.app, new Date(Date.now() + d * MS_PER_DAY));
    assert.deepEqual(await keys(), ["0", "1", "2", "3"]);
  });

  test("S-AT-77 người duyệt thấy lý do làm thêm ở hộp duyệt (trang và API cùng một câu tóm tắt)", async () => {
    const id = await ot(ago(1));
    const items = (await w.get(getApprovals, "/approvals", w.lead)).body.items as {
      id: string;
      summary: string;
    }[];
    assert.match(items.find((x) => x.id === id)!.summary, /60 phút.*Đổ bê tông sàn 3/);
  });

  test("S-AT-78 lọc theo loại đơn và phân trang của hộp duyệt chạy trong SQL", async () => {
    const leaves: string[] = [];
    const start = new Date(Date.now() + 20 * MS_PER_DAY);
    for (let i = 0; i < 3; i++) leaves.push(await leave(ago(9 - i), start));
    for (let i = 0; i < 5; i++) await ot(ago(20));
    const lead = await w.actor(w.lead);
    const page = await pendingApprovalsPage(w.db.app, lead, { limit: 2, offset: 0 }, "leave");
    assert.deepEqual(
      page.items.map((x) => x.id),
      leaves.slice(0, 2),
    );
    const next = await pendingApprovalsPage(w.db.app, lead, { limit: 2, offset: page.next_offset! }, "leave");
    assert.deepEqual(
      next.items.map((x) => x.id),
      leaves.slice(2),
    );
    assert.equal(next.next_offset, null);
  });

  test("S-AT-78 150 đơn chờ của 150 người: Hôm nay, Tổng quan và hộp duyệt không thêm câu SQL, không mang về dòng ngoài quyền", async () => {
    const today = localDate(new Date());
    const views = async (s: Session) => {
      const a = await w.actor(s);
      return [
        await measure((db) => todayView(db, a)),
        await measure((db) => dashboard(db, a, today)),
        await measure((db) => pendingApprovalsPage(db, a, { limit: 20, offset: 0 })),
      ];
    };
    const people = [w.colleague, w.lead, w.hr];
    await ot(ago(1));
    await leave(ago(1), new Date(Date.now() + 9 * MS_PER_DAY));
    const before: Awaited<ReturnType<typeof views>>[] = [];
    for (const s of people) before.push(await views(s));
    // 150 người phòng Kỹ thuật, mỗi người một đơn làm thêm và một ca thiếu giờ ra hôm qua.
    const tpl = await insert(
      `INSERT INTO shift_template (company_id, code, name, start_time, end_time) VALUES ($1, $2, 'Ca', '08:00', '17:00') RETURNING id`,
      [w.org.companyId, randomUUID().slice(0, 8)],
    );
    await w.db.admin.query(
      `WITH p AS (INSERT INTO employee (company_id, code, full_name) SELECT $1, 'T' || g, 'Thợ ' || g FROM generate_series(1, 150) g RETURNING id),
            h AS (INSERT INTO employment_history (company_id, employee_id, department_id, valid_from) SELECT $1, id, $2, '2026-01-01' FROM p),
            s AS (INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id) SELECT $1, id, $4::date - 1, $5 FROM p)
       INSERT INTO ot_request (company_id, employee_id, business_date, minutes, reason, employee_consent_at, created_by_user_id)
       SELECT $1, id, $4::date, 60, 'gấp', now(), $3 FROM p`,
      [w.org.companyId, w.org.deptId, w.outsider.userId, today, tpl],
    );
    await w.db.admin.query(
      `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, device, status)
       SELECT $1, employee_id, gen_random_uuid()::text, 'x', 'in', ($2::date - 1 + time '08:00') AT TIME ZONE 'Asia/Ho_Chi_Minh', 'gps', 'd', 'accepted'
         FROM shift_assignment WHERE shift_template_id = $3`,
      [w.org.companyId, today, tpl],
    );
    const after: typeof before = [];
    for (const s of people) after.push(await views(s));
    // Lệch tối đa một câu: có người thiếu giờ thì thêm MỘT câu lấy tên cả nhóm; trang đầu không có đơn nghỉ thì bớt câu xét đơn nghỉ.
    after.forEach((views, i) =>
      views.forEach((v, j) =>
        assert.ok(
          Math.abs(v.queries - before[i]![j]!.queries) <= 1,
          `số câu SQL không tăng theo số đơn: ${before[i]![j]!.queries} → ${v.queries}`,
        ),
      ),
    );
    assert.deepEqual(after[0], before[0], "nhân viên thường không mang về dòng nào của người khác");
    assert.equal((await todayView(w.db.app, await w.actor(w.lead))).toApprove, 152);
    assert.equal((await todayView(w.db.app, await w.actor(w.colleague))).toApprove, 0);
    const missing = (await dashboard(w.db.app, await w.actor(w.lead), today)).alerts.filter(
      (x) => x.code === "MISSING_CHECKOUT",
    );
    assert.equal(missing.length, 150);
    assert.match(missing[0]!.title, /^Thợ \d+ \(T\d+\) thiếu giờ ra/);
  });

  // Đứng cuối: đơn nghỉ đã duyệt có dòng sổ phép (chỉ thêm) trỏ tới nên không dọn được cho test sau.
  test("S-AT-76 lịch sử quyết định: kết quả, người duyệt, lúc duyệt, ghi chú; đúng phạm vi; lọc theo loại và khoảng ngày; phân trang", async () => {
    const start = new Date(Date.now() + 20 * MS_PER_DAY);
    const rejected = await ot(ago(5));
    const approved = await leave(ago(4), start);
    const outside = await leave(ago(3), start, w.outsider);
    await leave(ago(1), start); // còn chờ: không phải lịch sử
    assert.equal((await decide(w.lead, "ot", rejected, "reject", "chưa cần thiết")).status, 200);
    assert.equal((await decide(w.hr, "leave", approved, "approve", null)).status, 200);
    assert.equal((await decide(w.hr, "leave", outside, "approve", "ổn")).status, 200);
    const list = async (s: Session, filter: object = {}, page = PAGE) =>
      decidedApprovals(w.db.app, await w.actor(s), filter, page);
    const seen = (await list(w.lead)).items;
    assert.deepEqual(
      seen.map((x) => [x.type, x.id, x.status, x.note]),
      [
        ["leave", approved, "approved", null],
        ["ot", rejected, "rejected", "chưa cần thiết"],
      ],
      "mới quyết trước; trưởng nhóm không thấy đơn phòng khác",
    );
    const name = async (s: Session) =>
      (await w.db.admin.query("SELECT display_name FROM app_user WHERE id = $1", [s.userId])).rows[0]
        .display_name;
    assert.deepEqual(
      seen.map((x) => x.decidedBy),
      [await name(w.hr), await name(w.lead)],
    );
    assert.ok(seen.every((x) => Math.abs(Date.now() - x.decidedAt!.getTime()) < HOUR));
    assert.equal((await list(w.hr)).items.length, 3);
    for (const s of [w.emp, w.colleague, w.hrOther]) assert.deepEqual((await list(s)).items, []);
    assert.deepEqual(
      (await list(w.lead, { type: "ot" })).items.map((x) => x.id),
      [rejected],
    );
    const today = localDate(new Date());
    const yesterday = localDate(ago(24));
    assert.equal((await list(w.lead, { from: today, to: today })).items.length, 2);
    assert.equal((await list(w.lead, { to: yesterday })).items.length, 0);
    const first = await list(w.hr, {}, { limit: 2, offset: 0 });
    const second = await list(w.hr, {}, { limit: 2, offset: first.next_offset! });
    assert.deepEqual([first.items.length, second.items.length, second.next_offset], [2, 1, null]);
    assert.equal(new Set([...first.items, ...second.items].map((x) => x.id)).size, 3);
    // Đơn đã duyệt rồi bị huỷ vẫn ở lịch sử, đúng trạng thái.
    const undo = await w.post(postCancelApprovedLeave, `/leave-requests/${approved}/cancel`, w.lead, {
      reason: "đổi kế hoạch",
    });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    // Người và lúc của dòng đó là của lần huỷ; người duyệt và lúc duyệt ghi riêng; khoảng ngày lọc theo lúc huỷ.
    const longAgo = ago(24 * 10);
    await w.db.admin.query("UPDATE leave_request SET decided_at = $2 WHERE id = $1", [approved, longAgo]);
    const [x] = (await list(w.lead, { type: "leave", from: today, to: today })).items;
    assert.deepEqual(
      [x!.id, x!.status, x!.note, x!.decidedBy, x!.approvedBy, x!.approvedAt],
      [approved, "cancelled", "đổi kế hoạch", await name(w.lead), await name(w.hr), longAgo],
    );
    assert.ok(Date.now() - x!.decidedAt!.getTime() < HOUR);
    const then = localDate(longAgo);
    assert.deepEqual((await list(w.lead, { type: "leave", from: then, to: then })).items, []);
    // Bản ứng dụng trước huỷ đơn mà không ghi người và lúc huỷ: để trống, không lấy lúc duyệt thế vào; đơn vẫn nằm trong lịch sử.
    await w.db.admin.query(
      "UPDATE leave_request SET cancelled_at = NULL, cancelled_by_user_id = NULL WHERE id = $1",
      [approved],
    );
    const [old] = (await list(w.lead, { type: "leave", from: then, to: then })).items;
    assert.deepEqual(
      [old!.id, old!.status, old!.decidedBy, old!.decidedAt, old!.approvedBy, old!.approvedAt],
      [approved, "cancelled", null, null, await name(w.hr), longAgo],
    );
    const plain = (await list(w.hr, { type: "leave" })).items.find((i) => i.id === outside)!;
    assert.deepEqual(
      [plain.approvedBy, plain.approvedAt],
      [null, null],
      "đơn không bị huỷ: không lặp người duyệt",
    );
  });
});
