// API quản lý tổ chức (day-du-1; F-001): chi nhánh, phòng ban (tạo, chuyển), địa điểm, nhân viên, phân công — quyền theo phạm vi,
// chống ghi đè, ca biên. Đọc danh sách ở lib/org/directory.ts kiểm cùng tệp.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { can, scopeFilterOf, type ActorContext } from "../../lib/authz/index.ts";
import { loadActor } from "../../lib/authz/load.ts";
import { withTx } from "../../lib/db/index.ts";
import { SYSTEM_ACTOR } from "../../lib/authz/index.ts";
import {
  getDepartment,
  getEmployee,
  listBranches,
  listDepartments,
  listEmployees,
  listWorksites,
} from "../../lib/org/directory.ts";
import { createBranch, createDepartment, createEmployee } from "../../lib/org/index.ts";
import {
  postAssignment,
  postBranch,
  postDepartment,
  postDepartmentMove,
  postEmployee,
  postWorksite,
} from "../../lib/org/routes.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { cookieFrom, loginThrough, req, seedCompany, seedUser, setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();
interface S {
  cookie: string;
  csrf: string;
  userId: string;
}
type Handler = (r: Request) => Promise<Response>;
const post = (h: Handler, s: S, path: string, body: unknown) =>
  h(req("POST", path, { cookie: s.cookie, csrf: s.csrf, body }));
const codeOf = async (r: Response) => ((await r.json()) as { code: string }).code;
const idOf = async (r: Response) => {
  assert.equal(r.status, 201, await r.clone().text());
  return ((await r.json()) as { id: string }).id;
};
const uniq = () => randomUUID().slice(0, 8);

