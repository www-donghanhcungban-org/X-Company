// Quản trị tài khoản (day-du-1, bao-mat-2; SPEC-identity-org S-ID-14..16): tạo với mật khẩu tạm, buộc đổi, đặt lại, vô hiệu,
// cấp/thu hồi vai trò; chống leo quyền; mật khẩu tạm không nằm lại ở log/audit/idempotency.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { grantRole } from "../../lib/authz/grants.ts";
import { SYSTEM_ACTOR } from "../../lib/authz/index.ts";
import { loadActor } from "../../lib/authz/load.ts";
import { withTx } from "../../lib/db/index.ts";
import { loginHandler, logoutHandler, meHandler, mfaHandler } from "../../lib/identity/routes.ts";
import {
  postGrant,
  postGrantRevoke,
  postOwnPassword,
  postUser,
  postUserDisable,
  postUserReset,
} from "../../lib/identity/user-routes.ts";
import { getUser, grantScopeOptions, listUsers } from "../../lib/identity/users.ts";
import { assignEmployment, createBranch, createDepartment, createEmployee } from "../../lib/org/index.ts";
import { postBranch } from "../../lib/org/routes.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import {
  cookieFrom,
  loginThrough,
  nextTotpCode,
  PASSWORD,
  req,
  seedCompany,
  seedUser,
  setTestEnv,
  totpStateOf,
} from "../helpers/fixtures.ts";

setTestEnv();
interface S {
  cookie: string;
  csrf: string;
  email: string;
  userId: string;
}
type Handler = (r: Request) => Promise<Response>;
const NEW_PASSWORD = ["Cau", "moi", "cua", "rieng", "toi", "2026"].join("-"); // mật khẩu giả; ghép lúc chạy để gitleaks không bắt nhầm

async function session(email: string, password = PASSWORD): Promise<S> {
  const r = await loginThrough(email, password);
  assert.equal(r.status, 200);
  const b = (await r.json()) as { csrf_token: string; user_id: string };
  return { cookie: cookieFrom(r), csrf: b.csrf_token, email, userId: b.user_id };
}
const post = (h: Handler, s: S, path: string, body: unknown, idempotencyKey?: string) =>
  h(req("POST", path, { cookie: s.cookie, csrf: s.csrf, body, idempotencyKey }));
const codeOf = async (r: Response) => ((await r.json()) as { code: string }).code;

