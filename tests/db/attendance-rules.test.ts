// Hồi quy audit nghiệp vụ công: nhiều ca liền kề, quên chấm vào, đơn/sự kiện quanh ranh kỳ, race khoá kỳ, vân tay có khoá.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { canonicalJson } from "../../lib/audit/index.ts";
import { withTx } from "../../lib/db/index.ts";
import { loadActor } from "../../lib/authz/load.ts";
import type { ActorContext } from "../../lib/authz/index.ts";
import { assignEmployment } from "../../lib/org/index.ts";
import { requestLeave } from "../../lib/attendance/leave.ts";
import { findAssignment, recordEvent, type EventInput } from "../../lib/attendance/events.ts";
import {
  computeLines,
  createPeriod,
  decideAdjustment,
  explainException,
  getExport,
  lockPeriod,
  requestAdjustment,
  type AdjustmentInput,
} from "../../lib/attendance/period.ts";
import { dashboard } from "../../lib/dashboard/index.ts";
import { todayView } from "../../lib/today/index.ts";
import { AppError } from "../../lib/nen/app-error.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { seedCompany, seedUser, setTestEnv } from "../helpers/fixtures.ts";
import { walkToHrClosed } from "../helpers/period.ts";

setTestEnv();
const isCode = (code: string) => (e: unknown) => e instanceof AppError && e.code === code;
const vn = (d: string, t: string) => new Date(`${d}T${t}:00+07:00`);

