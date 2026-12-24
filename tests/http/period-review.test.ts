// Đối chiếu kỳ công qua HTTP (F-006, S-AT-68…S-AT-73): hạn do HR công bố, nhân viên và quản lý xác nhận, cổng chuyển bước và khoá,
// kế toán nhận bản xuất, lịch nghỉ lễ.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { POST as postShiftRemove } from "../../app/api/app/attendance/shifts/[id]/remove/route.ts";
import { POST as postHolidayRemove } from "../../app/api/app/holidays/remove/route.ts";
import { POST as postHoliday } from "../../app/api/app/holidays/route.ts";
import { POST as postAdvance } from "../../app/api/app/periods/[id]/advance/route.ts";
import { POST as postConfirm } from "../../app/api/app/periods/[id]/confirm/route.ts";
import { GET as getExceptionsRoute } from "../../app/api/app/periods/[id]/exceptions/route.ts";
import { POST as postLock } from "../../app/api/app/periods/[id]/lock/route.ts";
import { POST as postReceipt } from "../../app/api/app/periods/[id]/receipt/route.ts";
import { GET as getPeriods, POST as postPeriod } from "../../app/api/app/periods/route.ts";
import { addDays } from "../../lib/attendance/compute.ts";
import {
  computeLines,
  decideAdjustment,
  explainException,
  requestAdjustment,
} from "../../lib/attendance/period.ts";
import {
  confirmPeriod,
  myPeriods,
  mySheet,
  periodPeople,
  personSheet,
} from "../../lib/attendance/period-confirm.ts";
import { getPeriod, listExceptions, listExports, listShortBreaks } from "../../lib/attendance/period-view.ts";
import { loadActor } from "../../lib/authz/load.ts";
import { withTx } from "../../lib/db/index.ts";
import { AppError } from "../../lib/nen/app-error.ts";
import { localDate } from "../../lib/nen/time.ts";
import { attendanceWorld, expectError, type Reply, type Session, type World } from "../helpers/attendance.ts";
import { seedUser, setTestEnv } from "../helpers/fixtures.ts";
import { queuedOn } from "../helpers/locks.ts";

setTestEnv();

