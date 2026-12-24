// Ca làm việc, loại nghỉ, sổ phép, đơn của tôi (F-004, F-005; SPEC-attendance S-AT-31…36) qua route thật, Postgres thật.
// 401 và CSRF của mọi route này do ma trận tự động ở authz-matrix.test.ts phủ; tên test tĩnh mang tag cho `npm run check:authz`.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { POST as postLeaveRequest } from "../../app/api/app/leave-requests/route.ts";
import { POST as decide } from "../../app/api/app/approvals/[type]/[id]/[decision]/route.ts";
import { GET as getNotifications } from "../../app/api/app/notifications/route.ts";
import {
  getMyRequests,
  postCancelMyRequest,
  postLeaveLedger,
  postLeaveType,
  postLeaveTypeUpdate,
} from "../../lib/attendance/leave-routes.ts";
import {
  getShifts,
  postShiftRemove,
  postShifts,
  postShiftsRemove,
  postShiftTemplate,
  postShiftTemplateUpdate,
} from "../../lib/attendance/shift-routes.ts";
import { assignShifts, listShiftTemplates, shiftEmployees } from "../../lib/attendance/shifts.ts";
import {
  listBalances,
  listLedger,
  listLeaveTypes,
  postLedgerBatch,
} from "../../lib/attendance/leave-admin.ts";
import { decideLeave } from "../../lib/attendance/leave.ts";
import { addDays } from "../../lib/attendance/compute.ts";
import { computeLines } from "../../lib/attendance/period.ts";
import { localDate } from "../../lib/nen/time.ts";
import { pendingApprovals } from "../../lib/attendance/approvals.ts";
import { loadActor } from "../../lib/authz/load.ts";
import type { ActorContext } from "../../lib/authz/index.ts";
import { withTx } from "../../lib/db/index.ts";
import { assignEmployment } from "../../lib/org/index.ts";
import { defaultRegistry, runOnce } from "../../lib/worker/index.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { cookieFrom, loginThrough, req, seedCompany, seedUser, setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();
type Handler = (r: Request) => Promise<Response>;
interface S {
  cookie: string;
  csrf: string;
  employeeId: string;
  userId: string;
}
const PAGE = { limit: 100, offset: 0 };
const SHIFTS = "/api/app/attendance/shifts";
const TEMPLATES = "/api/app/attendance/shift-templates";

