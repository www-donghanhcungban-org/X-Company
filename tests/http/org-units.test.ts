// Sửa và ngừng dùng chi nhánh, phòng ban, địa điểm (F-001): quyền như lúc tạo, chống ghi đè, còn được dùng thì không ngừng được,
// ngừng dùng đua với phân công và giao ca.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { issueWorksiteQr } from "../../lib/attendance/qr-display.ts";
import { assignShifts } from "../../lib/attendance/shifts.ts";
import { SYSTEM_ACTOR, type ActorContext } from "../../lib/authz/index.ts";
import { loadActor } from "../../lib/authz/load.ts";
import { withTx } from "../../lib/db/index.ts";
import { grantScopeOptions } from "../../lib/identity/users.ts";
import { localDate } from "../../lib/nen/time.ts";
import { branchOptions, departmentOptions, getEmployee, listWorksites } from "../../lib/org/directory.ts";
import {
  assignEmployment,
  createBranch,
  createDepartment,
  createEmployee,
  createWorksite,
  updateDepartment,
  updateWorksite,
} from "../../lib/org/index.ts";
import {
  postAssignment,
  postBranchUpdate,
  postDepartment,
  postDepartmentUpdate,
  postWorksite,
  postWorksiteUpdate,
} from "../../lib/org/routes.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { cookieFrom, loginThrough, req, seedCompany, seedUser, setTestEnv } from "../helpers/fixtures.ts";
import { outcome, queuedOnAudit } from "../helpers/locks.ts";

setTestEnv();
process.env.QR_SIGNING_KEYS = "k1:test-key-0123456789abcdef0123456789abcdef";
interface S {
  cookie: string;
  csrf: string;
  userId: string;
}
type Handler = (r: Request) => Promise<Response>;
const post = (h: Handler, s: S, path: string, body: unknown) =>
  h(req("POST", `/api/app/org/${path}`, { cookie: s.cookie, csrf: s.csrf, body }));
const uniq = () => randomUUID().slice(0, 8);
const codeOf = async (r: Promise<Response>, status: number) => {
  const res = await r;
  const body = (await res.json()) as { code?: string };
  assert.equal(res.status, status, JSON.stringify(body));
  return body.code;
};

