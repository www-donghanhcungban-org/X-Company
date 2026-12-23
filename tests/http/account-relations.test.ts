// Danh tính nối với miền khác: phiên thiết bị dùng chung qua lần đổi mật khẩu (S-ID-17); quyền quản lý dự án đến từ quan hệ chứ
// không từ vai trò nên phải tính khi cấp mật khẩu tạm và khi giao dự án (S-ID-18).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { SYSTEM_ACTOR, type Role, type ScopeType } from "../../lib/authz/index.ts";
import { loadActor } from "../../lib/authz/load.ts";
import { withTx } from "../../lib/db/index.ts";
import { loginHandler, meHandler } from "../../lib/identity/routes.ts";
import {
  ABSOLUTE_MS,
  resolveSession,
  SHARED_ABSOLUTE_MS,
  SHARED_IDLE_MS,
} from "../../lib/identity/session.ts";
import { postOwnPassword, postUser, postUserReset } from "../../lib/identity/user-routes.ts";
import { getUser } from "../../lib/identity/users.ts";
import { assignEmployment, createEmployee } from "../../lib/org/index.ts";
import { postMember, postProject, postProjectUpdate } from "../../lib/work/project-routes.ts";
import { postTask } from "../../lib/work/routes.ts";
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
import { outcome, queuedOnAudit } from "../helpers/locks.ts";

setTestEnv();
const NEW_PASSWORD = ["Cau", "moi", "cua", "rieng", "toi", "2026"].join("-"); // mật khẩu giả; ghép lúc chạy để gitleaks không bắt nhầm
const HOUR = 3_600_000;
type Handler = (r: Request) => Promise<Response>;
interface Auth {
  cookie: string;
  csrf: string;
}
interface S extends Auth {
  email: string;
  userId: string;
  employeeId: string;
}
interface Json {
  id: string;
  code?: string;
}