describe("đối chiếu kỳ công (F-006)", () => {
  let w: World;
  let hc: string; // mẫu ca 08:00–17:00, nghỉ 60 phút
  const today = localDate(new Date());
  const advance = (id: string, to: string, extra: object = {}, by: Session = w.hr) =>
    w.post(postAdvance, `/periods/${id}/advance`, by, { to, ...extra });
  const openPeriod = async (start: string, end: string): Promise<string> => {
    const r = await w.post(postPeriod, "/periods", w.hr, { code: start, start_date: start, end_date: end });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id;
  };
  const row = async (id: string) =>
    (await w.db.admin.query("SELECT status, review_deadline FROM attendance_period WHERE id = $1", [id]))
      .rows[0];

  const assign = async (s: Session, date: string, template = hc): Promise<string> =>
    (
      await w.db.admin.query(
        `INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [w.org.companyId, s.employeeId, date, template],
      )
    ).rows[0].id;
  /** Lần chấm đã nhận, giờ Việt Nam; `kinds` theo thứ tự các giờ. */
  const punch = async (s: Session, date: string, marks: [kind: string, time: string][]) => {
    for (const [kind, time] of marks)
      await w.db.admin.query(
        `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, status)
         VALUES ($1, $2, $3, 'x', $4, $5, 'gps', 'accepted')`,
        [w.org.companyId, s.employeeId, randomUUID(), kind, `${date}T${time}:00+07:00`],
      );
  };
  /** Lần vào cần xác minh lúc 08:00: là ngoại lệ, không làm đổi dòng công. */
  const reviewEvent = async (s: Session, date: string): Promise<string> =>
    (
      await w.db.admin.query(
        `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, status, review_reason)
         VALUES ($1, $2, $3, 'x', 'in', $4, 'gps', 'needs_review', 'CLOCK_SKEW') RETURNING id`,
        [w.org.companyId, s.employeeId, randomUUID(), `${date}T08:00:00+07:00`],
      )
    ).rows[0].id;
  const clock = (s: Session, date: string, from: string, to: string) =>
    punch(s, date, [
      ["in", from],
      ["out", to],
    ]);
  const lock = (id: string) => w.post(postLock, `/periods/${id}/lock`, w.hr);
  /** Đưa kỳ không có ngoại lệ tới khoá. */
  const lockAll = async (id: string) => {
    for (const to of ["employee_review", "manager_confirmed", "hr_closed"]) {
      const r = await advance(id, to, to === "employee_review" ? { review_deadline: today } : {});
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    const r = await lock(id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body as { version: number; checksum: string };
  };

  before(async () => {
    w = await attendanceWorld();
    hc = (
      await w.db.admin.query(
        `INSERT INTO shift_template (company_id, code, name, start_time, end_time, break_minutes)
         VALUES ($1, 'HC', 'Hành chính', '08:00', '17:00', 60) RETURNING id`,
        [w.org.companyId],
      )
    ).rows[0].id;
  });
  // Cùng một nhân sự khoá hơn mười kỳ trong một phút: mỗi test một hạn mức (S-AT-80).
  beforeEach(() => w.db.admin.query("DELETE FROM api_rate_window"));
  after(async () => {
    await w.db.close();
  });

  describe("S-AT-68: hạn đối chiếu", () => {
    test("mở đối chiếu phải có hạn, không trước hôm nay; đúng hôm nay thì được; bước khác không nhận hạn", async () => {
      const id = await openPeriod("2025-01-01", "2025-01-31");
      const missing = await advance(id, "employee_review");
      expectError(missing, 400, "VALIDATION");
      assert.equal(missing.body.fields[0].path, "review_deadline");
      expectError(await advance(id, "employee_review", { review_deadline: "2025-02-30" }), 400, "VALIDATION");
      const past = await advance(id, "employee_review", { review_deadline: addDays(today, -1) });
      expectError(past, 422, "VALIDATION");
      assert.deepEqual(await row(id), { status: "open", review_deadline: null });
      assert.equal((await advance(id, "employee_review", { review_deadline: today })).status, 200);
      assert.deepEqual(await row(id), { status: "employee_review", review_deadline: today });
      const other = await advance(id, "manager_confirmed", { review_deadline: addDays(today, 9) });
      expectError(other, 400, "VALIDATION");
      assert.equal((await advance(id, "manager_confirmed")).status, 200);
      assert.deepEqual(await row(id), { status: "manager_confirmed", review_deadline: today });
    });

    test("quá hạn không tự chuyển bước; kỳ mở đối chiếu trước bản này nhận ngày đóng đối chiếu làm hạn", async () => {
      const id = await openPeriod("2025-02-01", "2025-02-28");
      await advance(id, "employee_review", { review_deadline: today });
      await w.db.admin.query("UPDATE attendance_period SET review_deadline = '2025-03-03' WHERE id = $1", [
        id,
      ]);
      assert.equal((await row(id)).status, "employee_review");
      await w.db.admin.query("UPDATE attendance_period SET review_deadline = NULL WHERE id = $1", [id]);
      assert.equal((await advance(id, "manager_confirmed")).status, 200);
      assert.deepEqual(await row(id), { status: "manager_confirmed", review_deadline: today });
    });
  });

  describe("S-AT-72: lịch nghỉ lễ", () => {
    const add = (holiday_date: string, name: string, by: Session = w.hr) =>
      w.post(postHoliday, "/holidays", by, { holiday_date, name });
    const remove = (holiday_date: string, by: Session = w.hr) =>
      w.post(postHolidayRemove, "/holidays/remove", by, { holiday_date });
    const lineOf = async (s: Session, date: string) =>
      (await computeLines(w.db.app, w.org.companyId, date, date, s.employeeId))[0]!;

    test("ca trùng ngày lễ không chấm công: vẫn absent (bỏ ca được), thêm loại ngày; có chấm công thì tính như thường", async () => {
      const id = await openPeriod("2025-04-01", "2025-04-30");
      await assign(w.emp, "2025-04-07");
      await assign(w.colleague, "2025-04-07");
      await clock(w.colleague, "2025-04-07", "08:00", "17:00");
      assert.equal((await lineOf(w.emp, "2025-04-07")).dayType, null, "mặc định không có ngày lễ nào");
      assert.equal((await add("2025-04-07", "Giỗ Tổ Hùng Vương")).status, 201);
      const off = await lineOf(w.emp, "2025-04-07");
      assert.deepEqual([off.status, off.dayType, off.presentMinutes], ["absent", "holiday", null]);
      const worked = await lineOf(w.colleague, "2025-04-07");
      assert.deepEqual([worked.status, worked.dayType, worked.presentMinutes], ["ok", "holiday", 480]);
      assert.equal((await add("2025-04-07", "Lần hai")).status, 409);

      await lockAll(id);
      const { rows } = await w.db.admin.query(
        "SELECT status, day_type FROM period_line WHERE period_id = $1 ORDER BY status",
        [id],
      );
      assert.deepEqual(rows, [
        { status: "absent", day_type: "holiday" },
        { status: "ok", day_type: "holiday" },
      ]);
      const csv = (await w.db.admin.query("SELECT content FROM period_export WHERE period_id = $1", [id]))
        .rows[0].content as string;
      assert.match(csv, /^\ufeffma_nv,.*,nghi_phep_phut,loai_ngay\r\n/, "cột mới ở cuối");
      assert.match(csv, /,2025-04-07,absent,,0,0,holiday\r\n/);
      expectError(await remove("2025-04-07"), 409, "PERIOD_LOCKED");
      expectError(await add("2025-04-30", "Trong kỳ khoá"), 409, "PERIOD_LOCKED");
    });

    test("bỏ ca ở ngày lễ chưa chấm công vẫn được; bỏ ngày lễ thì dòng công về như cũ", async () => {
      const shift = await assign(w.emp, "2025-05-01");
      assert.equal((await add("2025-05-01", "Quốc tế Lao động")).status, 201);
      assert.equal((await w.post(postShiftRemove, `/attendance/shifts/${shift}/remove`, w.hr)).status, 200);
      await assign(w.emp, "2025-05-01");
      assert.equal((await remove("2025-05-01")).status, 200);
      assert.equal((await lineOf(w.emp, "2025-05-01")).dayType, null);
      expectError(await remove("2025-05-01"), 404, "NOT_FOUND");
      const { rows } = await w.db.admin.query(
        "SELECT action FROM audit_event WHERE object_type = 'holiday' AND object_id = '2025-05-01' ORDER BY seq",
      );
      assert.deepEqual(
        rows.map((r) => r.action),
        ["holiday.add", "holiday.remove"],
      );
    });

    test("hai HR cùng thêm một ngày → một bên 409; tên trống, ngày sai → 400", async () => {
      const both = await Promise.all([add("2025-06-02", "A"), add("2025-06-02", "B")]);
      assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
      expectError(await add("2025-06-31", "Ngày không có"), 400, "VALIDATION");
      expectError(await add("2025-06-03", "  "), 400, "VALIDATION");
    });

    test("api5-bfla POST /api/app/holidays, POST /api/app/holidays/remove — nhân viên, trưởng nhóm 403; api1-bola POST /api/app/holidays/remove — ngày lễ của công ty khác → 404", async () => {
      for (const s of [w.emp, w.lead]) {
        expectError(await add("2025-06-10", "X", s), 403, "FORBIDDEN");
        expectError(await remove("2025-06-02", s), 403, "FORBIDDEN");
      }
      expectError(await remove("2025-06-02", w.hrOther), 404, "NOT_FOUND");
      const n = await w.db.admin.query(
        "SELECT count(*)::int AS n FROM holiday WHERE holiday_date = '2025-06-02'",
      );
      assert.equal(n.rows[0].n, 1);
      await assert.rejects(w.db.app.query("UPDATE holiday SET name = 'x'"), /permission denied/);
    });
  });

  test("S-AT-73: nghỉ ghi nhận ngắn hơn mẫu ca → cảnh báo ở chi tiết kỳ, không đổi số phút, không chặn khoá", async () => {
    const id = await openPeriod("2025-07-01", "2025-07-31");
    const short = (
      await w.db.admin.query(
        `INSERT INTO shift_template (company_id, code, name, start_time, end_time, break_minutes)
         VALUES ($1, 'NGAN', 'Ca ngắn', '08:00', '13:59', 60) RETURNING id`,
        [w.org.companyId],
      )
    ).rows[0].id as string;
    const withBreak = (date: string, end: string, out: string) =>
      punch(w.emp, date, [
        ["in", "08:00"],
        ["break_start", "12:00"],
        ["break_end", end],
        ["out", out],
      ]);
    for (const d of ["2025-07-01", "2025-07-02", "2025-07-03", "2025-07-05"]) await assign(w.emp, d);
    await assign(w.emp, "2025-07-04", short);
    await withBreak("2025-07-01", "12:59", "17:00"); // thiếu một phút
    await withBreak("2025-07-02", "13:00", "17:00"); // đủ
    await clock(w.emp, "2025-07-03", "08:00", "17:00"); // không chấm nghỉ: trừ theo mẫu ca (C2)
    await withBreak("2025-07-04", "12:10", "13:59"); // ca dưới 6 giờ
    const hr = await w.actor(w.hr);
    const page = await listShortBreaks(w.db.app, hr, id, { limit: 20, offset: 0 });
    assert.deepEqual(
      page.items.map((x) => [x.date, x.shift_name, x.actual_minutes, x.required_minutes]),
      [["2025-07-01", "Hành chính", 59, 60]],
    );
    assert.equal(page.total, 1);
    const [first] = await computeLines(
      w.db.app,
      w.org.companyId,
      "2025-07-01",
      "2025-07-01",
      w.emp.employeeId,
    );
    assert.equal(first!.presentMinutes, 481, "luật C2 giữ nguyên: trừ đúng số phút nghỉ đã ghi");
    for (const s of [w.emp, w.lead])
      await assert.rejects(
        listShortBreaks(w.db.app, await w.actor(s), id, { limit: 20, offset: 0 }),
        (e: unknown) => e instanceof AppError && e.status === 403,
      );
    await lockAll(id);
  });

  describe("S-AT-71: kế toán nhận bản xuất", () => {
    let id: string;
    let v1: { version: number; checksum: string };
    let acc: Session, accNoExport: Session;
    const receive = (body: object, by: Session, period = id) =>
      w.post(postReceipt, `/periods/${period}/receipt`, by, body);
    const receipts = async (by: Session) =>
      (await listExports(w.db.app, await w.actor(by), id, { limit: 20, offset: 0 })).items.map((x) => [
        x.version,
        x.receipts.length,
      ]);

    before(async () => {
      id = await openPeriod("2025-08-01", "2025-08-31");
      await assign(w.emp, "2025-08-04");
      v1 = await lockAll(id);
      acc = await w.member([
        { role: "accountant", scopeType: "company" },
        { role: "sensitive_exporter", scopeType: "company" },
      ]);
      accNoExport = await w.member([{ role: "accountant", scopeType: "company" }]);
    });

    test("nhận đúng phiên bản và mã kiểm; gửi lại hoặc gửi đồng thời vẫn một dòng, một audit", async () => {
      const wrong = { version: 1, checksum: "0".repeat(64) };
      expectError(await receive(wrong, acc), 409, "CHECKSUM_MISMATCH");
      expectError(await receive({ ...v1, version: 2 }, acc), 404, "NOT_FOUND");
      expectError(await receive({ version: 1, checksum: "abc" }, acc), 400, "VALIDATION");
      assert.deepEqual(await receipts(acc), [[1, 0]]);
      const both = await Promise.all([receive(v1, acc), receive(v1, acc)]);
      assert.deepEqual(
        both.map((r) => r.status),
        [200, 200],
      );
      assert.equal((await receive(v1, acc)).status, 200);
      assert.deepEqual(await receipts(acc), [[1, 1]]);
      const audit = await w.db.admin.query(
        "SELECT actor_user_id, after FROM audit_event WHERE action = 'period.receive' AND object_id = $1",
        [id],
      );
      assert.deepEqual(audit.rows, [{ actor_user_id: acc.userId, after: v1 }]);
      await assert.rejects(w.db.app.query("DELETE FROM period_receipt"), /permission denied/);
    });

    test("điều chỉnh sau khoá phát hành phiên bản 2 → phiên bản 2 chưa nhận, mã kiểm của bản 1 không dùng được", async () => {
      const hr = await w.actor(w.hr);
      const emp = await w.actor(w.emp);
      const adj = await withTx((tx) =>
        requestAdjustment(tx, emp, {
          employeeId: w.emp.employeeId,
          action: "add_event",
          newKind: "in",
          newAt: new Date("2025-08-04T08:00:00+07:00"),
          reason: "Đi công tác",
        }),
      );
      const r = await withTx((tx) => decideAdjustment(tx, hr, adj, "approve"));
      assert.equal(r.newExportVersion, 2);
      assert.deepEqual(await receipts(acc), [
        [2, 0],
        [1, 1],
      ]);
      expectError(await receive({ version: 2, checksum: v1.checksum }, acc), 409, "CHECKSUM_MISMATCH");
    });

    test("api5-bfla POST /api/app/periods/[id]/receipt — thiếu quyền đọc kỳ khoá hoặc quyền xuất → 403; api1-bola POST /api/app/periods/[id]/receipt — kỳ chưa khoá với kế toán, kỳ của công ty khác → 404", async () => {
      for (const s of [w.emp, w.hr, accNoExport]) expectError(await receive(v1, s), 403, "FORBIDDEN");
      const open = await openPeriod("2025-09-01", "2025-09-30");
      expectError(await receive(v1, acc, open), 404, "NOT_FOUND");
      expectError(await receive(v1, w.hrOther), 404, "NOT_FOUND");
      const both = await w.member([
        { role: "hr", scopeType: "company" },
        { role: "sensitive_exporter", scopeType: "company" },
      ]);
      expectError(await receive(v1, both, open), 409, "INVALID_STATE");
    });
  });

  const sheet = async (s: Session, id: string) => mySheet(w.db.app, await w.actor(s), id);
  const confirm = (id: string, by: Session, body: object) =>
    w.post(postConfirm, `/periods/${id}/confirm`, by, body);
  const review = (id: string) => advance(id, "employee_review", { review_deadline: today });

  describe("S-AT-69: nhân viên đối chiếu bảng công của mình", () => {
    let id: string;
    const mine = async () => (await sheet(w.emp, id)).review!;
    const say = async (decision: string, note: string | null = null, by = w.emp) =>
      confirm(id, by, { decision, note, line_hash: (await sheet(by, id)).review!.hash });

    before(async () => {
      id = await openPeriod("2025-10-01", "2025-10-31");
      await assign(w.emp, "2025-10-01");
      await assign(w.emp, "2025-10-02");
      await assign(w.colleague, "2025-10-01");
      await punch(w.emp, "2025-10-01", [
        ["in", "08:07"],
        ["break_start", "12:00"],
        ["break_end", "13:00"],
        ["out", "16:50"],
      ]);
      await punch(w.emp, "2025-10-02", [["in", "08:00"]]); // quên ra
    });

    test("kỳ chưa mở đối chiếu thì chưa thấy; mở rồi thấy đúng dòng công và ngoại lệ của mình", async () => {
      await assert.rejects(sheet(w.emp, id), (e: unknown) => e instanceof AppError && e.status === 404);
      expectError(
        await confirm(id, w.emp, { decision: "confirmed", note: null, line_hash: "0".repeat(64) }),
        409,
        "INVALID_STATE",
      );
      assert.equal((await review(id)).status, 200);
      const s = await sheet(w.emp, id);
      assert.deepEqual(
        s.lines.map((l) => [
          l.date,
          l.status,
          l.presentMinutes,
          l.breakMinutes,
          l.lateMinutes,
          l.earlyMinutes,
          l.missing,
        ]),
        [
          ["2025-10-01", "ok", 463, 60, 7, 10, null],
          ["2025-10-02", "incomplete", 0, 0, null, null, "checkout"],
        ],
      );
      assert.deepEqual(
        s.exceptions.map((e) => [e.kind, e.date]),
        [["MISSING_CHECKOUT", "2025-10-02"]],
      );
      assert.equal(s.review!.state, "none");
      const other = await sheet(w.colleague, id);
      assert.deepEqual([other.lines.length, other.exceptions.length], [1, 0]);
      const list = await myPeriods(w.db.app, await w.actor(w.emp), { limit: 50, offset: 0 });
      assert.equal(list.items[0]!.id, id, "kỳ đang đối chiếu đứng đầu");
      assert.ok(list.items.every((p) => p.status !== "open"));
    });

    test("nghỉ đã chấm sát giờ vào hoặc giờ ra không thành đi muộn, về sớm", async () => {
      const day = async (date: string, from: string, to: string, out = "17:00") => {
        await assign(w.lead, date);
        await punch(w.lead, date, [
          ["in", "08:00"],
          ["break_start", from],
          ["break_end", to],
          ["out", out],
        ]);
        const [l] = await computeLines(w.db.app, w.org.companyId, date, date, w.lead.employeeId);
        return [l!.status, l!.presentMinutes, l!.lateMinutes, l!.earlyMinutes];
      };
      assert.deepEqual(await day("2025-10-06", "16:30", "17:00"), ["ok", 510, 0, 0]);
      assert.deepEqual(await day("2025-10-07", "08:00", "08:30"), ["ok", 510, 0, 0]);
      assert.deepEqual(await day("2025-10-08", "16:20", "16:50", "16:50"), ["ok", 500, 0, 10], "về sớm thật");
      assert.deepEqual(await day("2025-10-09", "08:00", "17:00"), ["ok", 0, 0, 0], "nghỉ phủ cả ca");
    });

    test("báo sai phải có ghi chú; xác nhận rồi số liệu đổi → cần xác nhận lại, dấu cũ bị từ chối; dòng mới nhất thắng", async () => {
      expectError(await say("disputed"), 400, "VALIDATION");
      expectError(await say("disputed", "   "), 400, "VALIDATION");
      expectError(await say("disputed", "x".repeat(1001)), 400, "VALIDATION");
      expectError(await say("khac"), 400, "VALIDATION");
      assert.equal((await say("disputed", "Ngày 2 tôi ra lúc 17:00")).status, 200);
      assert.deepEqual(
        [(await mine()).state, (await mine()).employee!.note],
        ["disputed", "Ngày 2 tôi ra lúc 17:00"],
      );
      assert.equal((await say("confirmed")).status, 200);
      assert.equal((await mine()).state, "confirmed");
      const old = (await mine()).hash;

      await punch(w.emp, "2025-10-02", [["out", "17:00"]]);
      assert.equal((await mine()).state, "stale");
      expectError(
        await confirm(id, w.emp, { decision: "confirmed", note: null, line_hash: old }),
        409,
        "VERSION_CONFLICT",
      );
      assert.equal((await sheet(w.colleague, id)).review!.state, "none", "người khác không bị ảnh hưởng");
      assert.equal((await say("confirmed")).status, 200);
      assert.equal((await mine()).state, "confirmed");

      const { rows } = await w.db.admin.query(
        "SELECT stage, decision, employee_id, actor_user_id FROM period_confirmation WHERE period_id = $1 ORDER BY id",
        [id],
      );
      assert.deepEqual(
        rows.map((r) => r.decision),
        ["disputed", "confirmed", "confirmed"],
      );
      assert.ok(
        rows.every(
          (r) =>
            r.stage === "employee" && r.employee_id === w.emp.employeeId && r.actor_user_id === w.emp.userId,
        ),
      );
      const audit = await w.db.admin.query(
        "SELECT after, reason FROM audit_event WHERE action = 'period.confirm' AND object_id = $1 ORDER BY seq",
        [id],
      );
      assert.equal(audit.rows.length, 3);
      assert.equal(JSON.stringify(audit.rows).includes("17:00"), false, "ghi chú không vào nhật ký");
      for (const sql of ["UPDATE period_confirmation SET note = 'x'", "DELETE FROM period_confirmation"])
        await assert.rejects(w.db.app.query(sql), /permission denied/);
    });

    test("gửi lại cùng khoá là một; hai lần gửi đồng thời đều ghi, lần sau thắng", async () => {
      const count = async () =>
        (
          await w.db.admin.query("SELECT count(*)::int AS n FROM period_confirmation WHERE period_id = $1", [
            id,
          ])
        ).rows[0].n as number;
      const n = await count();
      const both = await Promise.all([say("disputed", "Sai ngày 1"), say("confirmed")]);
      assert.deepEqual(
        both.map((r) => r.status),
        [200, 200],
      );
      assert.equal(await count(), n + 2);
      const last = await w.db.admin.query(
        "SELECT decision FROM period_confirmation WHERE period_id = $1 ORDER BY id DESC LIMIT 1",
        [id],
      );
      assert.equal((await mine()).state, last.rows[0].decision);
    });

    test("tài khoản không gắn hồ sơ nhân viên → 403", async () => {
      const u = await seedUser(w.org.companyId, { withEmployee: false });
      const actor = (await loadActor(w.db.app, u.userId))!;
      const input = {
        employeeId: null,
        decision: "confirmed" as const,
        note: null,
        lineHash: "",
        disputeId: null,
      };
      const no = (e: unknown) => e instanceof AppError && e.code === "NO_EMPLOYEE";
      await assert.rejects(
        withTx((tx) => confirmPeriod(tx, actor, id, input)),
        no,
      );
      await assert.rejects(mySheet(w.db.app, actor, id), no);
    });

    test("api1-bola POST /api/app/periods/[id]/confirm — kỳ của công ty khác → 404; api5-bfla POST /api/app/periods/[id]/confirm — nhân viên xác nhận hộ người khác → 403", async () => {
      const body = { decision: "confirmed", note: null, line_hash: "0".repeat(64) };
      expectError(await confirm(id, w.hrOther, body), 404, "NOT_FOUND");
      expectError(await confirm("khong-phai-uuid", w.emp, body), 404, "NOT_FOUND");
      for (const target of [w.colleague, w.emp])
        expectError(await confirm(id, w.emp, { ...body, employee_id: target.employeeId }), 403, "FORBIDDEN");
      expectError(await confirm(id, w.hrOther, { ...body, employee_id: w.emp.employeeId }), 404, "NOT_FOUND");
    });

    test("kỳ đã khoá: chỉ đọc, hiện số đã chốt chứ không tính lại", async () => {
      const locked = await openPeriod("2025-11-01", "2025-11-30");
      await assign(w.emp, "2025-11-03");
      await clock(w.emp, "2025-11-03", "08:00", "17:00");
      await lockAll(locked);
      await w.db.admin.query(
        "UPDATE attendance_event SET status = 'rejected' WHERE employee_id = $1 AND device_time::date = '2025-11-03'",
        [w.emp.employeeId],
      );
      const s = await sheet(w.emp, locked);
      assert.deepEqual(
        s.lines.map((l) => [l.date, l.shiftName, l.status, l.presentMinutes, l.breakMinutes]),
        [["2025-11-03", "Hành chính", "ok", 480, null]],
      );
      assert.equal(s.review, null);
      expectError(
        await confirm(locked, w.emp, { decision: "confirmed", note: null, line_hash: "0".repeat(64) }),
        409,
        "INVALID_STATE",
      );
    });
  });

  describe("S-AT-70: quản lý xác nhận là điều kiện chuyển bước và khoá", () => {
    const codeOf = async (s: Session) =>
      (await w.db.admin.query("SELECT code FROM employee WHERE id = $1", [s.employeeId])).rows[0]
        .code as string;
    /** Quản lý xác nhận theo đúng những gì màn hình đang hiện. */
    const approve = async (id: string, by: Session, target: Session, over: object = {}) => {
      const s = await personSheet(w.db.app, await w.actor(w.hr), id, target.employeeId);
      return confirm(id, by, {
        employee_id: target.employeeId,
        decision: "confirmed",
        note: null,
        line_hash: s.review!.managerSeen,
        dispute_id: s.dispute?.id ?? null,
        ...over,
      });
    };
    const dispute = async (id: string, by: Session, note: string) =>
      confirm(id, by, { decision: "disputed", note, line_hash: (await sheet(by, id)).review!.hash });
    const explainAll = async (id: string) => {
      const hr = await w.actor(w.hr);
      const page = await listExceptions(w.db.app, hr, id, { limit: 200, offset: 0 });
      for (const e of page.items)
        await withTx((tx) => explainException(tx, hr, id, e.ref, "Đã đối chiếu camera"));
    };
    const blockedBy = async (r: Reply, ...who: Session[]) => {
      expectError(r, 409, "PERIOD_NOT_CONFIRMED");
      const codes = (await Promise.all(who.map(codeOf))).sort();
      assert.deepEqual(r.body.error.details.employees, codes);
      for (const c of codes)
        assert.ok(String(r.body.error.message).includes(c), String(r.body.error.message));
    };

    test("người có ngoại lệ hoặc báo sai phải được quản lý xác nhận; không phản hồi thì không chặn", async () => {
      const id = await openPeriod("2024-01-01", "2024-01-31");
      for (const s of [w.emp, w.colleague, w.lead]) await assign(s, "2024-01-02");
      await assign(w.emp, "2024-01-03");
      await punch(w.emp, "2024-01-02", [["in", "08:00"]]); // quên ra
      await clock(w.colleague, "2024-01-02", "08:00", "17:00");
      expectError(await approve0(id, w.lead, w.emp), 409, "INVALID_STATE"); // kỳ chưa mở đối chiếu
      await review(id);
      await blockedBy(await advance(id, "manager_confirmed"), w.emp);

      assert.equal((await approve(id, w.lead, w.emp)).status, 200);
      assert.equal((await dispute(id, w.colleague, "Tôi về lúc 18:00")).status, 200);
      await blockedBy(await advance(id, "manager_confirmed"), w.colleague);
      expectError(await approve(id, w.lead, w.colleague, { dispute_id: null }), 409, "VERSION_CONFLICT");
      expectError(await approve(id, w.lead, w.colleague), 422, "VALIDATION");
      assert.equal((await approve(id, w.lead, w.colleague, { note: "Camera ghi 17:00" })).status, 200);
      // Báo sai lại sau khi đã trả lời: phải trả lời lần nữa.
      assert.equal((await dispute(id, w.colleague, "Vẫn sai")).status, 200);
      await blockedBy(await advance(id, "manager_confirmed"), w.colleague);
      assert.equal((await approve(id, w.lead, w.colleague, { note: "Đã xem lại" })).status, 200);

      const people = await periodPeople(
        w.db.app,
        await w.actor(w.hr),
        await getPeriod(w.db.app, await w.actor(w.hr), id),
        {
          limit: 20,
          offset: 0,
        },
      );
      assert.deepEqual(people.counts, { none: 2, confirmed: 0, disputed: 1, stale: 0 });
      assert.equal(people.waiting, 0);
      assert.equal(
        (await advance(id, "manager_confirmed")).status,
        200,
        "hai người chưa đối chiếu không chặn",
      );

      // Quản lý cho rằng còn sai thì người đó lại chặn, tới khi quản lý xác nhận.
      assert.equal(
        (await approve(id, w.lead, w.emp, { decision: "disputed", note: "Chờ sửa công" })).status,
        200,
      );
      assert.equal((await advance(id, "hr_closed")).status, 200);
      await explainAll(id);
      await blockedBy(await lock(id), w.emp);
      assert.equal((await approve(id, w.lead, w.emp)).status, 200);

      // Số liệu đổi sau khi quản lý xác nhận: xác nhận cũ không còn giá trị.
      await punch(w.emp, "2024-01-03", [["in", "08:00"]]);
      await explainAll(id);
      await blockedBy(await lock(id), w.emp);
      assert.equal((await approve(id, w.lead, w.emp)).status, 200);
      assert.equal((await lock(id)).status, 200);
      expectError(await approve0(id, w.lead, w.emp), 409, "INVALID_STATE");
    });

    /** Xác nhận khi kỳ không cho xem bảng công (chưa mở, đã khoá): dấu nào cũng phải bị chặn vì bước, không vì dấu. */
    const approve0 = (id: string, by: Session, target: Session) =>
      confirm(id, by, {
        employee_id: target.employeeId,
        decision: "confirmed",
        note: null,
        line_hash: "0".repeat(64),
      });

    test("api5-bfla POST /api/app/periods/[id]/confirm — ngoài phạm vi 403, của chính mình 409; trưởng nhóm chỉ thấy kỳ đang đối chiếu và người của mình", async () => {
      const id = await openPeriod("2024-02-01", "2024-02-29");
      const open = await openPeriod("2024-03-01", "2024-03-31");
      for (const s of [w.emp, w.lead, w.outsider, w.hr]) await assign(s, "2024-02-05");
      await review(id);
      expectError(await approve(id, w.lead, w.outsider), 403, "FORBIDDEN");
      expectError(await approve(id, w.lead, w.lead), 409, "SELF_APPROVAL");
      expectError(await approve(id, w.hr, w.hr), 409, "SELF_APPROVAL");
      assert.equal((await approve(id, w.hr, w.lead)).status, 200);
      expectError(await approve(id, w.hrOther, w.emp), 404, "NOT_FOUND");

      const lead = await w.actor(w.lead);
      const page = { limit: 50, offset: 0 };
      const seen = (await w.get(getPeriods, "/periods?limit=200", w.lead)).body.items as {
        id: string;
        status: string;
      }[];
      assert.ok(seen.some((p) => p.id === id));
      assert.ok(seen.every((p) => ["employee_review", "manager_confirmed", "hr_closed"].includes(p.status)));
      const status = (n: number) => (e: unknown) => e instanceof AppError && e.status === n;
      await assert.rejects(getPeriod(w.db.app, lead, open), status(404));
      const period = await getPeriod(w.db.app, lead, id);
      const ids = async (s: Session) =>
        (await periodPeople(w.db.app, await w.actor(s), period, page)).items.map((x) => x.employeeId).sort();
      assert.deepEqual(await ids(w.lead), [w.emp.employeeId, w.lead.employeeId].sort());
      assert.deepEqual(await ids(w.hr), [w.emp, w.lead, w.outsider, w.hr].map((s) => s.employeeId).sort());
      assert.deepEqual(await ids(w.emp), []);
      await assert.rejects(personSheet(w.db.app, lead, id, w.outsider.employeeId), status(403));
      await assert.rejects(personSheet(w.db.app, await w.actor(w.emp), id, w.lead.employeeId), status(403));
      await assert.rejects(getPeriod(w.db.app, await w.actor(w.emp), id), status(403));
      await assert.rejects(personSheet(w.db.app, await w.actor(w.hr), open, w.emp.employeeId), status(404));
      expectError(await w.get(getExceptionsRoute, `/periods/${id}/exceptions`, w.lead), 403, "FORBIDDEN");
    });

    test("báo sai và chuyển bước cùng lúc: ai tới trước thì bên kia thấy kết quả đó, không lọt báo sai chưa trả lời", async () => {
      const hold = (id: string): [string, unknown[]] => [
        "SELECT 1 FROM attendance_period WHERE id = $1 FOR UPDATE",
        [id],
      ];
      const a = await openPeriod("2024-04-01", "2024-04-30");
      await review(a);
      const [said, moved] = await queuedOn(
        w.db,
        hold(a),
        () => dispute(a, w.emp, "Thiếu ca ngày 5"),
        () => advance(a, "manager_confirmed"),
      );
      assert.equal(said.status === "fulfilled" && said.value.status, 200);
      assert.equal(moved.status, "fulfilled");
      if (moved.status === "fulfilled") await blockedBy(moved.value, w.emp);

      const b = await openPeriod("2024-05-01", "2024-05-31");
      await review(b);
      const [moved2, said2] = await queuedOn(
        w.db,
        hold(b),
        () => advance(b, "manager_confirmed"),
        () => dispute(b, w.emp, "Thiếu ca ngày 5"),
      );
      assert.equal(moved2.status === "fulfilled" && moved2.value.status, 200);
      assert.equal(said2.status, "fulfilled");
      if (said2.status === "fulfilled") expectError(said2.value, 409, "INVALID_STATE");
    });

    test("kỳ đã qua bước đối chiếu trước khi có xác nhận: khoá không đòi hồi tố, vẫn chặn báo sai chưa trả lời", async () => {
      const id = await openPeriod("2024-06-01", "2024-06-30");
      await assign(w.emp, "2024-06-03");
      await punch(w.emp, "2024-06-03", [["in", "08:00"]]);
      await w.db.admin.query("UPDATE attendance_period SET status = 'manager_confirmed' WHERE id = $1", [id]);
      assert.equal((await advance(id, "hr_closed")).status, 200);
      assert.equal((await row(id)).review_deadline, null);
      await explainAll(id);
      assert.equal(
        (await approve(id, w.lead, w.emp, { decision: "disputed", note: "Còn thiếu" })).status,
        200,
      );
      await blockedBy(await lock(id), w.emp);
      assert.equal((await approve(id, w.lead, w.emp)).status, 200);
      await punch(w.emp, "2024-06-03", [["break_start", "12:00"]]);
      assert.equal((await lock(id)).status, 200);
    });

    test("mã nhân viên viết hoa vẫn là cùng một người: tự xác nhận → 409 SELF_APPROVAL, người khác thì xác nhận được", async () => {
      const id = await openPeriod("2024-08-01", "2024-08-31");
      await reviewEvent(w.hr, "2024-08-05"); // không có ca nên không có dòng công nào
      await assign(w.emp, "2024-08-05");
      await punch(w.emp, "2024-08-05", [["in", "08:00"]]);
      await review(id);
      const upper = (s: Session) => ({ employee_id: s.employeeId.toUpperCase() });
      expectError(await approve(id, w.hr, w.hr, upper(w.hr)), 409, "SELF_APPROVAL");
      assert.equal((await approve(id, w.lead, w.emp, upper(w.emp))).status, 200);
      const s = await personSheet(w.db.app, await w.actor(w.hr), id, w.emp.employeeId.toUpperCase());
      assert.equal(s.employeeId, w.emp.employeeId);
      assert.deepEqual([s.exceptions.length, s.review!.settled], [1, true]);
      await blockedBy(await advance(id, "manager_confirmed"), w.hr);
    });

    test("ngoại lệ mới sau khi quản lý xác nhận → cần xác nhận lại; bớt ngoại lệ thì không; dấu chưa gồm ngoại lệ mới bị từ chối", async () => {
      const id = await openPeriod("2024-09-01", "2024-09-30");
      const first = await reviewEvent(w.emp, "2024-09-02");
      await reviewEvent(w.emp, "2024-09-03");
      await review(id);
      const manager = async () =>
        (await personSheet(w.db.app, await w.actor(w.hr), id, w.emp.employeeId)).review!;
      const old = (await manager()).managerSeen;
      assert.equal((await approve(id, w.lead, w.emp)).status, 200);
      assert.deepEqual([(await manager()).managerState, (await manager()).settled], ["confirmed", true]);

      const reject = "UPDATE attendance_event SET status = 'rejected' WHERE id = $1";
      await w.db.admin.query(reject, [first]);
      assert.equal((await manager()).managerState, "confirmed", "bớt ngoại lệ không đòi xác nhận lại");

      await reviewEvent(w.emp, "2024-09-04");
      assert.deepEqual([(await manager()).managerState, (await manager()).settled], ["stale", false]);
      await blockedBy(await advance(id, "manager_confirmed"), w.emp);
      expectError(await approve(id, w.lead, w.emp, { line_hash: old }), 409, "VERSION_CONFLICT");
      assert.equal((await approve(id, w.lead, w.emp)).status, 200);
      assert.equal((await advance(id, "manager_confirmed")).status, 200);

      // Cùng cổng ở lúc khoá, kể cả khi HR đã giải trình ngoại lệ mới.
      assert.equal((await advance(id, "hr_closed")).status, 200);
      await reviewEvent(w.emp, "2024-09-05");
      await explainAll(id);
      await blockedBy(await lock(id), w.emp);
      assert.equal((await approve(id, w.lead, w.emp)).status, 200);
      assert.equal((await lock(id)).status, 200);
    });

    test("nhiều người còn thiếu: câu lỗi nêu mười mã đầu và số còn lại, chi tiết đủ mã", async () => {
      const id = await openPeriod("2024-07-01", "2024-07-31");
      await w.db.admin.query(
        `WITH e AS (INSERT INTO employee (company_id, code, full_name)
                    SELECT $1, 'Z' || lpad(i::text, 2, '0'), 'Người ' || i FROM generate_series(1, 12) AS i RETURNING id, code)
         INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, status, review_reason)
         SELECT $1, id, 'nhieu-' || code, 'x', 'in', '2024-07-02T01:00:00Z', 'gps', 'needs_review', 'CLOCK_SKEW' FROM e`,
        [w.org.companyId],
      );
      await review(id);
      const r = await advance(id, "manager_confirmed");
      expectError(r, 409, "PERIOD_NOT_CONFIRMED");
      assert.equal(r.body.error.details.employees.length, 12);
      assert.match(r.body.error.message, /Z01, .*Z10 và 2 người khác/);
    });
  });
});
