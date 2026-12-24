// Ngày ngoài khoảng dùng được (năm 0000, 9999) ở mọi route nhận ngày: PostgreSQL không có năm 0000 và cộng ngày quanh năm 9999 ra
// chuỗi không đọc được, nên phải là lỗi nhập 400 chứ không phải 500. Giờ chấm công lệch nhưng trong khoảng có luật riêng (needs_review). 401/CSRF: tests/http/authz-matrix.test.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { postEvent } from "../../lib/attendance/routes.ts";
import { postPeriod } from "../../lib/attendance/period-routes.ts";
import { postAdjustment, postLeave, postOt } from "../../lib/attendance/request-routes.ts";
import { getShifts, postShifts, postShiftsRemove } from "../../lib/attendance/shift-routes.ts";
import { dateField } from "../../lib/nen/date-field.ts";
import { postSync } from "../../lib/offline/sync-route.ts";
import * as projects from "../../lib/work/project-routes.ts";
import * as time from "../../lib/work/time-routes.ts";
import * as work from "../../lib/work/routes.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { cookieFrom, loginThrough, req, seedCompany, seedUser, setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();
type Handler = (r: Request) => Promise<Response>;

describe("ngày ngoài khoảng → 400, không 500", () => {
  let db: TestDb;
  let cookie: string, csrf: string, me: string;
  let leaveType: string, project: string, shift: string, task: string;

  const post = async (h: Handler, url: string, body: unknown) =>
    (await h(req("POST", url, { cookie, csrf, body }))).status;
  const get = async (h: Handler, url: string) => (await h(req("GET", url, { cookie }))).status;
  const one = async (sql: string, p: unknown[]) => (await db.admin.query(sql, p)).rows[0].id as string;

  before(async () => {
    db = await freshDb();
    const { companyId } = await seedCompany();
    const roles = ["hr", "project_manager", "employee"] as const;
    const u = await seedUser(companyId, {
      grants: roles.map((role) => ({ role, scopeType: role === "employee" ? "self" : "company" })),
    });
    me = u.employeeId!;
    const r = await loginThrough(u.email);
    assert.equal(r.status, 200);
    cookie = cookieFrom(r);
    csrf = (await r.json()).csrf_token;
    leaveType = await one(
      "INSERT INTO leave_type (company_id, code, name, requires_balance) VALUES ($1, 'KL', 'Không lương', false) RETURNING id",
      [companyId],
    );
    shift = await one(
      "INSERT INTO shift_template (company_id, code, name, start_time, end_time) VALUES ($1, 'HC', 'Hành chính', '08:00', '17:00') RETURNING id",
      [companyId],
    );
    project = await one(
      "INSERT INTO project (company_id, code, name, manager_employee_id) VALUES ($1, 'DA', 'Dự án', $2) RETURNING id",
      [companyId, me],
    );
    await db.admin.query(
      "INSERT INTO project_member (company_id, project_id, employee_id) VALUES ($1, $2, $3)",
      [companyId, project, me],
    );
    task = await one(
      `INSERT INTO task (company_id, project_id, title, responsible_employee_id, requires_acceptance, created_by_user_id)
       VALUES ($1, $2, 'Việc', $3, false, $4) RETURNING id`,
      [companyId, project, me, u.userId],
    );
  });
  after(() => db.close());

  for (const [from, to] of [
    ["0000-01-01", "0000-01-02"],
    ["0001-01-01", "0001-01-02"],
    ["9999-12-30", "9999-12-31"],
  ] as const) {
    const at = `${from}T08:00:00Z`;
    const cases: Record<string, () => Promise<number>> = {
      "làm thêm": () =>
        post(postOt, "/api/app/ot-requests", {
          business_date: from,
          minutes: 60,
          reason: "x",
          consent: true,
        }),
      "đơn nghỉ": () =>
        post(postLeave, "/api/app/leave-requests", {
          leave_type_id: leaveType,
          start_at: at,
          end_at: `${to}T08:00:00Z`,
          minutes: 60,
        }),
      "sửa công": () =>
        post(postAdjustment, "/api/app/adjustments", {
          action: "add_event",
          new_kind: "in",
          new_at: at,
          reason: "x",
        }),
      "giao ca": () =>
        post(postShifts, "/api/app/attendance/shifts", {
          employee_ids: [me],
          shift_template_id: shift,
          from,
          to,
        }),
      "bỏ ca": () =>
        post(postShiftsRemove, "/api/app/attendance/shifts/remove", {
          employee_ids: [me],
          shift_template_id: shift,
          from,
          to,
        }),
      "xem ca": () => get(getShifts, `/api/app/attendance/shifts?from=${from}&to=${to}`),
      "kỳ công": () => post(postPeriod, "/api/app/periods", { code: "K", start_date: from, end_date: to }),
      "dự án": () =>
        post(projects.postProject, "/api/app/projects", {
          code: `P${from}`,
          name: "Dự án",
          manager_employee_id: me,
          start_date: from,
        }),
      mốc: () =>
        post(projects.postMilestone, `/api/app/projects/${project}/milestones`, {
          name: "Mốc",
          due_date: from,
        }),
      "công việc": () =>
        post(work.postTask, "/api/app/tasks", {
          project_id: project,
          title: "Việc",
          responsible_employee_id: me,
          requires_acceptance: false,
          due_date: from,
        }),
      "giờ dự án": () =>
        post(time.postTimesheet, "/api/app/timesheets", { task_id: task, business_date: from, minutes: 60 }),
      "giải trình": () =>
        post(time.postExplain, "/api/app/timesheets/explain", {
          employee_id: me,
          business_date: from,
          note: "x",
        }),
      "đối chiếu": () => get(time.getReconcile, `/api/app/timesheets/reconcile?from=${from}&to=${to}`),
    };
    for (const [name, run] of Object.entries(cases))
      test(`${name}: ${from}`, async () => assert.equal(await run(), 400));
  }

  // Dòng cuối: chữ ghi năm 9999 nhưng giờ UTC đã sang năm 10000.
  const BAD_TIMES = [
    "0000-06-01T08:00:00Z",
    "1899-12-31T23:59:59Z",
    "2101-01-01T00:00:00Z",
    "9999-12-31T20:00:00Z",
    "9999-12-31T23:30:00-05:00",
  ];
  const event = (device_time: string) => ({ kind: "in", device_time, source: "gps" });

  test("chấm công: giờ thiết bị ngoài khoảng → 400, không ghi sự kiện", async () => {
    for (const at of BAD_TIMES) {
      const r = await postEvent(req("POST", "/api/app/attendance/events", { cookie, csrf, body: event(at) }));
      assert.equal(r.status, 400, at);
      assert.equal((await r.json()).error.code, "VALIDATION", at);
    }
    assert.equal((await db.admin.query("SELECT 1 FROM attendance_event")).rowCount, 0);
  });

  test("đồng bộ: giờ ngoài khoảng → VALIDATION (không thử lại), bản ghi còn lại của lô vẫn nhận; đồng hồ sai trong khoảng vẫn needs_review", async () => {
    const now = new Date().toISOString();
    const items = [...BAD_TIMES, "1970-01-01T00:00:00Z", "2100-12-31T00:00:00Z"].map((at) => ({
      id: randomUUID(),
      kind: "attendance",
      payload: event(at),
      created_at: now,
    }));
    const r = await postSync(req("POST", "/api/app/sync", { cookie, csrf, body: { items } }));
    assert.equal(r.status, 200);
    const { results } = await r.json();
    assert.deepEqual(
      results.map((x: { httpStatus?: number; code?: string; status?: string }) => [
        x.httpStatus ?? null,
        x.code ?? x.status,
      ]),
      [...BAD_TIMES.map(() => [400, "VALIDATION"]), [null, "needs_review"], [null, "needs_review"]],
    );
  });

  test("mỗi ô ngày sai chỉ có một lỗi, nói đúng cách sửa: chữ lạ, bỏ trống, ngoài khoảng", () => {
    const messages = (v: unknown) =>
      dateField("Ngày không hợp lệ")
        .safeParse(v)
        .error?.issues.map((i) => i.message);
    assert.deepEqual(messages("abc"), ["Ngày không hợp lệ"]);
    assert.deepEqual(messages(""), ["Ngày không hợp lệ"]);
    assert.deepEqual(messages(undefined), ["Ngày không hợp lệ"]);
    assert.deepEqual(messages("0000-01-01"), ["Ngày phải từ năm 1900 đến năm 2100"]);
    assert.deepEqual(messages("2101-01-01"), ["Ngày phải từ năm 1900 đến năm 2100"]);
    for (const ok of ["1900-01-01", "2100-12-31"]) assert.equal(messages(ok), undefined);
  });

  test("ngày trong khoảng vẫn nhận", async () => {
    const day = new Date().toISOString().slice(0, 10);
    assert.equal(
      await post(postOt, "/api/app/ot-requests", {
        business_date: day,
        minutes: 60,
        reason: "x",
        consent: true,
      }),
      201,
    );
  });
});