describe("sửa, ngừng dùng đơn vị tổ chức", () => {
  let db: TestDb;
  let org: Awaited<ReturnType<typeof seedCompany>>;
  let foreign: Awaited<ReturnType<typeof seedCompany>>;
  let hr: S, hrBranch: S, hrDept: S, emp: S;
  const today = localDate(new Date());

  before(async () => {
    db = await freshDb();
    org = await seedCompany();
    foreign = await seedCompany("Công ty khác");
    const s = async (
      role: "hr" | "employee",
      scopeType: "company" | "branch" | "department" | "self",
      scopeId?: string,
    ) => {
      const u = await seedUser(org.companyId, { grants: [{ role, scopeType, scopeId }] });
      const r = await loginThrough(u.email);
      const b = (await r.json()) as { csrf_token: string };
      return { cookie: cookieFrom(r), csrf: b.csrf_token, userId: u.userId };
    };
    hr = await s("hr", "company");
    hrBranch = await s("hr", "branch", org.branchId);
    hrDept = await s("hr", "department", org.deptId);
    emp = await s("employee", "self");
  });
  after(async () => {
    await db.close();
  });

  const actor = async (s: S): Promise<ActorContext> => (await loadActor(db.app, s.userId))!;
  const sys = <T>(fn: (tx: Parameters<Parameters<typeof withTx>[0]>[0]) => Promise<T>) => withTx(fn);
  const newBranch = () =>
    sys((tx) => createBranch(tx, SYSTEM_ACTOR, org.companyId, { code: uniq(), name: "Chi nhánh thử" }));
  const newDept = (branchId = org.branchId, parentId: string | null = null) =>
    sys((tx) =>
      createDepartment(tx, SYSTEM_ACTOR, org.companyId, {
        code: uniq(),
        name: "Phòng thử",
        branchId,
        parentId,
      }),
    );
  const newSite = (branchId: string | null = org.branchId) =>
    sys((tx) =>
      createWorksite(tx, SYSTEM_ACTOR, org.companyId, {
        code: uniq(),
        name: "Địa điểm thử",
        branchId,
        lat: 21,
        lng: 105,
        radiusM: 100,
      }),
    );
  const newPerson = (departmentId: string) =>
    sys(async (tx) => {
      const code = `K-${uniq()}`;
      const id = await createEmployee(tx, SYSTEM_ACTOR, org.companyId, { code, fullName: code });
      await assignEmployment(tx, SYSTEM_ACTOR, org.companyId, id, { departmentId, validFrom: "2026-01-01" });
      return id;
    });
  const branch = (s: S, id: string, body: object = {}) =>
    post(postBranchUpdate, s, `branches/${id}/update`, {
      name: "Tên mới",
      active: true,
      version: 1,
      ...body,
    });
  const dept = (s: S, id: string, body: object = {}) =>
    post(postDepartmentUpdate, s, `departments/${id}/update`, {
      name: "Tên mới",
      active: true,
      version: 1,
      ...body,
    });
  const site = (s: S, id: string, body: object = {}) =>
    post(postWorksiteUpdate, s, `worksites/${id}/update`, {
      name: "Địa điểm thử",
      active: true,
      version: 1,
      branch_id: org.branchId,
      address: null,
      lat: "21",
      lng: "105",
      radius_m: 100,
      ...body,
    });
  const audits = async (id: string, action: string) =>
    (
      await db.admin.query<{ before: object; after: object; actor_user_id: string }>(
        "SELECT before, after, actor_user_id FROM audit_event WHERE object_id = $1 AND action = $2 ORDER BY seq",
        [id, action],
      )
    ).rows;

  test("S-ID-60 api1-bola api5-bfla POST /api/app/org/branches/[id]/update: chỉ quản lý toàn công ty; công ty khác 404; mã không đổi được", async () => {
    const id = await newBranch();
    for (const s of [emp, hrBranch, hrDept]) await codeOf(branch(s, id), 403);
    await codeOf(branch(hr, foreign.branchId), 404);
    await codeOf(branch(hr, "khong-phai-uuid"), 404);
    await codeOf(branch(hr, id, { code: "MOI" }), 400);
    await codeOf(branch(hr, id, { name: "  " }), 400);
    await codeOf(branch(hr, id), 200);
    assert.deepEqual(await audits(id, "branch.update"), [
      { before: { name: "Chi nhánh thử" }, after: { name: "Tên mới" }, actor_user_id: hr.userId },
    ]);
    await codeOf(branch(hr, id, { version: 2 }), 200);
    assert.equal((await audits(id, "branch.update")).length, 1, "không đổi gì thì không ghi");
  });

  test("S-ID-60 api1-bola api5-bfla POST /api/app/org/departments/[id]/update: quyền tại cha hoặc chi nhánh như lúc tạo", async () => {
    await codeOf(dept(emp, org.subDeptId), 403);
    await codeOf(dept(hrDept, org.deptId), 403);
    await codeOf(dept(hr, foreign.deptId), 404);
    const other = await newDept(await newBranch());
    await codeOf(dept(hrBranch, other), 403);
    const child = await newDept(org.branchId, org.deptId);
    await codeOf(dept(hrDept, child), 200);
    await codeOf(dept(hrBranch, child, { version: 2, name: "Tên khác" }), 200);
    assert.equal((await audits(child, "department.update")).length, 2);
  });

  test("S-ID-60 api1-bola api5-bfla POST /api/app/org/worksites/[id]/update: quyền ở chi nhánh cũ và mới; audit có toạ độ, bán kính trước và sau", async () => {
    const id = await newSite();
    const away = await newBranch();
    await codeOf(site(emp, id), 403);
    await codeOf(site(hrBranch, id, { branch_id: away }), 403);
    await codeOf(site(hrBranch, await newSite(away)), 403);
    await codeOf(site(hrBranch, await newSite(null), { branch_id: org.branchId }), 403);
    await codeOf(site(hr, randomUUID()), 404);
    await codeOf(site(hr, id, { lng: null }), 400);
    await codeOf(site(hr, id, { branch_id: foreign.branchId }), 422);
    await codeOf(site(hrBranch, id, { lat: "21,5", radius_m: 250 }), 200);
    assert.deepEqual(await audits(id, "worksite.update"), [
      {
        before: { lat: 21, radius_m: 100 },
        after: { lat: 21.5, radius_m: 250 },
        actor_user_id: hrBranch.userId,
      },
    ]);
    const all = await listWorksites(db.app, await actor(hr), { limit: 1, offset: 0 }, id);
    assert.deepEqual([all.items[0]!.lat, all.items[0]!.version], [21.5, 2]);
  });

  test("S-ID-61 còn được dùng thì không ngừng được; người đã nghỉ việc không tính", async () => {
    const b = await newBranch();
    const parent = await newDept(b);
    const child = await newDept(b, parent);
    const w = await newSite(b);
    const who = await newPerson(child);
    const off = { active: false, name: "Phòng thử" };
    assert.equal(await codeOf(branch(hr, b, { active: false }), 409), "IN_USE");
    assert.equal(await codeOf(dept(hr, parent, off), 409), "IN_USE");
    assert.equal(await codeOf(dept(hr, child, off), 409), "IN_USE");
    // Đã đóng phân công nhưng ngày đóng còn ở tương lai: người đó vẫn đang ở đây.
    await db.admin.query("UPDATE employment_history SET valid_to = '2099-01-01' WHERE employee_id = $1", [
      who,
    ]);
    assert.equal(await codeOf(dept(hr, child, off), 409), "IN_USE");
    await db.admin.query("UPDATE employee SET terminated_on = $2 WHERE id = $1", [who, today]);
    await codeOf(dept(hr, child, off), 200);
    await codeOf(dept(hr, parent, off), 200);
    assert.equal(await codeOf(branch(hr, b, { active: false }), 409), "IN_USE", "còn địa điểm");
    await codeOf(site(hr, w, { active: false, branch_id: b }), 200);
    await codeOf(branch(hr, b, { active: false }), 200);
    // Dùng lại: phải từ trên xuống.
    assert.equal(await codeOf(dept(hr, child, { active: true, version: 2 }), 422), "INVALID_REFERENCE");
    await codeOf(site(hr, w, { branch_id: b, version: 2 }), 422);
    await codeOf(branch(hr, b, { version: 2 }), 200);
    await codeOf(dept(hr, parent, { version: 2 }), 200);
    await codeOf(dept(hr, child, { version: 2 }), 200);
  });

  const shift = async (worksiteId: string, date: string) => {
    const who = await newPerson(org.deptId);
    const tpl = await db.admin.query<{ id: string }>(
      `INSERT INTO shift_template (company_id, code, name, start_time, end_time) VALUES ($1, $2, 'HC', '08:00', '17:00') RETURNING id`,
      [org.companyId, uniq()],
    );
    const a = await actor(hr);
    return withTx((tx) =>
      assignShifts(tx, a, {
        employeeIds: [who],
        shiftTemplateId: tpl.rows[0]!.id,
        worksiteId,
        from: date,
        to: date,
      }),
    );
  };

  test("S-ID-61 địa điểm còn ca hôm nay hoặc sau này thì không ngừng được; ca đã qua không tính", async () => {
    const id = await newSite();
    await shift(id, today);
    assert.equal(await codeOf(site(hr, id, { active: false }), 409), "IN_USE");
    await db.admin.query("UPDATE shift_assignment SET business_date = $2::date - 1 WHERE worksite_id = $1", [
      id,
      today,
    ]);
    await codeOf(site(hr, id, { active: false }), 200);
  });

  test("S-ID-61 ca đêm hôm trước còn chấm ra được thì chưa ngừng địa điểm; hết giờ nhận chấm công thì ngừng được", async () => {
    const id = await newSite();
    const who = await newPerson(org.deptId);
    const tpl = await db.admin.query<{ id: string }>(
      `INSERT INTO shift_template (company_id, code, name, start_time, end_time, late_grace_minutes)
       VALUES ($1, $2, 'Đêm', '22:00', '06:00', 30) RETURNING id`,
      [org.companyId, uniq()],
    );
    await db.admin.query(
      `INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id, worksite_id)
       VALUES ($1, $2, '2026-03-10', $3, $4)`,
      [org.companyId, who, tpl.rows[0]!.id, id],
    );
    const next = {
      name: "Địa điểm thử",
      active: false,
      branch_id: org.branchId,
      address: null,
      lat: 21,
      lng: 105,
      radius_m: 100,
    };
    const retire = (at: string) =>
      withTx((tx) =>
        updateWorksite(
          tx,
          SYSTEM_ACTOR,
          org.companyId,
          id,
          1,
          next,
          () => Promise.resolve(),
          new Date(`2026-03-11T${at}:00+07:00`),
        ),
      );
    for (const at of ["01:30", "06:00", "06:30"]) await assert.rejects(retire(at), { code: "IN_USE" }, at);
    await retire("06:31");
  });

  test("S-ID-62 đơn vị ngừng dùng: ẩn khỏi ô chọn, không nhận thêm gì, không phát QR, lịch sử còn tên", async () => {
    const b = await newBranch();
    const d = await newDept();
    const w = await newSite();
    const who = await newPerson(d);
    const a = await actor(hr);
    const { rows } = await db.admin.query<{ id: string }>(
      "SELECT id FROM employment_history WHERE employee_id = $1",
      [who],
    );
    const assign = (department_id: string, current_id: string, valid_from: string) =>
      post(postAssignment, hr, `employees/${who}/assignments`, {
        department_id,
        current_id,
        valid_from,
        title: null,
        manager_code: null,
      });
    const moved = await assign(org.deptId, rows[0]!.id, "2026-02-01");
    assert.equal(moved.status, 201);
    const current = ((await moved.json()) as { id: string }).id;
    const has = async () => [
      (await branchOptions(db.app, a)).some((x) => x.id === b),
      (await departmentOptions(db.app, a, "employee.manage")).some((x) => x.id === d),
    ];
    assert.deepEqual(await has(), [true, true]);
    assert.ok((await issueWorksiteQr(db.app, a, w)).token !== "");
    await codeOf(branch(hr, b, { active: false }), 200);
    await codeOf(dept(hr, d, { active: false }), 200);
    await codeOf(site(hr, w, { active: false }), 200);
    assert.deepEqual(await has(), [false, false]);
    const sysadmin = await seedUser(org.companyId, { grants: [{ role: "sysadmin", scopeType: "company" }] });
    const scopes = await grantScopeOptions(db.app, (await loadActor(db.app, sysadmin.userId))!);
    assert.ok(!scopes.some((x) => x.value === `branch:${b}` || x.value === `department:${d}`));

    assert.equal(await codeOf(assign(d, current, "2026-03-01"), 422), "INVALID_REFERENCE");
    const unit = { code: uniq(), name: "Mới" };
    await codeOf(post(postDepartment, hr, "departments", { ...unit, branch_id: b }), 422);
    await codeOf(post(postDepartment, hr, "departments", { ...unit, parent_id: d }), 422);
    await codeOf(post(postWorksite, hr, "worksites", { ...unit, branch_id: b }), 422);
    await assert.rejects(issueWorksiteQr(db.app, a, w), { status: 404 });
    await assert.rejects(shift(w, today), { status: 422 });
    const e = (await getEmployee(db.app, a, who))!;
    assert.ok(
      e.history.some((h) => h.department_name === "Tên mới"),
      "lịch sử còn tên phòng ban cũ",
    );
  });

  test("S-ID-63 hai người cùng sửa: người sau 409", async () => {
    const id = await newSite();
    const rs = await Promise.all([site(hr, id, { radius_m: 200 }), site(hrBranch, id, { radius_m: 300 })]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
    const b = await newBranch();
    await codeOf(branch(hr, b), 200);
    assert.equal(await codeOf(branch(hr, b, { name: "Bản cũ" }), 409), "VERSION_CONFLICT");
  });

  for (const first of ["ngừng", "gắn"] as const) {
    test(`S-ID-63 ngừng phòng ban × phân công vào đó (${first} trước): đúng một bên xong`, async () => {
      const d = await newDept();
      const who = await sys((tx) =>
        createEmployee(tx, SYSTEM_ACTOR, org.companyId, { code: uniq(), fullName: "Người mới" }),
      );
      const retire = () =>
        withTx((tx) =>
          updateDepartment(tx, SYSTEM_ACTOR, org.companyId, d, 1, { name: "Phòng thử", active: false }),
        ).then(() => "ok");
      const place = () =>
        withTx((tx) =>
          assignEmployment(tx, SYSTEM_ACTOR, org.companyId, who, {
            departmentId: d,
            validFrom: "2026-01-01",
          }),
        ).then(() => "ok");
      const order = first === "ngừng" ? ([retire, place] as const) : ([place, retire] as const);
      const rs = await queuedOnAudit(db, org.companyId, ...order);
      assert.deepEqual(rs.map(outcome), ["ok", first === "ngừng" ? "INVALID_REFERENCE" : "IN_USE"]);
    });

    test(`S-ID-63 ngừng địa điểm × giao ca ở đó (${first} trước): đúng một bên xong`, async () => {
      const w = await newSite();
      const next = {
        name: "Địa điểm thử",
        active: false,
        branch_id: org.branchId,
        address: null,
        lat: 21,
        lng: 105,
        radius_m: 100,
      };
      const retire = () =>
        withTx((tx) =>
          updateWorksite(tx, SYSTEM_ACTOR, org.companyId, w, 1, next, () => Promise.resolve()),
        ).then(() => "ok");
      const who = await newPerson(org.deptId);
      const tpl = await db.admin.query<{ id: string }>(
        `INSERT INTO shift_template (company_id, code, name, start_time, end_time) VALUES ($1, $2, 'HC', '08:00', '17:00') RETURNING id`,
        [org.companyId, uniq()],
      );
      const a = await actor(hr);
      const place = () =>
        withTx((tx) =>
          assignShifts(tx, a, {
            employeeIds: [who],
            shiftTemplateId: tpl.rows[0]!.id,
            worksiteId: w,
            from: today,
            to: today,
          }),
        ).then(() => "ok");
      const order = first === "ngừng" ? ([retire, place] as const) : ([place, retire] as const);
      const rs = await queuedOnAudit(db, org.companyId, ...order);
      const late = outcome(rs[1]);
      assert.equal(outcome(rs[0]), "ok");
      assert.ok(late === "IN_USE" || late === "VALIDATION", String(late));
    });
  }
});