describe("danh tính và quan hệ", () => {
  let db: TestDb;
  let org: Awaited<ReturnType<typeof seedCompany>>;
  let exec: S, hr: S, hrBranch: S, sys: S;

  const post = async (h: Handler, s: Auth, path: string, body: unknown) => {
    const res = await h(req("POST", `/api/app/${path}`, { cookie: s.cookie, csrf: s.csrf, body }));
    return { status: res.status, res, body: (await res.clone().json()) as Json };
  };
  const authOf = async (r: Response): Promise<Auth> => {
    assert.equal(r.status, 200);
    return { cookie: cookieFrom(r), csrf: ((await r.json()) as { csrf_token: string }).csrf_token };
  };
  const signIn = async (email: string, shared: boolean) =>
    authOf(
      await loginHandler(req("POST", "/api/app/auth/login", { body: { email, password: PASSWORD, shared } })),
    );
  const placed = (employeeId: string) =>
    withTx((tx) =>
      assignEmployment(tx, SYSTEM_ACTOR, org.companyId, employeeId, {
        departmentId: org.deptId,
        validFrom: "2026-01-01",
      }),
    );
  const user = async (role: Role, scopeType: ScopeType, scopeId?: string): Promise<S> => {
    const u = await seedUser(org.companyId, { grants: [{ role, scopeType, scopeId }] });
    await placed(u.employeeId!);
    const auth = await authOf(await loginThrough(u.email));
    return { ...auth, email: u.email, userId: u.userId, employeeId: u.employeeId! };
  };
  const plain = () => user("employee", "self");
  /** Nhân viên có phòng ban, chưa có tài khoản. */
  const person = async () => {
    const code = `Q-${randomUUID().slice(0, 8)}`;
    const id = await withTx((tx) =>
      createEmployee(tx, SYSTEM_ACTOR, org.companyId, { code, fullName: code }),
    );
    await placed(id);
    return { id, code };
  };
  const reset = async (s: S, userId: string) => {
    await db.admin.query("UPDATE app_user SET totp_last_step_seq = NULL WHERE id = $1", [s.userId]);
    const totp = await nextTotpCode((await totpStateOf(s.email)).secret!, null);
    return post(postUserReset, s, `users/${userId}/reset-password`, { current_password: PASSWORD, totp });
  };
  const newAccount = (s: S, code: string) =>
    post(postUser, s, "users", { email: `${code}@x.test`, display_name: code, employee_code: code });
  const newProject = (managerId: string) =>
    post(postProject, exec, "projects", {
      code: randomUUID().slice(0, 8),
      name: "Dự án",
      manager_employee_id: managerId,
    });
  const project = async (managerId: string) => {
    const p = await newProject(managerId);
    assert.equal(p.status, 201, JSON.stringify(p.body));
    return p.body.id;
  };
  const editProject = (s: S, id: string, version: number, managerId: string, status = "active") =>
    post(postProjectUpdate, s, `projects/${id}/update`, {
      version,
      name: "Dự án",
      manager_employee_id: managerId,
      status,
      reason: "Đổi",
    });
  const canReset = async (s: S, userId: string) =>
    (await getUser(db.app, (await loadActor(db.app, s.userId))!, userId))!.canReset;

  before(async () => {
    db = await freshDb();
    org = await seedCompany();
    exec = await user("project_manager", "company");
    hr = await user("hr", "company");
    hrBranch = await user("hr", "branch", org.branchId);
    sys = await user("sysadmin", "company");
  });
  after(async () => {
    await db.close();
  });

  const changePassword = (s: Auth) =>
    post(postOwnPassword, s, "me/password", {
      current_password: PASSWORD,
      new_password: NEW_PASSWORD,
      confirm_password: NEW_PASSWORD,
      shared: false, // thân request không quyết định được loại phiên
    });
  const maxAge = (r: Response) => Number(/Max-Age=(\d+)/.exec(r.headers.get("set-cookie") ?? "")?.[1]);
  const at = (cookie: string, ms: number) =>
    resolveSession(db.app, cookie.split("=")[1]!, new Date(Date.now() + ms));
  /** Lùi giờ tạo phiên: phiên đã sống được `ms`. */
  const age = (userId: string, ms: number) =>
    db.admin.query(
      `UPDATE session SET created_at = created_at - make_interval(secs => $2),
         absolute_expires_at = absolute_expires_at - make_interval(secs => $2) WHERE user_id = $1`,
      [userId, ms / 1000],
    );

  for (const forced of [true, false])
    test(`S-ID-17 S-PWA-07: ${forced ? "bị buộc đổi" : "tự đổi"} mật khẩu trên thiết bị dùng chung → phiên mới vẫn dùng chung, không gia hạn trần 8 giờ`, async () => {
      const u = await seedUser(org.companyId);
      await db.admin.query("UPDATE app_user SET must_change_password = $2 WHERE id = $1", [u.userId, forced]);
      const s = await signIn(u.email, true);
      await age(u.userId, 5 * HOUR);
      const r = await changePassword(s);
      assert.equal(r.status, 200);
      const cookie = cookieFrom(r.res);
      assert.notEqual(cookie, s.cookie);
      const left = maxAge(r.res);
      assert.ok(left <= 3 * 3600 && left > 3 * 3600 - 60, `Max-Age ${left}`);
      assert.equal((await meHandler(req("GET", "/api/app/me", { cookie }))).status, 200);
      const step = SHARED_IDLE_MS - 60_000;
      for (let t = 0; t < 3 * HOUR - 60_000; t += step)
        assert.equal((await at(cookie, t))?.shared, true, `phút ${t / 60_000}`);
      assert.equal(await at(cookie, 3 * HOUR + 60_000), null, "trần tính từ lúc đăng nhập");
    });

  test("S-ID-17: phiên dùng chung cấp lại vẫn hết hạn sau 30 phút không dùng", async () => {
    const u = await seedUser(org.companyId);
    const r = await changePassword(await signIn(u.email, true));
    assert.ok(maxAge(r.res) <= SHARED_ABSOLUTE_MS / 1000);
    assert.equal(await at(cookieFrom(r.res), SHARED_IDLE_MS + 60_000), null);
  });

  test("S-ID-17: phiên thường còn dưới 8 giờ đổi mật khẩu → vẫn là phiên thường, đủ 7 ngày", async () => {
    const u = await seedUser(org.companyId);
    const s = await signIn(u.email, false);
    await age(u.userId, ABSOLUTE_MS - 2 * HOUR);
    const r = await changePassword(s);
    assert.equal(r.status, 200);
    assert.equal(maxAge(r.res), ABSOLUTE_MS / 1000);
    assert.equal((await at(cookieFrom(r.res), SHARED_IDLE_MS + 60_000))?.shared, false);
  });

  test("S-ID-18: HR không đặt lại mật khẩu người quản lý dự án, kể cả dự án đã đóng; canReset khớp API; quản trị hệ thống thì được", async () => {
    const m = await plain();
    assert.equal(await canReset(hrBranch, m.userId), true);
    const id = await project(m.employeeId);
    for (const [i, status] of ["active", "on_hold", "closed"].entries()) {
      assert.equal((await editProject(exec, id, i + 1, m.employeeId, status)).status, 200);
      for (const s of [hr, hrBranch]) {
        assert.equal(await canReset(s, m.userId), false, status);
        const r = await reset(s, m.userId);
        assert.deepEqual([r.status, r.body.code], [403, "FORBIDDEN"], status);
      }
    }
    assert.equal(await canReset(sys, m.userId), true);
    // Giao dự án cho người khác → lại là tài khoản thường.
    const next = await plain();
    assert.equal((await editProject(exec, id, 4, next.employeeId)).status, 200);
    assert.equal(await canReset(hrBranch, m.userId), true);
    assert.equal((await reset(hrBranch, m.userId)).status, 200);
    assert.equal((await reset(sys, next.userId)).status, 200);
  });

  test("S-ID-18: HR không tạo tài khoản cho nhân viên đang quản lý dự án; quản trị hệ thống tạo được", async () => {
    const p = await person();
    await project(p.id);
    const r = await newAccount(hr, p.code);
    assert.deepEqual([r.status, r.body.code], [403, "FORBIDDEN"]);
    const none = await db.admin.query("SELECT 1 FROM app_user WHERE employee_id = $1", [p.id]);
    assert.equal(none.rowCount, 0);
    assert.equal((await newAccount(sys, p.code)).status, 201);
  });

  test("S-ID-18: người còn mật khẩu tạm không nhận dự án mới (409)", async () => {
    const m = await plain();
    assert.equal((await reset(hr, m.userId)).status, 200);
    const made = await newProject(m.employeeId);
    assert.deepEqual([made.status, made.body.code], [409, "PASSWORD_CHANGE_PENDING"]);
    await db.admin.query("UPDATE app_user SET must_change_password = false WHERE id = $1", [m.userId]);
    assert.equal((await newProject(m.employeeId)).status, 201);
    // Tài khoản đã vô hiệu: không ai đăng nhập được nên mật khẩu tạm không trao quyền cho ai.
    const off = await plain();
    await db.admin.query(
      "UPDATE app_user SET must_change_password = true, disabled_at = now() WHERE id = $1",
      [off.userId],
    );
    assert.equal((await newProject(off.employeeId)).status, 201);
  });

  test("S-ID-18: không chuyển dự án cho người còn mật khẩu tạm; sửa mà không đổi quản lý thì không bị chặn", async () => {
    const [m, cur] = [await plain(), await plain()];
    assert.equal((await reset(hr, m.userId)).status, 200);
    const id = await project(cur.employeeId);
    const moved = await editProject(exec, id, 1, m.employeeId);
    assert.deepEqual([moved.status, moved.body.code], [409, "PASSWORD_CHANGE_PENDING"]);
    assert.equal((await reset(sys, cur.userId)).status, 200);
    assert.equal((await editProject(exec, id, 1, cur.employeeId, "on_hold")).status, 200);
  });

  type Step = () => Promise<{ status: number }>;
  const race = async (a: Step, b: Step) =>
    (
      await queuedOnAudit(
        db,
        org.companyId,
        async () => (await a()).status,
        async () => (await b()).status,
      )
    ).map((r) => outcome(r));

  test("S-ID-18: tạo dự án cùng lúc với đặt lại mật khẩu: chỉ bên đến trước thắng", async () => {
    const [m1, m2] = [await plain(), await plain()];
    const projectFirst = await race(
      () => newProject(m1.employeeId),
      () => reset(hr, m1.userId),
    );
    const resetFirst = await race(
      () => reset(hr, m2.userId),
      () => newProject(m2.employeeId),
    );
    assert.deepEqual(
      [projectFirst, resetFirst],
      [
        [201, 403],
        [200, 409],
      ],
    );
  });

  test("S-ID-18: tạo dự án cùng lúc với tạo tài khoản: chỉ bên đến trước thắng", async () => {
    const [p1, p2] = [await person(), await person()];
    const projectFirst = await race(
      () => newProject(p1.id),
      () => newAccount(hr, p1.code),
    );
    const accountFirst = await race(
      () => newAccount(hr, p2.code),
      () => newProject(p2.id),
    );
    assert.deepEqual(
      [projectFirst, accountFirst],
      [
        [201, 403],
        [201, 409],
      ],
    );
  });

  test("S-ID-18: chuyển dự án cùng lúc với đặt lại mật khẩu: chỉ bên đến trước thắng", async () => {
    const [id, id2] = [await project(exec.employeeId), await project(exec.employeeId)];
    const [m1, m2] = [await plain(), await plain()];
    const resetFirst = await race(
      () => reset(hr, m1.userId),
      () => editProject(exec, id, 1, m1.employeeId),
    );
    const moveFirst = await race(
      () => editProject(exec, id2, 1, m2.employeeId),
      () => reset(hr, m2.userId),
    );
    assert.deepEqual(
      [resetFirst, moveFirst],
      [
        [200, 409],
        [200, 403],
      ],
    );
  });

  test("S-ID-18: người nghiệm thu việc vẫn là tài khoản thường: HR đặt lại được, không quản lý được dự án", async () => {
    const [worker, reviewer] = [await plain(), await plain()];
    const id = await project(exec.employeeId);
    for (const m of [worker, reviewer]) {
      const r = await post(postMember, exec, `projects/${id}/members`, { employee_id: m.employeeId });
      assert.equal(r.status, 200);
    }
    const task = await post(postTask, exec, "tasks", {
      project_id: id,
      title: "Việc",
      responsible_employee_id: worker.employeeId,
      reviewer_employee_id: reviewer.employeeId,
      requires_acceptance: true,
      acceptance_criteria: "Xong",
    });
    assert.equal(task.status, 201);
    assert.equal((await editProject(reviewer, id, 1, reviewer.employeeId)).status, 403);
    assert.equal(await canReset(hrBranch, reviewer.userId), true);
    assert.equal((await reset(hrBranch, reviewer.userId)).status, 200);
  });
});