describe("quản trị tài khoản", () => {
  let db: TestDb;
  let org: Awaited<ReturnType<typeof seedCompany>>;
  let foreign: Awaited<ReturnType<typeof seedCompany>>;
  let otherBranch: string, otherBranchDept: string;
  let sys: S, sys2: S, hr: S, hrBranch: S, emp: S;

  /** Nhân viên có phòng ban, chưa có tài khoản. */
  async function employee(departmentId = org.deptId, companyId = org.companyId): Promise<string> {
    const code = `T-${randomUUID().slice(0, 8)}`;
    await withTx(async (tx) => {
      const id = await createEmployee(tx, SYSTEM_ACTOR, companyId, { code, fullName: `Người ${code}` });
      await assignEmployment(tx, SYSTEM_ACTOR, companyId, id, { departmentId, validFrom: "2026-01-01" });
    });
    return code;
  }
  /** Tài khoản có phòng ban + vai trò, đặt sẵn mật khẩu PASSWORD. */
  async function account(role: Parameters<typeof grantRole>[3]["role"] | null, departmentId = org.deptId) {
    const u = await seedUser(org.companyId, {
      grants: role === null ? [] : [{ role, scopeType: role === "employee" ? "self" : "company" }],
    });
    await withTx((tx) =>
      assignEmployment(tx, SYSTEM_ACTOR, org.companyId, u.employeeId!, {
        departmentId,
        validFrom: "2026-01-01",
      }),
    );
    return u;
  }
  /** Mã TOTP dùng được ngay: xoá bước đã dùng để test không phải chờ 30 giây (chống phát lại có test riêng ở mfa.test). */
  async function totp(s: S): Promise<string | null> {
    await db.admin.query("UPDATE app_user SET totp_last_step_seq = NULL WHERE email = $1", [s.email]);
    const st = await totpStateOf(s.email);
    return st.secret === null ? null : nextTotpCode(st.secret, null);
  }
  const reauth = async (s: S) => ({ current_password: PASSWORD, totp: await totp(s) });
  const reset = async (s: S, id: string, key?: string) =>
    post(postUserReset, s, `/api/app/users/${id}/reset-password`, await reauth(s), key);
  const disable = (s: S, id: string) =>
    post(postUserDisable, s, `/api/app/users/${id}/disable`, { reason: "Nghỉ việc" });
  const row = async (id: string) =>
    (
      await db.admin.query<{
        password_hash: string;
        disabled_at: Date | null;
        must_change_password: boolean;
      }>("SELECT password_hash, disabled_at, must_change_password FROM app_user WHERE id = $1", [id])
    ).rows[0]!;

  before(async () => {
    db = await freshDb();
    org = await seedCompany();
    foreign = await seedCompany("Công ty khác");
    otherBranchDept = await withTx(async (tx) => {
      otherBranch = await createBranch(tx, SYSTEM_ACTOR, org.companyId, { code: "SG", name: "Sài Gòn" });
      return createDepartment(tx, SYSTEM_ACTOR, org.companyId, {
        code: "SG-KD",
        name: "KD",
        branchId: otherBranch,
      });
    });
    const co = (role: "sysadmin" | "hr") =>
      seedUser(org.companyId, { grants: [{ role, scopeType: "company" }] });
    sys = await session((await co("sysadmin")).email);
    sys2 = await session((await co("sysadmin")).email);
    hr = await session((await co("hr")).email);
    hrBranch = await session(
      (
        await seedUser(org.companyId, {
          grants: [{ role: "hr", scopeType: "branch", scopeId: org.branchId }],
        })
      ).email,
    );
    emp = await session((await account("employee")).email);
  });
  after(async () => {
    await db.close();
  });

  test("S-ID-14: tài khoản mới → mật khẩu tạm; còn cờ thì mọi API 403 PASSWORD_CHANGE_REQUIRED, đổi xong dùng bình thường", async () => {
    const res = await post(postUser, hr, "/api/app/users", {
      email: " Moi.Nguoi@X.test ",
      display_name: "Người Mới",
      employee_code: await employee(),
    });
    assert.equal(res.status, 201);
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    const { id, temporary_password: temp } = (await res.json()) as { id: string; temporary_password: string };
    assert.match(temp, /^[2-9b-z]{5}(-[2-9b-z]{5}){3}$/);
    assert.equal((await row(id)).must_change_password, true);
    const grants = await db.admin.query("SELECT 1 FROM role_grant WHERE user_id = $1", [id]);
    assert.equal(grants.rowCount, 0, "tài khoản mới không có vai trò");

    const s = await session("moi.nguoi@x.test", temp);
    for (const r of [
      await meHandler(req("GET", "/api/app/me", { cookie: s.cookie })),
      await post(postBranch, s, "/api/app/org/branches", { code: "X", name: "X" }),
      await post(postUserReset, s, `/api/app/users/${emp.userId}/reset-password`, { current_password: temp }),
    ]) {
      assert.equal(r.status, 403);
      assert.equal(await codeOf(r), "PASSWORD_CHANGE_REQUIRED");
    }

    const bad = await post(postOwnPassword, s, "/api/app/me/password", {
      current_password: "sai-mat-khau-roi",
      new_password: NEW_PASSWORD,
      confirm_password: NEW_PASSWORD,
    });
    assert.equal(bad.status, 403);
    assert.equal(await codeOf(bad), "REAUTH_FAILED");
    assert.equal((await row(id)).must_change_password, true);
    for (const [next, status] of [
      [temp, 422],
      ["ngan", 422],
    ] as const) {
      const r = await post(postOwnPassword, s, "/api/app/me/password", {
        current_password: temp,
        new_password: next,
        confirm_password: next,
      });
      assert.equal(r.status, status, next);
    }

    const other = await session("moi.nguoi@x.test", temp);
    const ok = await post(postOwnPassword, s, "/api/app/me/password", {
      current_password: temp,
      new_password: NEW_PASSWORD,
      confirm_password: NEW_PASSWORD,
    });
    assert.equal(ok.status, 200);
    const fresh = cookieFrom(ok);
    assert.notEqual(fresh, s.cookie);
    assert.equal((await meHandler(req("GET", "/api/app/me", { cookie: fresh }))).status, 200);
    for (const old of [s, other])
      assert.equal((await meHandler(req("GET", "/api/app/me", { cookie: old.cookie }))).status, 401);
    const login = (password: string) =>
      loginHandler(req("POST", "/api/app/auth/login", { body: { email: "moi.nguoi@x.test", password } }));
    assert.equal((await login(temp)).status, 401);
    assert.equal((await login(NEW_PASSWORD)).status, 200);
    const audit = await db.admin.query(
      "SELECT actor_user_id FROM audit_event WHERE action = 'auth.set_password' AND object_id = $1",
      [id],
    );
    assert.deepEqual(
      audit.rows.map((r) => r.actor_user_id),
      [id],
      "tự đổi: actor là chính chủ",
    );
  });

  test("còn mật khẩu tạm vẫn đăng xuất được", async () => {
    const u = await account("employee");
    await db.admin.query("UPDATE app_user SET must_change_password = true WHERE id = $1", [u.userId]);
    const s = await session(u.email);
    const r = await logoutHandler(
      req("POST", "/api/app/auth/logout", { cookie: s.cookie, csrf: s.csrf, body: {} }),
    );
    assert.ok(r.status < 300, String(r.status));
  });

  test("mật khẩu tạm không vào log, audit, idempotency; gửi lại cùng khoá trả null và không tạo thêm", async () => {
    const saved = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = "debug";
    const lines: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    const secrets: string[] = [];
    try {
      const key = randomUUID();
      const body = { email: "lap.lai@x.test", display_name: "Lặp Lại", employee_code: await employee() };
      const first = (await (await post(postUser, hr, "/api/app/users", body, key)).json()) as {
        id: string;
        temporary_password: string;
      };
      const replay = await post(postUser, hr, "/api/app/users", body, key);
      assert.equal(replay.status, 201);
      assert.equal(replay.headers.get("idempotent-replayed"), "true");
      assert.deepEqual(await replay.json(), { id: first.id, temporary_password: null });
      const r = await reset(hr, first.id);
      assert.equal(r.status, 200);
      secrets.push(
        first.temporary_password,
        ((await r.json()) as { temporary_password: string }).temporary_password,
      );
    } finally {
      process.stdout.write = orig;
      if (saved === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = saved;
    }
    assert.notEqual(secrets[0], secrets[1]);
    const logs = lines.join("");
    assert.match(logs, /"auth\.password_changed"/);
    for (const table of ["audit_event", "idempotency_record", "app_user"]) {
      const { rows } = await db.admin.query(`SELECT row_to_json(x)::text AS j FROM ${table} x`);
      for (const s of secrets)
        assert.equal(
          rows.some((r) => String(r.j).includes(s)),
          false,
          table,
        );
    }
    for (const s of secrets) assert.equal(logs.includes(s), false, "log lộ mật khẩu tạm");
  });

  test("api5-bfla POST /api/app/users: nhân viên 403; HR chi nhánh khác 403; tài khoản không hồ sơ chỉ phạm vi công ty", async () => {
    const mk = async (s: S, dept: string | null) =>
      post(postUser, s, "/api/app/users", {
        email: `${randomUUID().slice(0, 8)}@x.test`,
        display_name: "A",
        employee_code: dept === null ? null : await employee(dept),
      });
    assert.equal((await mk(emp, org.deptId)).status, 403);
    assert.equal((await mk(hrBranch, otherBranchDept)).status, 403);
    assert.equal((await mk(hrBranch, null)).status, 403);
    assert.equal((await mk(hrBranch, org.subDeptId)).status, 201);
    assert.equal((await mk(sys, null)).status, 201);
  });

  test("tạo tài khoản: trùng email, trùng nhân viên, đã nghỉ, mã lạ, mã của công ty khác, email sai", async () => {
    const mk = (body: object) =>
      post(postUser, hr, "/api/app/users", { display_name: "B", email: "b1@x.test", ...body });
    const code = await employee();
    assert.equal((await mk({ employee_code: code })).status, 201);
    assert.equal((await mk({ employee_code: code, email: "b2@x.test" })).status, 409);
    assert.equal((await mk({ employee_code: await employee(), email: "B1@x.test" })).status, 409);
    const gone = await employee();
    await db.admin.query("UPDATE employee SET terminated_on = '2026-02-01' WHERE code = $1", [gone]);
    const r = await mk({ employee_code: gone, email: "b3@x.test" });
    assert.equal(r.status, 422);
    assert.equal(await codeOf(r), "EMPLOYEE_TERMINATED");
    assert.equal((await mk({ employee_code: "KHONG-CO", email: "b4@x.test" })).status, 422);
    const theirs = await employee(foreign.deptId, foreign.companyId);
    assert.equal((await mk({ employee_code: theirs, email: "b5@x.test" })).status, 422);
    const invalid = await mk({ email: "khong-phai-email" });
    assert.equal(invalid.status, 400);
    assert.match(await invalid.text(), /Email không hợp lệ/);
  });

  test("S-ID-15 api5-bfla POST /api/app/users/[id]/reset-password: HR không đặt lại sysadmin/vai trò cao, kể cả vai trò hẹn giờ; nhân viên 403", async () => {
    const plain = await account("employee");
    assert.equal((await reset(emp, plain.userId)).status, 403);
    for (const role of ["sysadmin", "executive", "accountant", "sensitive_exporter"] as const) {
      const u = await account(role);
      const before = await row(u.userId);
      const r = await reset(hr, u.userId);
      assert.equal(r.status, 403, role);
      assert.deepEqual(await row(u.userId), before);
    }
    const later = await account(null);
    await withTx((tx) =>
      grantRole(tx, SYSTEM_ACTOR, org.companyId, {
        userId: later.userId,
        role: "executive",
        scopeType: "company",
        validFrom: new Date(Date.now() + 86_400_000),
      }),
    );
    assert.equal((await reset(hr, later.userId)).status, 403);
    assert.equal((await reset(sys, later.userId)).status, 200);
  });

  test("S-ID-15: HR chi nhánh không đặt lại mật khẩu người có vai trò ở phạm vi khác; vai trò trong phạm vi thì được", async () => {
    const actor = (await loadActor(db.app, hrBranch.userId))!;
    const inFuture = new Date(Date.now() + 86_400_000);
    const project = await db.admin.query<{ id: string }>(
      `INSERT INTO project (company_id, code, name, manager_employee_id)
       SELECT company_id, 'P-RESET', 'Dự án', employee_id FROM app_user WHERE id = $1 RETURNING id`,
      [emp.userId],
    );
    for (const [g, allowed] of [
      [{ role: "team_lead", scopeType: "branch", scopeId: otherBranch }, false],
      [{ role: "team_lead", scopeType: "branch", scopeId: otherBranch, validFrom: inFuture }, false],
      [{ role: "team_lead", scopeType: "department", scopeId: otherBranchDept }, false],
      [{ role: "team_lead", scopeType: "company" }, false],
      [{ role: "employee", scopeType: "company" }, false],
      [{ role: "employee", scopeType: "project", scopeId: project.rows[0]!.id }, false],
      [{ role: "team_lead", scopeType: "branch", scopeId: org.branchId }, true],
      [{ role: "team_lead", scopeType: "department", scopeId: org.subDeptId }, true],
      [{ role: "team_lead", scopeType: "self" }, true],
    ] as const) {
      const u = await account("employee");
      await withTx((tx) => grantRole(tx, SYSTEM_ACTOR, org.companyId, { userId: u.userId, ...g }));
      const label = JSON.stringify(g);
      assert.equal((await getUser(db.app, actor, u.userId))!.canReset, allowed, label);
      const before = await row(u.userId);
      const r = await reset(hrBranch, u.userId);
      assert.equal(r.status, allowed ? 200 : 403, label);
      if (!allowed) assert.deepEqual(await row(u.userId), before, label);
    }
    // HR toàn công ty quản lý mọi chi nhánh nên vẫn đặt lại được.
    const lead = await account("team_lead");
    assert.equal((await reset(hr, lead.userId)).status, 200);
  });

  test("api1-bola POST /api/app/users/[id]/reset-password: công ty khác/không có 404, chi nhánh khác 403, chính mình 409, đã vô hiệu 409", async () => {
    const theirs = await seedUser(foreign.companyId);
    assert.equal((await reset(sys, theirs.userId)).status, 404);
    assert.equal((await reset(sys, randomUUID())).status, 404);
    assert.equal((await reset(sys, "abc")).status, 404);
    const far = await account("employee", otherBranchDept);
    assert.equal((await reset(hrBranch, far.userId)).status, 403);
    const self = await reset(sys, sys.userId);
    assert.equal(self.status, 409);
    assert.equal(await codeOf(self), "SELF_ACCOUNT");
    assert.equal((await disable(hr, far.userId)).status, 200);
    assert.equal((await reset(hr, far.userId)).status, 409);
  });

  test("đặt lại mật khẩu đòi xác thực lại: thiếu mã, sai mã, sai mật khẩu → 403, không đổi gì; đúng → huỷ phiên cũ", async () => {
    const u = await account("employee");
    const victim = await session(u.email);
    const before = await row(u.userId);
    const path = `/api/app/users/${u.userId}/reset-password`;
    for (const [body, code] of [
      [{ current_password: PASSWORD }, "MFA_CODE_REQUIRED"],
      [{ current_password: PASSWORD, totp: "abcdef" }, "INVALID_MFA_CODE"],
      [{ current_password: "khong-dung-mat-khau", totp: await totp(hr) }, "REAUTH_FAILED"],
    ] as const) {
      const r = await post(postUserReset, hr, path, body);
      assert.equal(r.status, 403);
      assert.equal(await codeOf(r), code);
    }
    assert.deepEqual(await row(u.userId), before);
    const r = await reset(hr, u.userId);
    assert.equal(r.status, 200);
    const { temporary_password: temp } = (await r.json()) as { temporary_password: string };
    assert.equal((await meHandler(req("GET", "/api/app/me", { cookie: victim.cookie }))).status, 401);
    assert.equal((await row(u.userId)).must_change_password, true);
    await session(u.email, temp);
    const audit = await db.admin.query(
      "SELECT actor_user_id FROM audit_event WHERE action = 'auth.set_password' AND object_id = $1",
      [u.userId],
    );
    assert.deepEqual(
      audit.rows.map((x) => x.actor_user_id),
      [hr.userId],
      "audit ghi người đặt lại, không phải chủ tài khoản",
    );
  });

  test("S-ID-16: thử thách TOTP cấp bằng mật khẩu cũ mất hiệu lực khi đặt lại mật khẩu hoặc vô hiệu", async () => {
    for (const act of ["reset", "disable"] as const) {
      const u = await account("hr");
      const step = await loginHandler(
        req("POST", "/api/app/auth/login", { body: { email: u.email, password: PASSWORD } }),
      );
      const { challenge, secret } = (await step.json()) as { challenge: string; secret: string };
      const r = act === "reset" ? await reset(sys, u.userId) : await disable(sys, u.userId);
      assert.equal(r.status, 200);
      const left = await db.admin.query("SELECT 1 FROM mfa_challenge WHERE user_id = $1", [u.userId]);
      assert.equal(left.rowCount, 0);
      const done = await mfaHandler(
        req("POST", "/api/app/auth/mfa", { body: { challenge, code: await nextTotpCode(secret, null) } }),
      );
      assert.equal(done.status, 401, act);
    }
  });

  test("S-ID-15 api5-bfla POST /api/app/users/[id]/disable: HR không vô hiệu sysadmin; nhân viên 403; HR vô hiệu người trong phạm vi", async () => {
    const u = await account("employee");
    assert.equal((await disable(emp, u.userId)).status, 403);
    const admin = await account("sysadmin");
    assert.equal((await disable(hr, admin.userId)).status, 403);
    assert.equal((await row(admin.userId)).disabled_at, null);
    const s = await session(u.email);
    assert.equal((await disable(hr, u.userId)).status, 200);
    assert.equal((await meHandler(req("GET", "/api/app/me", { cookie: s.cookie }))).status, 401);
    assert.equal((await disable(hr, u.userId)).status, 404, "đã vô hiệu");
    assert.equal((await disable(sys, admin.userId)).status, 200);
  });

  test("api1-bola POST /api/app/users/[id]/disable: công ty khác 404, chi nhánh khác 403, chính mình 409", async () => {
    const theirs = await seedUser(foreign.companyId);
    assert.equal((await disable(sys, theirs.userId)).status, 404);
    const far = await account("employee", otherBranchDept);
    assert.equal((await disable(hrBranch, far.userId)).status, 403);
    const self = await disable(sys, sys.userId);
    assert.equal(self.status, 409);
    assert.equal(await codeOf(self), "SELF_ACCOUNT");
  });

  const grant = (s: S, userId: string, body: object = {}) =>
    post(postGrant, s, "/api/app/grants", { user_id: userId, role: "employee", scope: "self", ...body });

  test("S-ID-15 api5-bfla POST /api/app/grants: HR và nhân viên 403, không có dòng nào được ghi", async () => {
    const u = await account(null);
    for (const s of [hr, hrBranch, emp]) assert.equal((await grant(s, u.userId)).status, 403);
    // Tự cấp cho mình cũng không.
    assert.equal((await grant(hr, hr.userId, { role: "sysadmin", scope: "company" })).status, 403);
    const n = await db.admin.query("SELECT 1 FROM role_grant WHERE user_id = $1", [u.userId]);
    assert.equal(n.rowCount, 0);
    const denied = await db.admin.query(
      "SELECT 1 FROM audit_event WHERE action = 'access.manage' AND result = 'denied' AND object_id = $1",
      [u.userId],
    );
    assert.equal(denied.rowCount, 3);
  });

  test("cấp vai trò: phạm vi phòng ban, hết hạn, trùng 409, phạm vi/vai trò sai 400/422, tài khoản công ty khác 404", async () => {
    const u = await account(null);
    const scope = `department:${org.deptId}`;
    const validTo = new Date(Date.now() + 86_400_000).toISOString();
    const ok = await grant(sys, u.userId, { role: "team_lead", scope, valid_to: validTo });
    assert.equal(ok.status, 201);
    const g = await db.admin.query(
      "SELECT scope_type, scope_id, valid_to FROM role_grant WHERE user_id = $1",
      [u.userId],
    );
    assert.equal(g.rows[0].scope_id, org.deptId);
    assert.equal(g.rows[0].valid_to.toISOString(), validTo);
    assert.equal((await grant(sys, u.userId, { role: "team_lead", scope })).status, 409);
    for (const [bad, status] of [
      [{ role: "vua" }, 400],
      [{ scope: "branch" }, 400],
      [{ scope: `branch:${foreign.branchId}` }, 422],
      [{ valid_to: "2020-01-01T00:00:00Z" }, 422],
    ] as const)
      assert.equal((await grant(sys, u.userId, bad)).status, status, JSON.stringify(bad));
    const theirs = await seedUser(foreign.companyId);
    assert.equal((await grant(sys, theirs.userId)).status, 404);
  });

  test("tài khoản còn mật khẩu tạm chỉ nhận vai trò thường (người cấp mật khẩu còn biết nó)", async () => {
    const u = await account(null);
    assert.equal((await reset(sys, u.userId)).status, 200);
    const r = await grant(sys, u.userId, { role: "hr", scope: "company" });
    assert.equal(r.status, 409);
    assert.equal(await codeOf(r), "PASSWORD_CHANGE_PENDING");
    // Trưởng nhóm ở phạm vi rộng hơn chính người đó: người cấp mật khẩu tạm (HR nơi khác) sẽ có quyền họ không có.
    const lead = await grant(sys, u.userId, { role: "team_lead", scope: `branch:${otherBranch}` });
    assert.equal(lead.status, 409);
    assert.equal(await codeOf(lead), "PASSWORD_CHANGE_PENDING");
    assert.equal((await grant(sys, u.userId)).status, 201);
  });

  const revoke = (s: S, id: string) =>
    post(postGrantRevoke, s, `/api/app/grants/${id}/revoke`, { reason: "Đổi việc" });
  const grantOf = async (userId: string) =>
    (
      await db.admin.query<{ id: string }>(
        "SELECT id FROM role_grant WHERE user_id = $1 AND revoked_at IS NULL",
        [userId],
      )
    ).rows[0]!.id;

  test("api5-bfla POST /api/app/grants/[id]/revoke: HR 403; sysadmin thu hồi được, lần hai 404", async () => {
    const u = await account("employee");
    const id = await grantOf(u.userId);
    assert.equal((await revoke(hr, id)).status, 403);
    assert.equal((await revoke(sys, id)).status, 200);
    assert.equal((await revoke(sys, id)).status, 404);
  });

  test("api1-bola POST /api/app/grants/[id]/revoke: lượt cấp của công ty khác 404, không đổi", async () => {
    const theirs = await seedUser(foreign.companyId, { grants: [{ role: "employee", scopeType: "self" }] });
    const id = await grantOf(theirs.userId);
    assert.equal((await revoke(sys, id)).status, 404);
    assert.equal(await grantOf(theirs.userId), id);
  });

  test("api1-bola POST /api/app/me/password: chỉ đổi của chính mình dù body mang id người khác; lặp lại trả null, không cookie", async () => {
    const u = await account("employee");
    const s = await session(u.email);
    const before = await row(emp.userId);
    const key = randomUUID();
    const body = {
      user_id: emp.userId,
      id: emp.userId,
      current_password: PASSWORD,
      new_password: NEW_PASSWORD,
      confirm_password: NEW_PASSWORD,
    };
    const mismatch = await post(postOwnPassword, s, "/api/app/me/password", {
      ...body,
      confirm_password: "khac",
    });
    assert.equal(mismatch.status, 400);
    const ok = await post(postOwnPassword, s, "/api/app/me/password", body, key);
    assert.equal(ok.status, 200);
    const { csrf_token } = (await ok.clone().json()) as { csrf_token: string };
    assert.deepEqual(await row(emp.userId), before);
    const fresh = { ...s, cookie: cookieFrom(ok), csrf: csrf_token };
    const replay = await post(postOwnPassword, fresh, "/api/app/me/password", body, key);
    assert.deepEqual(await replay.json(), { csrf_token: null });
    assert.equal(replay.headers.get("set-cookie"), null);
  });

  test("tự đổi mật khẩu của tài khoản đã bật TOTP: cần mã; phiên mới vẫn đủ hai bước", async () => {
    const u = await account("executive");
    const s = await session(u.email);
    const body = { current_password: PASSWORD, new_password: NEW_PASSWORD, confirm_password: NEW_PASSWORD };
    const none = await post(postOwnPassword, s, "/api/app/me/password", body);
    assert.equal(await codeOf(none), "MFA_CODE_REQUIRED");
    const ok = await post(postOwnPassword, s, "/api/app/me/password", { ...body, totp: await totp(s) });
    assert.equal(ok.status, 200);
    assert.equal((await meHandler(req("GET", "/api/app/me", { cookie: cookieFrom(ok) }))).status, 200);
  });

  test("danh sách và trang tài khoản: lọc theo phạm vi, phân trang, cờ thao tác khớp quyền", async () => {
    const near = await account("employee");
    const far = await account("employee", otherBranchDept);
    const admin = await account("sysadmin");
    const theirs = await seedUser(foreign.companyId);
    const branchActor = (await loadActor(db.app, hrBranch.userId))!;
    const hrActor = (await loadActor(db.app, hr.userId))!;
    const sysActor = (await loadActor(db.app, sys.userId))!;
    const empActor = (await loadActor(db.app, emp.userId))!;
    const ids: string[] = [];
    for (let offset = 0; ; offset += 5) {
      const p = await listUsers(db.app, branchActor, { limit: 5, offset });
      ids.push(...p.items.map((x) => x.id));
      if (p.next_offset === null) break;
    }
    assert.ok(ids.includes(near.userId));
    assert.equal(new Set(ids).size, ids.length);
    for (const u of [far, theirs]) assert.equal(ids.includes(u.userId), false);
    assert.equal((await listUsers(db.app, empActor, { limit: 5, offset: 0 })).items.length, 0);

    assert.equal(await getUser(db.app, branchActor, far.userId), null);
    assert.equal(await getUser(db.app, sysActor, theirs.userId), null);
    const asHr = (await getUser(db.app, hrActor, admin.userId))!;
    assert.deepEqual([asHr.canReset, asHr.canDisable], [false, false]);
    const asSys = (await getUser(db.app, sysActor, admin.userId))!;
    assert.deepEqual([asSys.canReset, asSys.canDisable], [true, true]);
    const own = (await getUser(db.app, sysActor, sys.userId))!;
    assert.deepEqual([own.canReset, own.canDisable], [false, false]);
    assert.deepEqual(await grantScopeOptions(db.app, hrActor), []);
    assert.ok((await grantScopeOptions(db.app, sysActor)).some((o) => o.value === `branch:${org.branchId}`));
  });

  test("LAST_SYSADMIN: hai quản trị cuối vô hiệu nhau song song → đúng một người còn lại", async () => {
    await db.admin.query(
      "UPDATE role_grant SET revoked_at = now() WHERE role = 'sysadmin' AND company_id = $1 AND NOT (user_id = ANY($2::uuid[])) AND revoked_at IS NULL",
      [org.companyId, [sys.userId, sys2.userId]],
    );
    const rs = await Promise.all([disable(sys, sys2.userId), disable(sys2, sys.userId)]);
    assert.equal(rs.filter((r) => r.status === 200).length, 1);
    const alive = [await row(sys.userId), await row(sys2.userId)].filter((r) => r.disabled_at === null);
    assert.equal(alive.length, 1);
    const last = (await row(sys.userId)).disabled_at === null ? sys : sys2;
    const r = await revoke(last, await grantOf(last.userId));
    assert.equal(r.status, 409);
    assert.equal(await codeOf(r), "LAST_SYSADMIN");
  });
});