describe("quy tắc công quanh ranh ca và ranh kỳ", () => {
  let db: TestDb;
  let org: Awaited<ReturnType<typeof seedCompany>>;
  let lead: ActorContext, hr: ActorContext;
  const tpl: Record<string, string> = {};

  /** Nhân viên mới cho từng ca kiểm: dữ liệu không ảnh hưởng nhau. */
  async function employee(): Promise<ActorContext> {
    const u = await seedUser(org.companyId, { grants: [{ role: "employee", scopeType: "self" }] });
    await withTx((tx) =>
      assignEmployment(tx, { userId: null }, org.companyId, u.employeeId!, {
        departmentId: org.deptId,
        validFrom: "2024-01-01", // trước mọi ngày công trong tệp: quyền duyệt xét theo phòng ban ở ngày đó
      }),
    );
    return (await loadActor(db.app, u.userId))!;
  }
  const who = (a: ActorContext) => ({
    userId: a.userId,
    companyId: a.companyId,
    employeeId: a.employeeId!,
  });
  const ev = (a: ActorContext, kind: "in" | "out", at: Date, o: { now?: Date; device?: string } = {}) =>
    recordEvent(
      db.app,
      who(a),
      { idempotencyKey: randomUUID(), kind, deviceTime: at, source: "gps", device: o.device ?? null },
      o.now ?? at,
    );
  const worksite = async (code: string): Promise<string> =>
    (
      await db.admin.query("INSERT INTO worksite (company_id, code, name) VALUES ($1, $2, $2) RETURNING id", [
        org.companyId,
        code,
      ])
    ).rows[0].id;
  const assign = async (
    a: ActorContext,
    date: string,
    code: string,
    worksiteId: string | null = null,
  ): Promise<string> =>
    (
      await db.admin.query(
        `INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id, worksite_id)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [org.companyId, a.employeeId, date, tpl[code], worksiteId],
      )
    ).rows[0].id;
  const lines = async (a: ActorContext, from: string, to = from) =>
    (await computeLines(db.app, org.companyId, from, to, a.employeeId!)).map((l) => [
      l.businessDate,
      l.status,
      l.presentMinutes,
    ]);
  async function hrClosed(startDate: string, endDate: string): Promise<string> {
    const id = await withTx((tx) => createPeriod(tx, hr, { code: startDate, startDate, endDate }));
    await walkToHrClosed(hr, id);
    return id;
  }
  const ask = (a: ActorContext, x: Omit<AdjustmentInput, "employeeId" | "reason">) =>
    withTx((tx) => requestAdjustment(tx, a, { employeeId: a.employeeId!, reason: "quên chấm", ...x }));
  const lock = (id: string) => withTx((tx) => lockPeriod(tx, hr, id));
  /** Danh sách ngoại lệ chặn khoá: [ref, loại]. */
  async function blockers(id: string): Promise<string[][]> {
    try {
      await lock(id);
      return [];
    } catch (e) {
      assert.ok(e instanceof AppError && e.code === "PERIOD_HAS_EXCEPTIONS", String(e));
      return ((e.details?.exceptions ?? []) as { ref: string; kind: string }[]).map((x) => [x.ref, x.kind]);
    }
  }

  before(async () => {
    db = await freshDb();
    org = await seedCompany();
    const actorOf = async (u: { userId: string }) => (await loadActor(db.app, u.userId))!;
    lead = await actorOf(
      await seedUser(org.companyId, {
        grants: [{ role: "team_lead", scopeType: "department", scopeId: org.deptId }],
      }),
    );
    hr = await actorOf(await seedUser(org.companyId, { grants: [{ role: "hr", scopeType: "company" }] }));
    for (const [code, start, end] of [
      ["HC", "08:00", "17:00"],
      ["S", "08:00", "12:00"],
      ["C", "13:00", "17:00"],
      ["DEM", "22:00", "06:00"],
      ["SOM", "06:00", "14:00"],
    ] as const)
      tpl[code] = (
        await db.admin.query(
          "INSERT INTO shift_template (company_id, code, name, start_time, end_time) VALUES ($1, $2, $2, $3, $4) RETURNING id",
          [org.companyId, code, start, end],
        )
      ).rows[0].id;
  });
  after(async () => {
    await db.close();
  });

  test("S-AT-18: hai ca một ngày — mỗi phút thuộc đúng một ca, chấm đủ thì không có ngoại lệ", async () => {
    const d = "2026-03-02";
    const full = await employee();
    const late = await employee();
    const straight = await employee();
    const forgot = await employee();
    for (const a of [full, late, straight, forgot]) for (const c of ["S", "C"]) await assign(a, d, c);
    for (const [k, t] of [
      ["in", "08:00"],
      ["out", "12:00"],
      ["in", "13:00"],
      ["out", "17:00"],
    ] as const) {
      await ev(full, k, vn(d, t));
      await ev(late, k, vn(d, t === "17:00" ? "15:50" : t));
      if (t === "08:00" || t === "17:00") await ev(straight, k, vn(d, t));
      if (t !== "12:00") await ev(forgot, k, vn(d, t));
    }
    const day = (m1: unknown, m2: unknown, s1 = "ok") => [
      [d, s1, m1],
      [d, "ok", m2],
    ];
    assert.deepEqual(await lines(full, d), day(240, 240));
    assert.deepEqual(await lines(late, d), day(240, 170), "về 15:50: tổng 410', không phải 580'");
    assert.deepEqual(await lines(straight, d), day(270, 270), "làm liền hai ca, không chấm giữa");
    assert.deepEqual(await lines(forgot, d), day(0, 240, "incomplete"), "quên ra ca sáng không tự nối");
  });

  test("S-AT-18: ca đêm nối ca sáng qua ranh kỳ; gán ca theo giờ bắt đầu/kết thúc gần nhất", async () => {
    const a = await employee();
    const night = await assign(a, "2026-03-31", "DEM");
    const morning = await assign(a, "2026-04-01", "SOM");
    await ev(a, "in", vn("2026-03-31", "22:00"));
    await ev(a, "out", vn("2026-04-01", "14:00"));
    assert.deepEqual(await lines(a, "2026-03-01", "2026-03-31"), [["2026-03-31", "ok", 480]]);
    assert.deepEqual(await lines(a, "2026-04-01", "2026-04-30"), [["2026-04-01", "ok", 480]]);
    const at = async (t: string, kind: "in" | "out") =>
      (await findAssignment(db.app, org.companyId, a.employeeId!, vn("2026-04-01", t), kind))?.id;
    assert.equal(await at("06:05", "out"), night, "ra trễ 5 phút vẫn thuộc ca đêm (kỳ tháng 3)");
    assert.equal(await at("05:55", "in"), morning, "vào sớm 5 phút thuộc ca sáng");
  });

  test("S-AT-19: chỉ có giờ ra → incomplete + MISSING_CHECKIN chặn khoá, dashboard cảnh báo", async () => {
    const a = await employee();
    await assign(a, "2026-01-05", "HC");
    await ev(a, "out", vn("2026-01-05", "17:00"));
    assert.deepEqual(await lines(a, "2026-01-05"), [["2026-01-05", "incomplete", 0]]);
    const d = await dashboard(db.app, lead, "2026-01-06", vn("2026-01-06", "09:00"));
    assert.deepEqual(
      d.alerts.map((x) => [x.code, x.objectId]),
      [["MISSING_CHECKIN", a.employeeId]],
    );
    const p = await hrClosed("2026-01-01", "2026-01-31");
    assert.deepEqual(await blockers(p), [[`line:${a.employeeId}:2026-01-05:in`, "MISSING_CHECKIN"]]);
  });

  test("S-AT-20: đơn sửa công gửi TRƯỚC khi tạo kỳ vẫn chặn khoá; xét theo ngày nghiệp vụ", async () => {
    const a = await employee();
    await assign(a, "2025-07-31", "DEM");
    const mid = await ask(a, { action: "add_event", newKind: "in", newAt: vn("2025-07-10", "13:00") });
    // 05:00 ngày 1/8 thuộc ca đêm 31/7 → chặn kỳ tháng 7, không chặn kỳ tháng 8.
    const edge = await ask(a, { action: "add_event", newKind: "out", newAt: vn("2025-08-01", "05:00") });
    const jul = await hrClosed("2025-07-01", "2025-07-31");
    const aug = await hrClosed("2025-08-01", "2025-08-31");
    assert.deepEqual(await blockers(jul), [
      [`adjustment:${mid}`, "PENDING_REQUEST"],
      [`adjustment:${edge}`, "PENDING_REQUEST"],
    ]);
    assert.deepEqual(await blockers(aug), []);
  });

  test("S-AT-21: sự kiện gửi trong lúc kỳ đang khoá → chờ rồi needs_review LATE_FOR_LOCKED_PERIOD", async () => {
    const a = await employee();
    await assign(a, "2025-05-05", "HC");
    const p = await hrClosed("2025-05-01", "2025-05-31");
    let sent: Promise<{ status: string; reviewReason: string | null }> | undefined;
    await withTx(async (tx) => {
      await lockPeriod(tx, hr, p);
      sent = ev(a, "in", vn("2025-05-05", "08:00"));
      sent.catch(() => undefined);
      // Đợi tới khi giao dịch kia thật sự bị chặn bởi giao dịch này (không dựa vào thời gian).
      for (let i = 0; i < 500; i++) {
        const w = await db.admin.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        );
        if (w.rows.length > 0) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.fail("recordEvent không chờ khoá kỳ");
    });
    const r = await sent!;
    assert.equal(r.status, "needs_review");
    assert.equal(r.reviewReason, "LATE_FOR_LOCKED_PERIOD");
  });

  test("S-AT-22: sửa công thêm giờ ra/giờ vào khép được cặp với sự kiện có mã thiết bị", async () => {
    const a = await employee();
    const b = await employee();
    const c = await employee();
    const d = "2026-02-02";
    for (const x of [a, b]) await assign(x, d, "HC");
    await ev(a, "in", vn(d, "08:00"), { device: "dev-1" });
    await ev(b, "out", vn(d, "17:00"), { device: "dev-2" });
    // Làm liền hai ca: lần vào ở ca sáng, giờ ra thêm tay ở ca chiều.
    for (const s of ["S", "C"]) await assign(c, d, s);
    await ev(c, "in", vn(d, "08:00"), { device: "dev-3" });
    const fixes = [
      await ask(a, { action: "add_event", newKind: "out", newAt: vn(d, "17:00") }),
      await ask(b, { action: "add_event", newKind: "in", newAt: vn(d, "08:00") }),
      await ask(c, { action: "add_event", newKind: "out", newAt: vn(d, "17:00") }),
    ];
    for (const id of fixes) await withTx((tx) => decideAdjustment(tx, lead, id, "approve"));
    assert.deepEqual(await lines(a, d), [[d, "ok", 540]]);
    assert.deepEqual(await lines(b, d), [[d, "ok", 540]]);
    assert.deepEqual(await lines(c, d), [
      [d, "ok", 270],
      [d, "ok", 270],
    ]);
  });

  test("S-AT-23: sự kiện cần xác minh sau nửa đêm của ca đêm cuối kỳ chặn đúng kỳ của ca", async () => {
    const a = await employee();
    await assign(a, "2025-10-31", "DEM");
    const x = await ev(a, "in", vn("2025-11-01", "00:30"), { now: vn("2025-11-01", "02:00") });
    assert.equal(x.reviewReason, "CLOCK_SKEW");
    const oct = await hrClosed("2025-10-01", "2025-10-31");
    const nov = await hrClosed("2025-11-01", "2025-11-30");
    assert.deepEqual(await blockers(oct), [[`event:${x.eventId}`, "NEEDS_REVIEW"]]);
    assert.deepEqual(await blockers(nov), []);
  });

  test("S-AT-24: ca đêm đang làm — dashboard không báo thiếu giờ ra, màn Hôm nay vẫn hiện ca", async () => {
    const a = await employee();
    const night = await assign(a, "2026-06-10", "DEM");
    await assign(a, "2026-06-10", "HC");
    await ev(a, "in", vn("2026-06-10", "22:00"));
    const alerts = async (t: string) =>
      (await dashboard(db.app, lead, "2026-06-11", vn("2026-06-11", t))).alerts.map((x) => x.code);
    assert.deepEqual(await alerts("01:00"), []);
    assert.deepEqual(await alerts("10:00"), [], "đúng mép cửa sổ 06:00 + 240'");
    assert.deepEqual(await alerts("10:01"), ["MISSING_CHECKOUT"]);
    const shifts = async (t: string) =>
      (await todayView(db.app, a, vn("2026-06-11", t))).shifts.map((s) => s.id);
    assert.deepEqual(await shifts("01:00"), [night], "ca hành chính hôm qua không hiện lại");
    assert.deepEqual(await shifts("10:00"), [night]);
    assert.deepEqual(await shifts("10:01"), []);
  });

  test("S-AT-25: tham chiếu/trường không hợp lệ → 422 VALIDATION, không phải lỗi DB", async () => {
    const a = await employee();
    await assert.rejects(
      withTx((tx) =>
        requestLeave(tx, a, {
          leaveTypeId: randomUUID(),
          startAt: vn("2026-08-05", "08:00"),
          endAt: vn("2026-08-05", "12:00"),
          minutes: 240,
        }),
      ),
      isCode("VALIDATION"),
    );
    const { eventId } = await ev(a, "in", vn("2026-08-05", "08:00"));
    const add = { action: "add_event", newKind: "out", newAt: vn("2026-08-05", "17:00") } as const;
    await assert.rejects(ask(a, { ...add, targetEventId: eventId }), isCode("VALIDATION"));
    await assert.rejects(ask(a, { action: "void_event" }), isCode("VALIDATION"));
    await assert.rejects(
      ask(a, { ...add, action: "void_event", targetEventId: eventId }),
      isCode("VALIDATION"),
    );
  });

  test("S-AT-26: điều chỉnh sau khoá chỉ đổi ngày liên quan, ngày khác giữ số đã chốt", async () => {
    const a = await employee();
    for (const d of ["2025-03-03", "2025-03-04"]) {
      await assign(a, d, "HC");
      await ev(a, "in", vn(d, "08:00"));
      if (d === "2025-03-03") await ev(a, "out", vn(d, "17:00"));
    }
    const p = await hrClosed("2025-03-01", "2025-03-31");
    await withTx((tx) => explainException(tx, hr, p, `line:${a.employeeId}:2025-03-04`, "xử lý sau khoá"));
    await lock(p);
    // Mẫu ca đổi sau khi khoá: tính lại ngày 03/03 bây giờ sẽ ra số khác (thêm 60' nghỉ).
    await db.admin.query("UPDATE shift_template SET break_minutes = 60 WHERE id = $1", [tpl.HC]);
    try {
      const id = await ask(a, { action: "add_event", newKind: "out", newAt: vn("2025-03-04", "17:00") });
      await withTx((tx) => decideAdjustment(tx, hr, id, "approve"));
    } finally {
      await db.admin.query("UPDATE shift_template SET break_minutes = 0 WHERE id = $1", [tpl.HC]);
    }
    const x = await getExport(db.app, hr, p);
    assert.equal(x.version, 2);
    assert.equal(x.rowCount, 2);
    assert.match(x.content, /,2025-03-03,ok,540,0,0,\r\n/);
    assert.match(x.content, /,2025-03-04,ok,480,0,0,\r\n/);
  });

  test("S-AT-27: về sớm ở ca hai khác địa điểm — giờ ra gán theo ca của lần vào còn mở, đúng thiết bị", async () => {
    const a = await employee();
    const d = "2026-03-09";
    const siteA = await worksite("A");
    const siteB = await worksite("B");
    await assign(a, d, "S", siteA);
    const pm = await assign(a, d, "C", siteB);
    const mark = (kind: EventInput["kind"], t: string, worksiteId = siteB, device = "p") =>
      recordEvent(
        db.app,
        who(a),
        { idempotencyKey: randomUUID(), kind, deviceTime: vn(d, t), source: "gps", device, worksiteId },
        vn(d, t),
      );
    await mark("in", "08:00", siteA);
    await mark("out", "12:00", siteA);
    await mark("in", "13:00");
    const out = await mark("out", "13:10");
    assert.deepEqual([out.status, out.reviewReason, out.shiftAssignmentId], ["accepted", null, pm]);
    await mark("in", "13:12");
    // Lần vào còn mở ở máy khác không đổi ca của lần ra này.
    await mark("in", "12:05", siteA, "q");
    const last = await mark("out", "14:15");
    assert.deepEqual([last.reviewReason, last.shiftAssignmentId], [null, pm]);
  });

  test("S-AT-28: đơn thêm giờ ra của ca đầu kỳ thuộc kỳ của lần vào còn mở, không phải kỳ của ca đêm trước", async () => {
    const a = await employee();
    await assign(a, "2024-07-31", "DEM");
    await assign(a, "2024-08-01", "SOM");
    await ev(a, "in", vn("2024-07-31", "22:00"));
    await ev(a, "out", vn("2024-08-01", "06:00"));
    await ev(a, "in", vn("2024-08-01", "06:01"));
    const id = await ask(a, { action: "add_event", newKind: "out", newAt: vn("2024-08-01", "06:20") });
    const jul = await hrClosed("2024-07-01", "2024-07-31");
    const aug = await hrClosed("2024-08-01", "2024-08-31");
    assert.deepEqual(await blockers(jul), [], "kỳ 7 khoá được");
    assert.deepEqual(await blockers(aug), [
      [`line:${a.employeeId}:2024-08-01`, "MISSING_CHECKOUT"],
      [`adjustment:${id}`, "PENDING_REQUEST"],
    ]);
    // Kỳ 7 đã khoá nhưng số của nó không đổi → trưởng nhóm vẫn duyệt được, kỳ 7 không phát hành lại.
    const r = await withTx((tx) => decideAdjustment(tx, lead, id, "approve"));
    assert.equal(r.newExportVersion, null);
    assert.equal((await getExport(db.app, hr, jul)).version, 1);
    assert.deepEqual(await lines(a, "2024-08-01"), [["2024-08-01", "ok", 19]]);
    // Huỷ chính giờ ra đó: xét theo ca nó đang khép, không tự coi nó là lần ra đã khép.
    const { rows } = await db.admin.query(
      "SELECT id FROM attendance_event WHERE employee_id = $1 AND source = 'manual_request'",
      [a.employeeId],
    );
    const undo = await ask(a, { action: "void_event", targetEventId: rows[0].id });
    assert.deepEqual(await blockers(aug), [[`adjustment:${undo}`, "PENDING_REQUEST"]]);
  });

  test("S-AT-29: điều chỉnh đúng ngày luôn thay dòng đã chốt, kể cả khi số tính trước và sau giống nhau", async () => {
    const a = await employee();
    const d = "2024-03-04";
    await assign(a, d, "HC");
    await ev(a, "in", vn(d, "08:00"));
    const p = await hrClosed("2024-03-01", "2024-03-31");
    await withTx((tx) => explainException(tx, hr, p, `line:${a.employeeId}:${d}`, "xử lý sau khoá"));
    await lock(p);
    // Dòng lọt vào sau khi chốt (race cũ): số tính hiện tại đã đúng, số chốt vẫn sai.
    await db.admin.query(
      `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, status)
       VALUES ($1, $2, 'race-key-0001', repeat('0', 64), 'out', $3, 'gps', 'accepted')`,
      [org.companyId, a.employeeId, vn(d, "17:00")],
    );
    const id = await ask(a, { action: "add_event", newKind: "out", newAt: vn(d, "17:00") });
    const r = await withTx((tx) => decideAdjustment(tx, hr, id, "approve"));
    assert.equal(r.newExportVersion, 2);
    assert.match((await getExport(db.app, hr, p)).content, /,2024-03-04,ok,540,0,0,\r\n/);
  });

  test("S-AT-30: giờ ra vắt hai ca qua ranh kỳ → phát hành lại cả hai kỳ đã khoá; cần HR", async () => {
    const a = await employee();
    await assign(a, "2024-09-30", "DEM");
    await assign(a, "2024-10-01", "SOM");
    await ev(a, "in", vn("2024-09-30", "22:00"));
    const sep = await hrClosed("2024-09-01", "2024-09-30");
    await withTx((tx) => explainException(tx, hr, sep, `line:${a.employeeId}:2024-09-30`, "xử lý sau khoá"));
    await lock(sep);
    const id = await ask(a, { action: "add_event", newKind: "out", newAt: vn("2024-10-01", "14:00") });
    // Kỳ 10 còn mở nhưng thay đổi đụng số của kỳ 9 đã khoá → trưởng nhóm không đủ quyền, không ghi gì.
    await assert.rejects(
      withTx((tx) => decideAdjustment(tx, lead, id, "approve")),
      isCode("FORBIDDEN"),
    );
    assert.deepEqual(await lines(a, "2024-10-01"), [["2024-10-01", "absent", null]]);
    const oct = await hrClosed("2024-10-01", "2024-10-31");
    await withTx((tx) => explainException(tx, hr, oct, `adjustment:${id}`, "xử lý sau khoá"));
    await lock(oct);
    const r = await withTx((tx) => decideAdjustment(tx, hr, id, "approve"));
    assert.equal(r.newExportVersion, 2);
    const s = await getExport(db.app, hr, sep);
    const o = await getExport(db.app, hr, oct);
    assert.deepEqual([s.version, o.version], [2, 2]);
    assert.match(s.content, /,2024-09-30,ok,480,0,0,\r\n/);
    assert.match(o.content, /,2024-10-01,ok,480,0,0,\r\n/);
  });

  test("AUD-SEC-016: vân tay lưu DB không phải SHA-256 trần của toạ độ; dòng cũ vẫn nhận ra bản gửi lại", async () => {
    const a = await employee();
    const at = vn("2026-08-10", "08:00");
    const input = (lat: number): EventInput => ({
      idempotencyKey: `geo-key-${a.employeeId}`,
      kind: "in",
      deviceTime: at,
      source: "gps",
      geo: { lat, lng: 105.8, accuracyM: 10, capturedAt: at },
    });
    const bare = createHash("sha256")
      .update(
        canonicalJson({
          kind: "in",
          deviceTime: at.toISOString(),
          source: "gps",
          queued: false,
          device: null,
          worksiteId: null,
          qr: null,
          geo: { lat: 21, lng: 105.8, accuracyM: 10, capturedAt: at.toISOString() },
        }),
      )
      .digest("hex");
    const first = await recordEvent(db.app, who(a), input(21), at);
    const stored = await db.admin.query("SELECT request_hash FROM attendance_event WHERE id = $1", [
      first.eventId,
    ]);
    assert.match(stored.rows[0].request_hash, /^[0-9a-f]{64}$/);
    assert.notEqual(stored.rows[0].request_hash, bare);
    assert.equal((await recordEvent(db.app, who(a), input(21), at)).replayed, true);
    await assert.rejects(recordEvent(db.app, who(a), input(22), at), isCode("IDEMPOTENCY_CONFLICT"));
    // Dòng ghi bởi bản trước (hash trần): hàng chờ ngoại tuyến gửi lại không được nhận 409 giả.
    const old = await employee();
    await db.admin.query(
      `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, status)
       VALUES ($1, $2, $3, $4, 'in', $5, 'gps', 'accepted')`,
      [org.companyId, old.employeeId, input(21).idempotencyKey, bare, at],
    );
    assert.equal((await recordEvent(db.app, who(old), input(21), at)).replayed, true);
    await assert.rejects(recordEvent(db.app, who(old), input(22), at), isCode("IDEMPOTENCY_CONFLICT"));
  });
});