describe("ca, loại nghỉ, sổ phép, đơn của tôi", () => {
  let db: TestDb;
  let org: Awaited<ReturnType<typeof seedCompany>>;
  let emp: S, colleague: S, outsider: S, mover: S, lead: S, hr: S, hrOther: S;
  let day: string, night: string, early: string;
  let annual: string, unpaid: string;

  const actor = async (s: S): Promise<ActorContext> => (await loadActor(db.app, s.userId))!;
  const post = async (h: Handler, url: string, s: S, body: unknown = {}) => {
    const r = await h(req("POST", url, { cookie: s.cookie, csrf: s.csrf, body }));
    return { status: r.status, body: await r.json() };
  };
  const get = async (h: Handler, url: string, s: S) => {
    const r = await h(req("GET", url, { cookie: s.cookie }));
    return { status: r.status, body: await r.json() };
  };
  const expectError = (
    r: { status: number; body: { error?: { code: string } } },
    status: number,
    code: string,
  ) => assert.deepEqual([r.status, r.body.error?.code], [status, code], JSON.stringify(r.body));
  const countShifts = async (employeeId: string, from = "2000-01-01", to = "2100-01-01") =>
    Number(
      (
        await db.admin.query(
          "SELECT count(*) AS n FROM shift_assignment WHERE employee_id = $1 AND business_date BETWEEN $2 AND $3",
          [employeeId, from, to],
        )
      ).rows[0].n,
    );
  const range = (employees: S[], template: string, from: string, to: string, extra: object = {}) => ({
    employee_ids: employees.map((e) => e.employeeId),
    shift_template_id: template,
    from,
    to,
    ...extra,
  });
  const audits = async (action: string) =>
    Number(
      (await db.admin.query("SELECT count(*) AS n FROM audit_event WHERE action = $1", [action])).rows[0].n,
    );
  const template = async (code: string, start: string, end: string, extra: object = {}) => {
    const r = await post(postShiftTemplate, TEMPLATES, hr, {
      code,
      name: `Ca ${code}`,
      start_time: start,
      end_time: end,
      break_minutes: 0,
      early_grace_minutes: 60,
      late_grace_minutes: 60,
      ...extra,
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as string;
  };

  before(async () => {
    db = await freshDb();
    org = await seedCompany();
    const org2 = await seedCompany("Công ty khác");
    const self = { grants: [{ role: "employee" as const, scopeType: "self" as const }] };
    const mk = async (companyId: string, opts: Parameters<typeof seedUser>[1], dept?: string): Promise<S> => {
      const u = await seedUser(companyId, opts);
      if (dept)
        await withTx((tx) =>
          assignEmployment(tx, { userId: null }, companyId, u.employeeId!, {
            departmentId: dept,
            validFrom: "2026-01-01",
          }),
        );
      const r = await loginThrough(u.email);
      assert.equal(r.status, 200);
      return {
        cookie: cookieFrom(r),
        csrf: (await r.json()).csrf_token,
        employeeId: u.employeeId!,
        userId: u.userId,
      };
    };
    emp = await mk(org.companyId, self, org.subDeptId);
    colleague = await mk(org.companyId, self, org.deptId);
    outsider = await mk(org.companyId, self, org.otherDeptId);
    mover = await mk(org.companyId, self, org.deptId);
    lead = await mk(
      org.companyId,
      { grants: [{ role: "team_lead", scopeType: "department", scopeId: org.deptId }, ...self.grants] },
      org.deptId,
    );
    hr = await mk(
      org.companyId,
      { grants: [{ role: "hr", scopeType: "company" }, ...self.grants] },
      org.otherDeptId,
    );
    hrOther = await mk(org2.companyId, { grants: [{ role: "hr", scopeType: "company" }] }, org2.deptId);
    await withTx((tx) =>
      assignEmployment(tx, { userId: null }, org.companyId, mover.employeeId, {
        departmentId: org.otherDeptId,
        validFrom: "2026-11-04",
      }),
    );
    day = await template("NGAY", "08:00", "17:00", { break_minutes: 60 });
    night = await template("DEM", "22:00", "06:00");
    early = await template("SOM", "05:00", "13:00");
    const type = async (code: string, name: string, balance: boolean) =>
      (
        await post(postLeaveType, "/api/app/leave-types", hr, {
          code,
          name,
          paid: balance,
          requires_balance: balance,
        })
      ).body.id as string;
    annual = await type("PN", "Phép năm", true);
    unpaid = await type("KL", "Không lương", false);
    await db.admin.query(
      `INSERT INTO attendance_period (company_id, code, start_date, end_date, status, locked_at)
       VALUES ($1, '2026-09', '2026-09-01', '2026-09-30', 'locked', now())`,
      [org.companyId],
    );
  });
  after(async () => {
    await db.close();
  });

  describe("mẫu ca", () => {
    test("api5-bfla POST /api/app/attendance/shift-templates POST /api/app/attendance/shift-templates/[id] — nhân viên, trưởng nhóm, HR công ty khác không sửa được danh mục", async () => {
      const body = {
        code: "X",
        name: "X",
        start_time: "08:00",
        end_time: "17:00",
        break_minutes: 0,
        early_grace_minutes: 0,
        late_grace_minutes: 0,
      };
      for (const s of [emp, lead]) {
        expectError(await post(postShiftTemplate, TEMPLATES, s, body), 403, "FORBIDDEN");
        expectError(
          await post(postShiftTemplateUpdate, `${TEMPLATES}/${day}`, s, { version: 1, name: "Đổi" }),
          403,
          "FORBIDDEN",
        );
      }
      expectError(
        await post(postShiftTemplateUpdate, `${TEMPLATES}/${day}`, hrOther, { version: 1, name: "Đổi" }),
        404,
        "NOT_FOUND",
      );
    });

    test("mã trùng → 409; giờ trùng, nghỉ dài hơn ca → 422; sai định dạng → 400", async () => {
      const base = {
        code: "ngay",
        name: "Trùng",
        start_time: "08:00",
        end_time: "17:00",
        break_minutes: 0,
        early_grace_minutes: 0,
        late_grace_minutes: 0,
      };
      expectError(await post(postShiftTemplate, TEMPLATES, hr, base), 409, "DUPLICATE");
      const bad = async (patch: object) =>
        (await post(postShiftTemplate, TEMPLATES, hr, { ...base, code: "MOI", ...patch })).status;
      assert.equal(await bad({ end_time: "08:00" }), 422);
      assert.equal(await bad({ end_time: "09:00", break_minutes: 60 }), 422);
      assert.equal(await bad({ start_time: "25:00" }), 400);
      assert.equal(await bad({ code: "có dấu" }), 400);
    });

    test("sửa theo phiên bản: phiên bản cũ → 409; đã giao thì không đổi giờ, vẫn đổi tên và ngừng dùng", async () => {
      const id = await template("SUA", "09:00", "10:00");
      const url = `${TEMPLATES}/${id}`;
      const ok = await post(postShiftTemplateUpdate, url, hr, { version: 1, end_time: "11:00" });
      assert.deepEqual([ok.status, ok.body.version], [200, 2]);
      expectError(
        await post(postShiftTemplateUpdate, url, hr, { version: 1, name: "Ghi đè" }),
        409,
        "VERSION_CONFLICT",
      );
      assert.equal(
        (await post(postShifts, SHIFTS, hr, range([outsider], id, "2026-12-01", "2026-12-01"))).status,
        201,
      );
      expectError(
        await post(postShiftTemplateUpdate, url, hr, { version: 2, end_time: "12:00" }),
        409,
        "SHIFT_TEMPLATE_IN_USE",
      );
      const off = await post(postShiftTemplateUpdate, url, hr, { version: 2, name: "Ca cũ", active: false });
      assert.deepEqual([off.status, off.body.version], [200, 3]);
      const h = await actor(hr);
      const all = (await listShiftTemplates(db.app, h, PAGE)).items.find((x) => x.id === id)!;
      assert.deepEqual([all.name, all.active, all.endTime, all.inUse], ["Ca cũ", false, "11:00", true]);
      assert.ok(!(await listShiftTemplates(db.app, h, PAGE, true)).items.some((x) => x.id === id));
      assert.equal(
        (await post(postShifts, SHIFTS, hr, range([outsider], id, "2026-12-02", "2026-12-02"))).status,
        422,
        "mẫu ngừng dùng không giao được",
      );
      assert.equal(await audits("shift_template.update"), 2);
    });
  });

  describe("giao và bỏ ca", () => {
    test("S-AT-31 trưởng nhóm giao ca nhiều ngày cho phòng mình (cả phòng con); gửi lại thì bỏ qua ca đã có", async () => {
      // 02/11/2026 là Thứ Hai: chọn Hai–Sáu trong một tuần → 5 ngày × 2 người.
      const body = range([emp, colleague], day, "2026-11-02", "2026-11-08", {
        weekdays: ["1", "2", "3", "4", "5"],
      });
      const r = await post(postShifts, SHIFTS, lead, body);
      assert.deepEqual([r.status, r.body.created, r.body.skipped], [201, 10, 0]);
      assert.equal(await countShifts(emp.employeeId, "2026-11-07", "2026-11-08"), 0, "không giao cuối tuần");
      const again = await post(postShifts, SHIFTS, lead, body);
      assert.deepEqual([again.body.created, again.body.skipped], [0, 10]);
    });

    test("S-AT-31 api1-bola api5-bfla POST /api/app/attendance/shifts — nhân viên → 403; người ngoài phòng, chuyển phòng giữa khoảng → 403 và không tạo ca nào; công ty khác → 404", async () => {
      const n = await countShifts(emp.employeeId);
      expectError(
        await post(postShifts, SHIFTS, emp, range([emp], day, "2026-11-16", "2026-11-16")),
        403,
        "FORBIDDEN",
      );
      expectError(
        await post(postShifts, SHIFTS, lead, range([emp, outsider], day, "2026-11-16", "2026-11-16")),
        403,
        "FORBIDDEN",
      );
      expectError(
        await post(postShifts, SHIFTS, lead, range([mover], day, "2026-11-02", "2026-11-05")),
        403,
        "FORBIDDEN",
      );
      expectError(
        await post(postShifts, SHIFTS, hr, range([hrOther], day, "2026-11-16", "2026-11-16")),
        404,
        "NOT_FOUND",
      );
      assert.deepEqual([await countShifts(emp.employeeId), await countShifts(mover.employeeId)], [n, 0]);
      // Hai ngày mover còn ở phòng của trưởng nhóm thì giao được.
      assert.equal(
        (await post(postShifts, SHIFTS, lead, range([mover], day, "2026-11-02", "2026-11-03"))).status,
        201,
      );
    });

    test("khoảng ngày ngược, quá dài, không có thứ khớp → 422; thiếu nhân viên → 400; ngoài thời gian làm việc → 422", async () => {
      const send = async (body: object) => (await post(postShifts, SHIFTS, hr, body)).status;
      assert.equal(await send(range([emp], day, "2026-11-10", "2026-11-09")), 422);
      assert.equal(await send(range([emp], day, "2026-10-01", "2026-12-02")), 422);
      assert.equal(await send(range([emp], day, "2026-11-09", "2026-11-09", { weekdays: ["7"] })), 422);
      assert.equal(await send(range([], day, "2026-11-09", "2026-11-09")), 400);
      assert.equal(await send(range([emp], day, "2026-02-31", "2026-03-01")), 400);
      await db.admin.query("UPDATE employee SET terminated_on = '2026-11-20' WHERE id = $1", [
        mover.employeeId,
      ]);
      assert.equal(await send(range([mover], day, "2026-11-19", "2026-11-19")), 201);
      // Ngày nghỉ việc là ngày đầu tiên không làm: giao ca đúng ngày đó thì không ai chấm được.
      assert.equal(await send(range([mover], day, "2026-11-20", "2026-11-20")), 422);
    });

    test("S-AT-32 kỳ đã khoá: giao, bỏ ca → 409 PERIOD_LOCKED; ca đêm hôm trước chồng giờ ca sáng → 409 SHIFT_OVERLAP", async () => {
      expectError(
        await post(postShifts, SHIFTS, hr, range([emp], day, "2026-09-30", "2026-10-01")),
        409,
        "PERIOD_LOCKED",
      );
      assert.equal(await countShifts(emp.employeeId, "2026-09-30", "2026-10-01"), 0, "không giao dở dang");
      const old = await db.admin.query<{ id: string }>(
        `INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id)
         VALUES ($1, $2, '2026-09-10', $3) RETURNING id`,
        [org.companyId, emp.employeeId, day],
      );
      expectError(
        await post(postShiftRemove, `${SHIFTS}/${old.rows[0]!.id}/remove`, hr),
        409,
        "PERIOD_LOCKED",
      );
      expectError(
        await post(postShiftsRemove, `${SHIFTS}/remove`, hr, range([emp], day, "2026-09-10", "2026-09-10")),
        409,
        "PERIOD_LOCKED",
      );

      assert.equal(
        (await post(postShifts, SHIFTS, hr, range([outsider], night, "2026-11-10", "2026-11-10"))).status,
        201,
      );
      // 22:00 ngày 10 → 06:00 ngày 11, đè ca 05:00–13:00 ngày 11; ca 08:00 ngày 11 thì không.
      expectError(
        await post(postShifts, SHIFTS, hr, range([outsider], early, "2026-11-11", "2026-11-11")),
        409,
        "SHIFT_OVERLAP",
      );
      assert.equal(
        (await post(postShifts, SHIFTS, hr, range([outsider], day, "2026-11-11", "2026-11-11"))).status,
        201,
      );
    });

    const event = (employeeId: string, at: string, assignmentId: string | null, kind = "in") =>
      db.admin.query(
        `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, status, shift_assignment_id)
         VALUES ($1, $2, $3, 'h', $6, $4, 'kiosk', 'accepted', $5)`,
        [org.companyId, employeeId, randomUUID(), at, assignmentId, kind],
      );
    const shiftId = async (employeeId: string, date: string) =>
      (
        await db.admin.query<{ id: string }>(
          "SELECT id FROM shift_assignment WHERE employee_id = $1 AND business_date = $2",
          [employeeId, date],
        )
      ).rows[0]!.id;

    test("S-AT-33 ca đã có sự kiện công (gắn ca hoặc chấm trước khi giao) → 409 SHIFT_HAS_EVENTS, bỏ hàng loạt không bỏ ca nào", async () => {
      const mon = await shiftId(emp.employeeId, "2026-11-02");
      await event(emp.employeeId, "2026-11-02T01:00:00Z", mon);
      expectError(await post(postShiftRemove, `${SHIFTS}/${mon}/remove`, lead), 409, "SHIFT_HAS_EVENTS");
      // Thứ Ba: sự kiện chưa gắn ca nhưng nằm trong cửa sổ của ca (07:30 giờ VN).
      await event(emp.employeeId, "2026-11-03T00:30:00Z", null);
      const tue = await shiftId(emp.employeeId, "2026-11-03");
      expectError(await post(postShiftRemove, `${SHIFTS}/${tue}/remove`, lead), 409, "SHIFT_HAS_EVENTS");
      expectError(
        await post(postShiftsRemove, `${SHIFTS}/remove`, lead, range([emp], day, "2026-11-02", "2026-11-06")),
        409,
        "SHIFT_HAS_EVENTS",
      );
      assert.equal(await countShifts(emp.employeeId, "2026-11-02", "2026-11-06"), 5);
      const r = await post(
        postShiftsRemove,
        `${SHIFTS}/remove`,
        lead,
        range([emp], day, "2026-11-05", "2026-11-06"),
      );
      assert.deepEqual([r.status, r.body], [200, { removed: 2 }]);
      const wed = await shiftId(emp.employeeId, "2026-11-04");
      assert.equal((await post(postShiftRemove, `${SHIFTS}/${wed}/remove`, lead)).status, 200);
      expectError(await post(postShiftRemove, `${SHIFTS}/${wed}/remove`, lead), 404, "NOT_FOUND");
      assert.equal(await audits("shift.unassign"), 2);
    });

    test("S-AT-33 ca giữa của cặp vào–ra vắt ba ca, không có sự kiện gắn riêng → 409 SHIFT_HAS_EVENTS, giờ công giữ nguyên", async () => {
      const date = "2026-10-06";
      const ids: string[] = [];
      for (const [code, from, to] of [
        ["BA1", "08:00", "12:00"],
        ["BA2", "13:00", "17:00"],
        ["BA3", "18:00", "22:00"],
      ] as const) {
        const id = await template(code, from, to, { late_grace_minutes: 240 });
        assert.equal((await post(postShifts, SHIFTS, lead, range([emp], id, date, date))).status, 201);
        ids.push(id);
      }
      const asg = await db.admin.query<{ id: string; shift_template_id: string }>(
        "SELECT id, shift_template_id FROM shift_assignment WHERE employee_id = $1 AND business_date = $2",
        [emp.employeeId, date],
      );
      const idOf = (tpl: string) => asg.rows.find((r) => r.shift_template_id === tpl)!.id;
      await event(emp.employeeId, "2026-10-06T01:00:00Z", idOf(ids[0]!));
      await event(emp.employeeId, "2026-10-06T15:00:00Z", idOf(ids[2]!), "out");
      const minutes = async () =>
        (await computeLines(db.app, org.companyId, date, date, emp.employeeId)).map((l) => l.presentMinutes);
      const before = await minutes();
      assert.equal(
        before.reduce<number>((s, m) => s + (m ?? 0), 0),
        840,
      );
      expectError(
        await post(postShiftRemove, `${SHIFTS}/${idOf(ids[1]!)}/remove`, lead),
        409,
        "SHIFT_HAS_EVENTS",
      );
      expectError(
        await post(postShiftsRemove, `${SHIFTS}/remove`, lead, range([emp, colleague], ids[1]!, date, date)),
        409,
        "SHIFT_HAS_EVENTS",
      );
      assert.deepEqual(await minutes(), before);
    });

    test("S-AT-33 trưởng nhóm tự bỏ, tự giao ca hôm nay hoặc đã qua của mình → 409 SELF_APPROVAL, dòng vắng còn; ca ngày mai thì được; người khác bỏ được", async () => {
      const today = localDate(new Date());
      const past = addDays(today, -1);
      const next = addDays(today, 1);
      assert.equal((await post(postShifts, SHIFTS, hr, range([lead], day, past, next))).status, 201);
      const remove = (s: S, from: string, to: string) =>
        post(postShiftsRemove, `${SHIFTS}/remove`, s, range([lead], day, from, to));
      const id = await shiftId(lead.employeeId, past);
      expectError(await post(postShiftRemove, `${SHIFTS}/${id}/remove`, lead), 409, "SELF_APPROVAL");
      expectError(await remove(lead, past, next), 409, "SELF_APPROVAL");
      expectError(await remove(lead, today, today), 409, "SELF_APPROVAL");
      const lines = await computeLines(db.app, org.companyId, past, past, lead.employeeId);
      assert.deepEqual(
        lines.map((l) => l.status),
        ["absent"],
      );
      assert.deepEqual((await remove(lead, next, next)).body, { removed: 1 });
      const own = (from: string, to: string) =>
        post(postShifts, SHIFTS, lead, range([lead, emp], day, from, to));
      expectError(await own(past, past), 409, "SELF_APPROVAL");
      // Cùng một người dù mã viết HOA: PostgreSQL so uuid không phân biệt, chuỗi JavaScript thì có.
      const upper = { ...lead, employeeId: lead.employeeId.toUpperCase() };
      expectError(
        await post(postShifts, SHIFTS, lead, range([upper], day, past, past)),
        409,
        "SELF_APPROVAL",
      );
      expectError(
        await post(postShiftsRemove, `${SHIFTS}/remove`, lead, range([upper], day, today, today)),
        409,
        "SELF_APPROVAL",
      );
      assert.equal((await own(next, next)).status, 201);
      assert.deepEqual((await remove(hr, past, today)).body, { removed: 2 });
    });

    test("api1-bola api5-bfla POST /api/app/attendance/shifts/remove POST /api/app/attendance/shifts/[id]/remove — nhân viên, trưởng nhóm phòng khác, công ty khác không bỏ được ca", async () => {
      const id = await shiftId(outsider.employeeId, "2026-11-11");
      const one = `${SHIFTS}/${id}/remove`;
      const body = range([outsider], day, "2026-11-11", "2026-11-11");
      for (const s of [emp, outsider, lead]) {
        expectError(await post(postShiftRemove, one, s), 403, "FORBIDDEN");
        expectError(await post(postShiftsRemove, `${SHIFTS}/remove`, s, body), 403, "FORBIDDEN");
      }
      expectError(await post(postShiftRemove, one, hrOther), 404, "NOT_FOUND");
      expectError(await post(postShiftsRemove, `${SHIFTS}/remove`, hrOther, body), 404, "NOT_FOUND");
      assert.equal(await shiftId(outsider.employeeId, "2026-11-11"), id);
    });

    test("api1-bola GET /api/app/attendance/shifts — nhân viên chỉ thấy ca của mình; trưởng nhóm thấy phòng mình; lọc người ngoài phạm vi → rỗng", async () => {
      const q = `${SHIFTS}?from=2026-11-01&to=2026-11-30`;
      const people = async (s: S, url = q) => {
        const r = await get(getShifts, url, s);
        assert.equal(r.status, 200);
        return new Set((r.body.items as { employee_id: string }[]).map((x) => x.employee_id));
      };
      assert.deepEqual(await people(emp), new Set([emp.employeeId]));
      const seen = await people(lead);
      assert.ok(seen.has(emp.employeeId) && seen.has(colleague.employeeId) && !seen.has(outsider.employeeId));
      assert.ok((await people(hr)).has(outsider.employeeId));
      assert.equal((await people(hrOther)).size, 0);
      assert.equal((await people(emp, `${q}&employee=${colleague.employeeId}`)).size, 0);
      const moved = await get(getShifts, `${q}&employee=${mover.employeeId}`, lead);
      assert.deepEqual(
        moved.body.items.map((x: { business_date: string }) => x.business_date),
        ["2026-11-02", "2026-11-03"],
        "ca sau ngày chuyển phòng không còn trong phạm vi",
      );
      const p1 = await get(getShifts, `${q}&limit=2`, hr);
      assert.deepEqual([p1.body.items.length, p1.body.next_offset], [2, 2]);
      assert.equal((await get(getShifts, `${SHIFTS}?from=2026-11-01`, emp)).status, 400);
    });

    test("hai lần giao đồng thời cùng ca: mỗi ngày đúng một ca, không lỗi", async () => {
      const h = await actor(hr);
      const input = {
        employeeIds: [colleague.employeeId, emp.employeeId],
        shiftTemplateId: day,
        from: "2026-11-23",
        to: "2026-11-25",
      };
      const [a, b] = await Promise.all([
        withTx((tx) => assignShifts(tx, h, input)),
        withTx((tx) =>
          assignShifts(tx, h, { ...input, employeeIds: [emp.employeeId, colleague.employeeId] }),
        ),
      ]);
      assert.equal(a.created + b.created, 6);
      assert.equal(await countShifts(emp.employeeId, "2026-11-23", "2026-11-25"), 3);
    });

    test("danh sách chọn nhân viên theo phạm vi: trưởng nhóm không thấy phòng khác, nhân viên thường không thấy ai", async () => {
      const ids = async (s: S) =>
        (await shiftEmployees(db.app, await actor(s), "2026-11-10", PAGE)).items.map((x) => x.id);
      const l = await ids(lead);
      assert.ok(
        l.includes(emp.employeeId) && !l.includes(outsider.employeeId) && !l.includes(mover.employeeId),
      );
      assert.deepEqual(await ids(emp), []);
      assert.deepEqual((await listShiftTemplates(db.app, await actor(emp), PAGE)).items, []);
    });
  });

  const leave = async (s: S, from: string, to: string, minutes: number, type = unpaid) =>
    post(postLeaveRequest, "/api/app/leave-requests", s, {
      leave_type_id: type,
      start_at: `${from}T08:00:00+07:00`,
      end_at: `${to}T17:00:00+07:00`,
      minutes,
    });
  const mine = async (s: S) =>
    (await get(getMyRequests, "/api/app/me/requests?limit=100", s)).body as {
      items: { type: string; id: string; status: string; decision_note: string | null; minutes: number }[];
      balances: { leave_type_id: string; minutes: number; pending_minutes: number }[];
    };
  const decideAs = (s: S, type: string, id: string, decision: string, note?: string) =>
    post(decide, `/api/app/approvals/${type}/${id}/${decision}`, s, { note });

  describe("loại nghỉ và sổ phép", () => {
    test("api5-bfla POST /api/app/leave-types POST /api/app/leave-types/[id] — chỉ HR của công ty; phiên bản cũ → 409; mã trùng → 409", async () => {
      const body = { code: "OM", name: "Nghỉ ốm", paid: true, requires_balance: false };
      const patch = { version: 1, name: "Đổi", paid: true, requires_balance: false, active: true };
      for (const s of [emp, lead]) {
        expectError(await post(postLeaveType, "/api/app/leave-types", s, body), 403, "FORBIDDEN");
        expectError(
          await post(postLeaveTypeUpdate, `/api/app/leave-types/${unpaid}`, s, patch),
          403,
          "FORBIDDEN",
        );
      }
      expectError(
        await post(postLeaveTypeUpdate, `/api/app/leave-types/${unpaid}`, hrOther, patch),
        404,
        "NOT_FOUND",
      );
      const made = await post(postLeaveType, "/api/app/leave-types", hr, body);
      assert.equal(made.status, 201);
      expectError(
        await post(postLeaveType, "/api/app/leave-types", hr, { ...body, code: "om" }),
        409,
        "DUPLICATE",
      );
      const url = `/api/app/leave-types/${made.body.id}`;
      assert.equal((await post(postLeaveTypeUpdate, url, hr, { ...patch, active: false })).body.version, 2);
      expectError(await post(postLeaveTypeUpdate, url, hr, patch), 409, "VERSION_CONFLICT");
      assert.equal(
        (await leave(emp, "2026-11-16", "2026-11-16", 480, made.body.id)).status,
        422,
        "đã ngừng dùng",
      );
      const active = await listLeaveTypes(db.app, org.companyId, PAGE, true);
      assert.ok(!active.items.some((x) => x.id === made.body.id));
    });

    const ledger = (s: S, who: S[], minutes: number, entry_type = "adjustment", reason = "Kiểm kê phép") =>
      post(postLeaveLedger, "/api/app/leave-ledger", s, {
        employee_ids: who.map((e) => e.employeeId),
        leave_type_id: annual,
        entry_type,
        minutes,
        reason,
      });

    test("S-AT-34 cộng phép cho nhiều người rồi đơn có quản số dư duyệt được; điều chỉnh không làm số dư âm", async () => {
      const req1 = await leave(emp, "2026-11-17", "2026-11-18", 960, annual); // nghỉ hai ngày liền
      assert.equal(req1.status, 201);
      expectError(await decideAs(lead, "leave", req1.body.id, "approve"), 422, "INSUFFICIENT_BALANCE");
      const r = await ledger(hr, [emp, colleague], 1200, "accrual", "Phép năm 2026");
      assert.deepEqual([r.status, r.body], [201, { posted: 2 }]);
      const before = (await mine(emp)).balances.find((b) => b.leave_type_id === annual)!;
      assert.deepEqual([before.minutes, before.pending_minutes], [1200, 960]);
      assert.equal((await decideAs(lead, "leave", req1.body.id, "approve")).status, 200);
      const after = (await mine(emp)).balances.find((b) => b.leave_type_id === annual)!;
      assert.deepEqual([after.minutes, after.pending_minutes], [240, 0]);
      // Một người đủ, một người thiếu → không ghi cho ai.
      expectError(await ledger(hr, [colleague, emp], -300), 422, "INSUFFICIENT_BALANCE");
      const h = await actor(hr);
      const rows = (await listBalances(db.app, h, annual, "2026-11-10", PAGE)).items;
      assert.equal(rows.find((x) => x.employeeId === colleague.employeeId)?.balance, 1200);
      assert.equal((await ledger(hr, [emp], -240)).status, 201);
      const hist = (await listLedger(db.app, h, emp.employeeId, PAGE))!;
      assert.deepEqual(
        hist.items.map((x) => [x.entryType, x.minutes]),
        [
          ["adjustment", -240],
          ["taken", -960],
          ["accrual", 1200],
        ],
      );
    });

    test("S-AT-34 HR trừ phép hàng loạt cùng lúc với duyệt đơn nghỉ: cả hai đều xong, không khoá chéo", async () => {
      const type = (
        await post(postLeaveType, "/api/app/leave-types", hr, {
          code: "KHOA",
          name: "Phép thử khoá",
          paid: true,
          requires_balance: true,
        })
      ).body.id as string;
      const who = [emp, colleague, outsider, lead];
      const employeeIds = who.map((s) => s.employeeId);
      const last = [...employeeIds].sort().at(-1)!;
      const h = await actor(hr);
      const batch = (minutes: number) =>
        withTx((tx) =>
          postLedgerBatch(tx, h, {
            employeeIds,
            leaveTypeId: type,
            entryType: "adjustment",
            minutes,
            reason: "Thử đồng thời",
          }),
        );
      await batch(10_000);
      const rounds = 10;
      for (let i = 0; i < rounds; i++) {
        const { rows } = await db.admin.query<{ id: string }>(
          `INSERT INTO leave_request (company_id, employee_id, leave_type_id, start_at, end_at, minutes, created_by_user_id)
           VALUES ($1, $2, $3, $4::timestamptz, $4::timestamptz + interval '1 hour', 1,
                   (SELECT id FROM app_user WHERE employee_id = $2)) RETURNING id`,
          [org.companyId, last, type, `2027-01-${String(i + 10)}T02:00:00Z`],
        );
        const done = await Promise.allSettled([
          batch(-1),
          batch(-1),
          withTx((tx) => decideLeave(tx, h, rows[0]!.id, "approve")),
        ]);
        assert.deepEqual(
          done.map((r) => (r.status === "rejected" ? String(r.reason) : "ok")),
          ["ok", "ok", "ok"],
          `lượt ${i}`,
        );
      }
      const balance = (await listBalances(db.app, h, type, "2026-11-10", PAGE)).items.find(
        (x) => x.employeeId === last,
      )?.balance;
      assert.equal(balance, 10_000 - 3 * rounds);
    });

    test("S-AT-34 api1-bola api5-bfla POST /api/app/leave-ledger — nhân viên, trưởng nhóm → 403; HR tự cộng cho mình → 409; công ty khác → 404; thiếu lý do, số phút 0 → 400", async () => {
      for (const s of [emp, lead]) expectError(await ledger(s, [emp], 60), 403, "FORBIDDEN");
      expectError(await ledger(hr, [emp, hr], 60), 409, "SELF_APPROVAL");
      const upper = { ...hr, employeeId: hr.employeeId.toUpperCase() };
      expectError(await ledger(hr, [upper], 60), 409, "SELF_APPROVAL");
      const foreign = await ledger(hrOther, [emp], 60);
      assert.ok([403, 404].includes(foreign.status), JSON.stringify(foreign));
      assert.equal((await ledger(hr, [emp], 60, "adjustment", " ")).status, 400);
      assert.equal((await ledger(hr, [emp], 0)).status, 400);
      expectError(await ledger(hr, [emp], -60, "accrual"), 422, "VALIDATION");
      assert.equal((await mine(emp)).balances.find((b) => b.leave_type_id === annual)?.minutes, 0);
      assert.equal(await listLedger(db.app, await actor(lead), emp.employeeId, PAGE), null);
      assert.equal(await listLedger(db.app, await actor(hrOther), emp.employeeId, PAGE), null);
      assert.deepEqual((await listBalances(db.app, await actor(lead), annual, "2026-11-10", PAGE)).items, []);
    });
  });

  describe("đơn của tôi", () => {
    const cancel = (s: S, type: string, id: string) =>
      post(postCancelMyRequest, `/api/app/me/requests/${type}/${id}/cancel`, s);

    test("S-AT-35 huỷ đơn nghỉ, làm thêm, sửa công còn chờ → cancelled và rời hộp duyệt; đơn đã xử lý → 409", async () => {
      const l = (await leave(colleague, "2026-12-07", "2026-12-07", 480)).body.id as string;
      const own = async (sql: string) =>
        (await db.admin.query<{ id: string }>(sql, [org.companyId, colleague.employeeId, colleague.userId]))
          .rows[0]!.id;
      const o = await own(
        `INSERT INTO ot_request (company_id, employee_id, business_date, minutes, reason, created_by_user_id) VALUES ($1, $2, '2026-12-08', 60, 'gấp', $3) RETURNING id`,
      );
      const a = await own(
        `INSERT INTO attendance_adjustment (company_id, employee_id, action, new_kind, new_at, reason, created_by_user_id)
         VALUES ($1, $2, 'add_event', 'out', '2026-11-02T10:00:00Z', 'quên', $3) RETURNING id`,
      );
      const inbox = async () => (await pendingApprovals(db.app, await actor(lead))).map((x) => x.id);
      const before = await inbox();
      for (const id of [l, o, a]) assert.ok(before.includes(id));
      for (const [type, id] of [
        ["leave", l],
        ["ot", o],
        ["adjustment", a],
      ] as const) {
        assert.equal((await cancel(colleague, type, id)).status, 200, type);
        expectError(await cancel(colleague, type, id), 409, "INVALID_STATE");
        expectError(await decideAs(lead, type, id, "approve"), 409, "INVALID_STATE");
        assert.equal((await mine(colleague)).items.find((x) => x.id === id)?.status, "cancelled");
      }
      const left = await inbox();
      for (const id of [l, o, a]) assert.ok(!left.includes(id));
      const done = (await mine(emp)).items.find((x) => x.status === "approved")!;
      expectError(await cancel(emp, "leave", done.id), 409, "INVALID_STATE");
    });

    test("huỷ và duyệt cùng lúc: đúng một bên thắng", async () => {
      const id = (await leave(colleague, "2026-12-14", "2026-12-14", 480)).body.id as string;
      const [c, d] = await Promise.all([
        cancel(colleague, "leave", id),
        decideAs(lead, "leave", id, "approve"),
      ]);
      assert.deepEqual([c.status, d.status].sort(), [200, 409]);
      const status = (await mine(colleague)).items.find((x) => x.id === id)?.status;
      assert.equal(status, c.status === 200 ? "cancelled" : "approved");
    });

    test("S-AT-35 api1-bola GET /api/app/me/requests POST /api/app/me/requests/[type]/[id]/cancel — chỉ đơn của mình; đơn người khác, loại lạ → 404", async () => {
      const id = (await leave(colleague, "2026-12-21", "2026-12-21", 480)).body.id as string;
      for (const s of [emp, lead, hr, hrOther]) {
        expectError(await cancel(s, "leave", id), 404, "NOT_FOUND");
        assert.ok(!(await mine(s)).items.some((x) => x.id === id));
      }
      expectError(await cancel(colleague, "khac", id), 404, "NOT_FOUND");
      expectError(await cancel(colleague, "ot", id), 404, "NOT_FOUND");
      expectError(await cancel(colleague, "leave", "khong-phai-uuid"), 404, "NOT_FOUND");
      assert.equal((await mine(colleague)).items.find((x) => x.id === id)?.status, "pending");
    });

    test("S-AT-36 từ chối và duyệt đơn → đúng chủ đơn nhận một thông báo; lý do xem ở đơn, không nằm trong thông báo", async () => {
      await runOnce({
        registry: defaultRegistry(),
        batchSize: 200,
        now: () => new Date(Date.now() + 3_600_000),
      });
      await db.admin.query("DELETE FROM notification");
      const no = (await leave(emp, "2026-12-28", "2026-12-28", 480)).body.id as string;
      const yes = (await leave(emp, "2026-12-29", "2026-12-29", 480)).body.id as string;
      assert.equal((await decideAs(lead, "leave", no, "reject", "Trùng lịch bàn giao")).status, 200);
      assert.equal((await decideAs(lead, "leave", yes, "approve")).status, 200);
      const run = () =>
        runOnce({ registry: defaultRegistry(), batchSize: 200, now: () => new Date(Date.now() + 3_600_000) });
      const st = await run();
      assert.deepEqual([st.done, st.dead, st.retried], [2, 0, 0]);
      await run();
      const rows = (
        await db.admin.query("SELECT user_id, topic, ref_type, ref_id, code FROM notification ORDER BY topic")
      ).rows;
      const row = (topic: string, ref_id: string) => ({
        user_id: emp.userId,
        topic,
        ref_type: "leave_request",
        ref_id,
        code: null,
      });
      assert.deepEqual(rows, [row("request.approved", yes), row("request.rejected", no)]);
      const api = await get(getNotifications, "/api/app/notifications", emp);
      assert.equal(api.status, 200);
      assert.ok(!JSON.stringify(api.body).includes("Trùng lịch"));
      const items = (await mine(emp)).items;
      assert.equal(items.find((x) => x.id === no)?.decision_note, "Trùng lịch bàn giao");
      assert.equal(items.find((x) => x.id === no)?.status, "rejected");
    });
  });
});