describe("quản lý tổ chức", () => {
  let db: TestDb;
  let org: Awaited<ReturnType<typeof seedCompany>>;
  let foreign: Awaited<ReturnType<typeof seedCompany>>;
  let sgBranch: string, sgDept: string;
  let hr: S, hrBranch: S, hrDept: S, emp: S;

  before(async () => {
    db = await freshDb();
    org = await seedCompany();
    foreign = await seedCompany("Công ty khác");
    await withTx(async (tx) => {
      sgBranch = await createBranch(tx, SYSTEM_ACTOR, org.companyId, { code: "SG", name: "Sài Gòn" });
      sgDept = await createDepartment(tx, SYSTEM_ACTOR, org.companyId, {
        code: "SG-KD",
        name: "Kinh doanh",
        branchId: sgBranch,
      });
    });
    const s = async (scopeType: "company" | "branch" | "department" | "self", scopeId?: string) => {
      const u = await seedUser(org.companyId, {
        grants: [{ role: scopeType === "self" ? "employee" : "hr", scopeType, scopeId }],
      });
      const r = await loginThrough(u.email);
      const b = (await r.json()) as { csrf_token: string };
      return { cookie: cookieFrom(r), csrf: b.csrf_token, userId: u.userId };
    };
    hr = await s("company");
    hrBranch = await s("branch", org.branchId);
    hrDept = await s("department", org.deptId);
    emp = await s("self");
  });
  after(async () => {
    await db.close();
  });
  const actor = async (s: S): Promise<ActorContext> => (await loadActor(db.app, s.userId))!;

  test("api5-bfla POST /api/app/org/branches: chỉ quản lý toàn công ty; trùng mã 409; thiếu tên báo tiếng Việt", async () => {
    const mk = (s: S, body: object) => post(postBranch, s, "/api/app/org/branches", body);
    for (const s of [emp, hrBranch, hrDept])
      assert.equal((await mk(s, { code: "DN", name: "Đà Nẵng" })).status, 403);
    const id = await idOf(await mk(hr, { code: "DN", name: "  Đà Nẵng " }));
    const { rows } = await db.admin.query("SELECT name FROM branch WHERE id = $1", [id]);
    assert.equal(rows[0].name, "Đà Nẵng");
    assert.equal((await mk(hr, { code: "DN", name: "Khác" })).status, 409);
    const bad = await mk(hr, { code: "X", name: "   " });
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /Vui lòng nhập tên/);
    const audit = await db.admin.query(
      "SELECT actor_user_id FROM audit_event WHERE action = 'branch.create' AND object_id = $1",
      [id],
    );
    assert.equal(audit.rows[0].actor_user_id, hr.userId);
  });

  const dept = (s: S, body: object) =>
    post(postDepartment, s, "/api/app/org/departments", { code: uniq(), name: "Phòng", ...body });

  test("api5-bfla POST /api/app/org/departments: quyền tại cha/chi nhánh; nhân viên 403; chi nhánh lấy theo cha", async () => {
    assert.equal((await dept(emp, { parent_id: org.deptId })).status, 403);
    assert.equal((await dept(hrBranch, { branch_id: sgBranch })).status, 403);
    assert.equal((await dept(hrBranch, { parent_id: sgDept })).status, 403);
    assert.equal((await dept(hrDept, { branch_id: org.branchId })).status, 403);
    const id = await idOf(await dept(hrDept, { parent_id: org.subDeptId }));
    const { rows } = await db.admin.query("SELECT branch_id, parent_id FROM department WHERE id = $1", [id]);
    assert.deepEqual(rows[0], { branch_id: org.branchId, parent_id: org.subDeptId });
    await idOf(await dept(hrBranch, { branch_id: org.branchId }));
    assert.equal((await dept(hr, {})).status, 400);
    const r = await dept(hr, { parent_id: org.deptId, branch_id: sgBranch });
    assert.equal(r.status, 422);
    assert.equal(await codeOf(r), "BRANCH_MISMATCH");
    assert.equal((await dept(hr, { parent_id: foreign.deptId })).status, 422);
    assert.equal((await dept(hr, { branch_id: foreign.branchId })).status, 422);
  });

  const move = (s: S, id: string, parent: string | null, expected: string | null) =>
    post(postDepartmentMove, s, `/api/app/org/departments/${id}/move`, {
      parent_id: parent,
      expected_parent_id: expected,
    });

  test("api5-bfla POST /api/app/org/departments/[id]/move: nhân viên 403; HR phòng ban không đưa ra ngoài phạm vi", async () => {
    const id = await idOf(await dept(hr, { parent_id: org.deptId }));
    assert.equal((await move(emp, id, null, org.deptId)).status, 403);
    assert.equal((await move(hrDept, id, org.otherDeptId, org.deptId)).status, 403);
    assert.equal((await move(hrDept, id, null, org.deptId)).status, 403);
    assert.equal((await move(hrDept, id, org.subDeptId, org.deptId)).status, 200);
  });

  test("api1-bola POST /api/app/org/departments/[id]/move: công ty khác 404, chi nhánh khác 403, cũ 409, khác chi nhánh và chu trình bị chặn", async () => {
    assert.equal((await move(hr, foreign.subDeptId, null, foreign.deptId)).status, 404);
    assert.equal((await move(hrBranch, sgDept, null, null)).status, 403);
    const a = await idOf(await dept(hr, { branch_id: org.branchId }));
    const b = await idOf(await dept(hr, { parent_id: a }));
    const stale = await move(hr, b, null, null);
    assert.equal(stale.status, 409);
    assert.equal(await codeOf(stale), "VERSION_CONFLICT");
    const cross = await move(hr, a, sgDept, null);
    assert.equal(await codeOf(cross), "BRANCH_MISMATCH");
    const cycle = await move(hr, a, b, null);
    assert.ok(cycle.status >= 400 && cycle.status < 500, String(cycle.status));
    assert.equal((await move(hr, b, null, a)).status, 200);
    // Hai lần chuyển ngược nhau song song: đúng một lần thành công, cây không có chu trình.
    const rs = await Promise.all([move(hr, a, b, null), move(hr, b, a, null)]);
    assert.equal(rs.filter((r) => r.status === 200).length, 1);
  });

  test("api5-bfla POST /api/app/org/worksites: phạm vi chi nhánh; toạ độ thập phân; thiếu một toạ độ 400; 0 khác bỏ trống", async () => {
    const mk = (s: S, body: object) =>
      post(postWorksite, s, "/api/app/org/worksites", { code: uniq(), name: "Trụ sở", ...body });
    assert.equal((await mk(emp, { branch_id: org.branchId })).status, 403);
    assert.equal((await mk(hrBranch, {})).status, 403);
    assert.equal((await mk(hrBranch, { branch_id: sgBranch })).status, 403);
    const id = await idOf(
      await mk(hrBranch, { branch_id: org.branchId, lat: "21,0285", lng: "105.8542", radius_m: 150 }),
    );
    const { rows } = await db.admin.query("SELECT lat, lng, radius_m FROM worksite WHERE id = $1", [id]);
    assert.deepEqual([Number(rows[0].lat), Number(rows[0].lng), rows[0].radius_m], [21.0285, 105.8542, 150]);
    await idOf(await mk(hr, { lat: "0", lng: "0" }));
    await idOf(await mk(hr, { lat: null, lng: null, radius_m: null }));
    for (const bad of [
      { lat: "21" },
      { lng: "105" },
      { lat: "91", lng: "0" },
      { lat: "a", lng: "0" },
      { radius_m: 0 },
    ])
      assert.equal((await mk(hr, bad)).status, 400, JSON.stringify(bad));
    assert.equal((await mk(hr, { branch_id: foreign.branchId })).status, 422);
  });

  const newEmployee = (s: S, body: object = {}) =>
    post(postEmployee, s, "/api/app/org/employees", {
      code: uniq(),
      full_name: "Nguyễn Văn Thử",
      hired_on: "2026-03-01",
      department_id: org.deptId,
      ...body,
    });

  test("api5-bfla POST /api/app/org/employees: quyền tại phòng ban nhận; PII không vào audit; hỏng phân công thì không còn hồ sơ", async () => {
    assert.equal((await newEmployee(emp)).status, 403);
    assert.equal((await newEmployee(hrBranch, { department_id: sgDept })).status, 403);
    const id = await idOf(
      await newEmployee(hrDept, { work_email: "thu@x.test", phone: "0900000000", title: "Kỹ sư" }),
    );
    const e = (await getEmployee(db.app, await actor(hr), id))!;
    assert.equal(e.phone, "0900000000");
    assert.equal(e.history.length, 1);
    assert.equal(e.history[0]!.valid_from, "2026-03-01");
    const { rows } = await db.admin.query(
      "SELECT row_to_json(a)::text AS j FROM audit_event a WHERE object_id = $1",
      [id],
    );
    assert.ok(rows.length >= 2);
    for (const r of rows) assert.doesNotMatch(r.j, /0900000000|thu@x\.test|Văn Thử/);
    const n = async () => (await db.admin.query("SELECT count(*)::int AS n FROM employee")).rows[0].n;
    const before = await n();
    assert.equal((await newEmployee(hr, { manager_code: "KHONG-CO" })).status, 422);
    assert.equal((await newEmployee(hr, { department_id: foreign.deptId })).status, 422);
    assert.equal((await newEmployee(hr, { hired_on: "2026-02-30" })).status, 400);
    for (const hired_on of ["0000-01-01", "1899-12-31", "2101-01-01"]) {
      const r = await newEmployee(hr, { hired_on });
      assert.equal(r.status, 400, hired_on);
      assert.match(await r.text(), /từ năm 1900 đến năm 2100/);
    }
    assert.equal(await n(), before);
  });

  const assign = (s: S, id: string, body: object) =>
    post(postAssignment, s, `/api/app/org/employees/${id}/assignments`, {
      department_id: org.subDeptId,
      valid_from: "2026-06-01",
      ...body,
    });
  const openOf = async (id: string) =>
    (
      await db.admin.query<{ id: string }>(
        "SELECT id FROM employment_history WHERE employee_id = $1 AND valid_to IS NULL",
        [id],
      )
    ).rows[0]!.id;

  test("api5-bfla POST /api/app/org/employees/[id]/assignments: cần quyền ở nơi đi và nơi đến", async () => {
    const id = await idOf(await newEmployee(hr));
    const current_id = await openOf(id);
    assert.equal((await assign(emp, id, { current_id })).status, 403);
    assert.equal((await assign(hrBranch, id, { current_id, department_id: sgDept })).status, 403);
    assert.equal((await assign(hr, id, { current_id, valid_from: "0000-01-01" })).status, 400);
    assert.equal((await assign(hrDept, id, { current_id })).status, 201);
  });

  test("phân công: HR chi nhánh không đóng được lịch chuyển tương lai sang chi nhánh khác", async () => {
    const id = await idOf(await newEmployee(hr));
    const toSg = { department_id: sgDept, valid_from: "2099-01-01", current_id: await openOf(id) };
    const planned = await idOf(await assign(hr, id, toSg));
    const back = { department_id: org.deptId, valid_from: "2099-01-02", current_id: planned };
    assert.equal((await assign(hrBranch, id, back)).status, 403);
    assert.equal(await openOf(id), planned, "bản của chi nhánh kia còn nguyên");
    assert.equal((await assign(hr, id, back)).status, 201);
  });

  test("api1-bola POST /api/app/org/employees/[id]/assignments: người ngoài phạm vi 403, công ty khác 404, cũ 409, lùi ngày 422, tự quản lý 422", async () => {
    const theirs = await withTx((tx) =>
      createEmployee(tx, SYSTEM_ACTOR, foreign.companyId, { code: "F1", fullName: "Người khác" }),
    );
    assert.equal((await assign(hr, theirs, { current_id: null })).status, 404);
    const far = await idOf(await newEmployee(hr, { department_id: sgDept }));
    assert.equal((await assign(hrBranch, far, { current_id: await openOf(far) })).status, 403);

    const code = uniq();
    const id = await idOf(await newEmployee(hr, { code }));
    const current_id = await openOf(id);
    assert.equal((await assign(hr, id, { current_id: null })).status, 409);
    assert.equal((await assign(hr, id, { current_id, valid_from: "2026-03-01" })).status, 422);
    assert.equal((await assign(hr, id, { current_id, manager_code: code })).status, 422);
    // Hai người cùng lưu từ một bản đang thấy: đúng một lần thành công.
    const rs = await Promise.all([
      assign(hr, id, { current_id }),
      assign(hrBranch, id, { current_id, valid_from: "2026-07-01" }),
    ]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409]);
    const h = await db.admin.query("SELECT 1 FROM employment_history WHERE employee_id = $1", [id]);
    assert.equal(h.rowCount, 2);
  });

  test("danh sách chỉ trả dòng trong phạm vi, phân trang không trùng/không sót", async () => {
    const page = { limit: 100, offset: 0 };
    const branch = await actor(hrBranch);
    const all = await actor(hr);
    const nobody = await actor(emp);
    const future = await idOf(await newEmployee(hrBranch, { hired_on: "2099-01-01" }));
    const far = await idOf(await newEmployee(hr, { department_id: sgDept }));
    assert.deepEqual(
      (await listBranches(db.app, branch, page)).items.map((b) => b.id),
      [org.branchId],
    );
    const depts = (await listDepartments(db.app, branch, page)).items;
    assert.ok(depts.length > 0 && depts.every((d) => d.branch_id === org.branchId));
    assert.equal(await getDepartment(db.app, branch, sgDept), null);
    assert.equal((await getDepartment(db.app, all, sgDept))?.id, sgDept);
    const mine = (await listEmployees(db.app, branch, page)).items.map((e) => e.id);
    assert.ok(mine.includes(future), "người vào làm sau hôm nay vẫn thuộc phạm vi HR đã tạo");
    assert.equal(mine.includes(far), false);
    assert.equal(await getEmployee(db.app, branch, far), null);
    for (const list of [listBranches, listEmployees, listWorksites])
      assert.equal((await list(db.app, nobody, page)).items.length, 0);

    const whole = (await listEmployees(db.app, all, page)).items.map((e) => e.id);
    const paged: string[] = [];
    for (let offset = 0; ; offset += 3) {
      const p = await listEmployees(db.app, all, { limit: 3, offset });
      paged.push(...p.items.map((e) => e.id));
      if (p.next_offset === null) break;
    }
    assert.deepEqual(paged, whole);
  });

  test("scopeFilterOf quyết định giống can() cho mọi phòng ban", async () => {
    const { rows } = await db.admin.query<{ id: string; branch_id: string; company_id: string }>(
      "SELECT id, branch_id, company_id FROM department",
    );
    for (const s of [hr, hrBranch, hrDept, emp]) {
      const a = await actor(s);
      const f = scopeFilterOf(a, "employee.manage");
      for (const d of rows) {
        const bySql =
          d.company_id === a.companyId &&
          (f.all || f.branchIds.includes(d.branch_id) || f.departmentIds.includes(d.id));
        const res = { companyId: d.company_id, branchId: d.branch_id, departmentId: d.id };
        assert.equal(bySql, can(a, "employee.manage", res));
      }
    }
  });
});
