// Cho nghỉ việc (F-001, SPEC-identity-org S-ID-33..39): chặn truy cập đúng ngày không cần worker, đóng tài khoản, chốt quản trị hệ
// thống cuối cùng, huỷ lịch, bàn giao, khoá kỳ công và hạn lưu của người đã nghỉ.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { recordEvent } from "../../lib/attendance/events.ts";
import { listBalances } from "../../lib/attendance/leave-admin.ts";
import { createPeriod, lockPeriod } from "../../lib/attendance/period.ts";
import { postShifts } from "../../lib/attendance/shift-routes.ts";
import { grantRole } from "../../lib/authz/grants.ts";
import { SYSTEM_ACTOR, type ActorContext, type Role, type ScopeType } from "../../lib/authz/index.ts";
import { loadActor } from "../../lib/authz/load.ts";
import { withTx } from "../../lib/db/index.ts";
import {
  closeDueOffboardings,
  handoverOf,
  terminateEmployee,
  type HandoverKind,
} from "../../lib/identity/offboarding.ts";
import { loginHandler, meHandler, mfaHandler } from "../../lib/identity/routes.ts";
import { resolveSession } from "../../lib/identity/session.ts";
import {
  postEmployeeTerminate,
  postEmployeeTerminateCancel,
  postGrantRevoke,
} from "../../lib/identity/user-routes.ts";
import { usersOfEmployees } from "../../lib/notify/index.ts";
import { localDate } from "../../lib/nen/time.ts";
import { MS_PER_DAY } from "../../lib/nen/units.ts";
import { getEmployee } from "../../lib/org/directory.ts";
import { assignEmployment, createBranch, createDepartment, createEmployee } from "../../lib/org/index.ts";
import { postAssignment } from "../../lib/org/routes.ts";
import { addMember, createProject, createTask } from "../../lib/work/tasks.ts";
import { runEvery } from "../../lib/worker/index.ts";
import { runRetention } from "../../lib/worker/retention.ts";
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
import { walkToHrClosed } from "../helpers/period.ts";

setTestEnv();
interface S {
  cookie: string;
  csrf: string;
  userId: string;
  employeeId: string;
  email: string;
}
type Handler = (r: Request) => Promise<Response>;
const day = (n: number) => localDate(new Date(Date.now() + n * MS_PER_DAY));
const vn = (d: string, time: string) => new Date(`${d}T${time}+07:00`);
const uniq = () => randomUUID().slice(0, 8);
const codeOf = async (r: Response) => ((await r.json()) as { code: string }).code;
const EMP = "/api/app/org/employees";

describe("cho nghỉ việc", () => {
  let db: TestDb;
  let org: Awaited<ReturnType<typeof seedCompany>>;
  let foreign: Awaited<ReturnType<typeof seedCompany>>;
  let sgDept: string, tpl: string;
  let hr: S, hrBranch: S, both: S;

  async function account(
    grants: { role: Role; scopeType: ScopeType; scopeId?: string }[] = [
      { role: "employee", scopeType: "self" },
    ],
    opts: { companyId?: string; departmentId?: string } = {},
  ) {
    const companyId = opts.companyId ?? org.companyId;
    const u = await seedUser(companyId, { grants });
    await withTx((tx) =>
      assignEmployment(tx, SYSTEM_ACTOR, companyId, u.employeeId!, {
        departmentId: opts.departmentId ?? org.deptId,
        validFrom: "2026-01-01",
      }),
    );
    return { userId: u.userId, employeeId: u.employeeId!, email: u.email };
  }
  async function session(u: { userId: string; employeeId: string; email: string }): Promise<S> {
    const r = await loginThrough(u.email);
    assert.equal(r.status, 200);
    return { ...u, cookie: cookieFrom(r), csrf: ((await r.json()) as { csrf_token: string }).csrf_token };
  }
  const actor = async (u: { userId: string }): Promise<ActorContext> => (await loadActor(db.app, u.userId))!;
  const post = (h: Handler, s: S, path: string, body: unknown) =>
    h(req("POST", path, { cookie: s.cookie, csrf: s.csrf, body }));
  const versionOf = async (id: string) =>
    (await db.admin.query<{ version: number }>("SELECT version FROM employee WHERE id = $1", [id])).rows[0]!
      .version;
  const terminate = async (s: S, id: string, date: string, version?: number) =>
    post(postEmployeeTerminate, s, `${EMP}/${id}/terminate`, {
      terminated_on: date,
      reason: "Hết hợp đồng",
      version: version ?? (await versionOf(id)),
    });
  const cancel = async (s: S, id: string) =>
    post(postEmployeeTerminateCancel, s, `${EMP}/${id}/cancel-termination`, {
      reason: "Nhập nhầm",
      version: await versionOf(id),
    });
  const me = async (s: S) => (await meHandler(req("GET", "/api/app/me", { cookie: s.cookie }))).status;
  const state = async (id: string) =>
    (
      await db.admin.query<{
        terminated_on: string | null;
        offboarded: boolean;
        disabled: boolean;
        sessions: number;
        grants: number;
        shifts: number;
        audits: number;
      }>(
        `SELECT e.terminated_on, e.offboarded_at IS NOT NULL AS offboarded, u.disabled_at IS NOT NULL AS disabled,
                (SELECT count(*)::int FROM session s WHERE s.user_id = u.id) AS sessions,
                (SELECT count(*)::int FROM role_grant g WHERE g.user_id = u.id AND g.revoked_at IS NULL) AS grants,
                (SELECT count(*)::int FROM shift_assignment a WHERE a.employee_id = e.id) AS shifts,
                (SELECT count(*)::int FROM audit_event v WHERE v.object_id = e.id::text AND v.action = 'employee.offboard') AS audits
           FROM employee e JOIN app_user u ON u.employee_id = e.id WHERE e.id = $1`,
        [id],
      )
    ).rows[0]!;
  const shift = (employeeId: string, date: string) =>
    db.admin.query(
      "INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id) VALUES ($1, $2, $3, $4)",
      [org.companyId, employeeId, date, tpl],
    );

  const ot = (
    u: { userId: string; employeeId: string },
    date: string,
    minutes: number,
    status = "approved",
  ) =>
    db.admin.query(
      `INSERT INTO ot_request (company_id, employee_id, business_date, minutes, reason, employee_consent_at, status, created_by_user_id)
       VALUES ($1, $2, $3, $4, 'x', now(), $5, $6)`,
      [org.companyId, u.employeeId, date, minutes, status, u.userId],
    );

  before(async () => {
    db = await freshDb();
    org = await seedCompany();
    foreign = await seedCompany("Công ty khác");
    sgDept = await withTx(async (tx) => {
      const branchId = await createBranch(tx, SYSTEM_ACTOR, org.companyId, { code: "SG", name: "Sài Gòn" });
      return createDepartment(tx, SYSTEM_ACTOR, org.companyId, { code: "SG-KD", name: "KD", branchId });
    });
    tpl = (
      await db.admin.query(
        `INSERT INTO shift_template (company_id, code, name, start_time, end_time, break_minutes)
         VALUES ($1, 'HC', 'Hành chính', '08:00', '17:00', 60) RETURNING id`,
        [org.companyId],
      )
    ).rows[0].id;
    hr = await session(await account([{ role: "hr", scopeType: "company" }]));
    hrBranch = await session(await account([{ role: "hr", scopeType: "branch", scopeId: org.branchId }]));
    // Vừa nhân sự vừa quản trị hệ thống: người duy nhất có access.manage cho tới khi test thêm người khác.
    both = await session(
      await account([
        { role: "hr", scopeType: "company" },
        { role: "sysadmin", scopeType: "company" },
      ]),
    );
  });
  after(async () => {
    await db.close();
  });

  test("S-ID-33: tới 00:00 giờ Việt Nam là bị chặn dù worker chưa chạy; một giây trước vẫn dùng được", async () => {
    const u = await account();
    const s = await session(u);
    assert.equal((await terminate(hr, u.employeeId, day(5))).status, 200);
    assert.equal(await me(s), 200, "trước ngày nghỉ vẫn làm việc bình thường");
    assert.deepEqual(await state(u.employeeId), {
      terminated_on: day(5),
      offboarded: false,
      disabled: false,
      sessions: 1,
      grants: 1,
      shifts: 0,
      audits: 0,
    });
    const midnight = vn(day(5), "00:00:00");
    const second = new Date(midnight.getTime() - 1000);
    assert.ok(await loadActor(db.app, u.userId, second));
    assert.equal(await loadActor(db.app, u.userId, midnight), null);
    // Phiên: kéo hạn trượt để chỉ còn điều kiện nghỉ việc quyết định.
    await db.admin.query(
      "UPDATE session SET idle_expires_at = $2, absolute_expires_at = $2 WHERE user_id = $1",
      [u.userId, new Date(midnight.getTime() + MS_PER_DAY)],
    );
    const token = s.cookie.split("=").slice(1).join("=");
    assert.ok(await resolveSession(db.app, token, second));
    assert.equal(await resolveSession(db.app, token, midnight), null);
  });

  test("S-ID-33: đã tới ngày mà chưa đóng — phiên cũ, đăng nhập mới và thử thách TOTP đều 401", async () => {
    const boss = await account([{ role: "executive", scopeType: "company" }]);
    const s = await session(boss);
    const st = await totpStateOf(boss.email);
    await db.admin.query("UPDATE app_user SET totp_last_step_seq = NULL WHERE id = $1", [boss.userId]);
    const login = () =>
      loginHandler(req("POST", "/api/app/auth/login", { body: { email: boss.email, password: PASSWORD } }));
    const { challenge } = (await (await login()).json()) as { challenge: string };
    // Ghi thẳng DB = worker và đường HTTP chưa đóng gì.
    await db.admin.query("UPDATE employee SET terminated_on = $2 WHERE id = $1", [boss.employeeId, day(0)]);
    assert.equal(await me(s), 401);
    assert.equal((await login()).status, 401);
    const code = await nextTotpCode(st.secret!, null);
    const mfa = await mfaHandler(req("POST", "/api/app/auth/mfa", { body: { challenge, code } }));
    assert.equal(mfa.status, 401);
    assert.deepEqual(await usersOfEmployees(db.app, org.companyId, [boss.employeeId]), []);
  });

  test("S-ID-34: ngày đã tới → đóng ngay trong cùng giao dịch: tài khoản, phiên, vai trò, ca; ca cũ và ca có công giữ nguyên", async () => {
    const u = await account([
      { role: "employee", scopeType: "self" },
      { role: "team_lead", scopeType: "department", scopeId: org.deptId },
    ]);
    const s = await session(u);
    for (const d of [day(-3), day(0), day(1), day(9)]) await shift(u.employeeId, d);
    const r = await terminate(hrBranch, u.employeeId, day(-1));
    assert.equal(r.status, 200, await r.clone().text());
    assert.deepEqual(await r.json(), { closed: true });
    assert.equal(await me(s), 401);
    assert.deepEqual(await state(u.employeeId), {
      terminated_on: day(-1),
      offboarded: true,
      disabled: true,
      sessions: 0,
      grants: 0,
      shifts: 1,
      audits: 1,
    });
    const log = await db.admin.query<{
      action: string;
      reason: string | null;
      actor_user_id: string;
      after: object;
    }>(
      "SELECT action, reason, actor_user_id, after FROM audit_event WHERE object_id = ANY($1::text[]) AND action LIKE ANY(ARRAY['employee.%', 'user.disable']) ORDER BY seq",
      [[u.employeeId, u.userId]],
    );
    const rows = log.rows.filter((x) => x.action !== "employee.create");
    assert.deepEqual(
      rows.map((x) => [x.action, x.actor_user_id]),
      [
        ["employee.terminate", hrBranch.userId],
        ["user.disable", hrBranch.userId],
        ["employee.offboard", hrBranch.userId],
      ],
    );
    assert.equal(rows[0]!.reason, "Hết hợp đồng");
    assert.deepEqual(rows[2]!.after, { account_disabled: true, grants_revoked: 2, shifts_removed: 3 });
    // Đặt lần hai, huỷ: đều không được nữa.
    assert.equal(await codeOf(await terminate(hr, u.employeeId, day(3))), "INVALID_STATE");
    assert.equal(await codeOf(await cancel(hr, u.employeeId)), "INVALID_STATE");
  });

  test("S-ID-34: giao ca và cho nghỉ việc cùng lúc, hai HR cùng lưu — không ca nào lọt sau ngày nghỉ, không khoá chéo", async () => {
    for (let i = 0; i < 6; i++) {
      const u = await account();
      const version = await versionOf(u.employeeId);
      const [assigned, a, b] = await Promise.all([
        post(postShifts, hr, "/api/app/attendance/shifts", {
          employee_ids: [u.employeeId],
          shift_template_id: tpl,
          worksite_id: null,
          from: day(1),
          to: day(4),
        }),
        terminate(hr, u.employeeId, day(0), version),
        terminate(hrBranch, u.employeeId, day(0), version),
      ]);
      assert.ok([201, 422].includes(assigned.status), `giao ca: ${assigned.status}`);
      assert.deepEqual([a.status, b.status].sort(), [200, 409]);
      assert.equal((await state(u.employeeId)).shifts, 0);
    }
  });

  test("S-ID-35: quản trị hệ thống cuối cùng, HR với quản trị hệ thống, tự cho mình nghỉ", async () => {
    assert.equal(await codeOf(await terminate(hr, hr.employeeId, day(5))), "SELF_ACCOUNT");
    assert.equal(await codeOf(await terminate(hr, hr.employeeId.toUpperCase(), day(5))), "SELF_ACCOUNT");
    const last = await terminate(hr, both.employeeId, day(5));
    assert.equal(last.status, 403, "HR không loại được quản trị hệ thống");
    assert.match(await last.text(), /quản trị hệ thống/);
    const run = (by: S, target: string, date: string) =>
      withTx(async (tx) =>
        terminateEmployee(tx, await actor(by), target, {
          date,
          reason: "x",
          version: await versionOf(target),
        }),
      ).then(
        () => "ok",
        (e: { code?: string }) => e.code,
      );
    // Người thứ hai còn grant nhưng hết hạn TRƯỚC ngày nghỉ của người kia: không tính là "còn lại".
    const second = await session(
      await account([
        { role: "hr", scopeType: "company" },
        { role: "sysadmin", scopeType: "company" },
      ]),
    );
    const until = (id: string, at: Date | null) =>
      db.admin.query("UPDATE role_grant SET valid_to = $2 WHERE user_id = $1 AND role = 'sysadmin'", [
        id,
        at,
      ]);
    await until(second.userId, vn(day(4), "00:00:00"));
    assert.equal(await run(second, both.employeeId, day(5)), "LAST_SYSADMIN");
    await until(second.userId, null);
    assert.equal(await run(second, both.employeeId, day(5)), "ok");
    // `both` đã có ngày nghỉ (tương lai) nên không còn là chỗ dựa: người thứ hai không nghỉ, không bị thu hồi được.
    assert.equal(await run(both, second.employeeId, day(9)), "LAST_SYSADMIN");
    const g = await db.admin.query<{ id: string }>(
      "SELECT id FROM role_grant WHERE user_id = $1 AND role = 'sysadmin'",
      [second.userId],
    );
    const revoke = await post(postGrantRevoke, both, `/api/app/grants/${g.rows[0]!.id}/revoke`, {
      reason: "x",
    });
    assert.equal(await codeOf(revoke), "LAST_SYSADMIN");
    // Huỷ lịch nghỉ trả lại quản trị hệ thống: cùng luật với đặt lịch, HR không có access.manage thì không được.
    assert.equal((await cancel(hr, both.employeeId)).status, 403);
    assert.equal((await state(both.employeeId)).terminated_on, day(5));
    assert.equal((await cancel(second, both.employeeId)).status, 200);
  });

  test("api5-bfla api1-bola POST /api/app/org/employees/[id]/terminate, POST /api/app/org/employees/[id]/cancel-termination: ngoài phạm vi 403, công ty khác 404, bản cũ 409", async () => {
    const worker = await session(await account());
    const far = await account(undefined, { departmentId: sgDept });
    const theirs = await account(undefined, { companyId: foreign.companyId, departmentId: foreign.deptId });
    for (const s of [worker, hrBranch]) {
      assert.equal((await terminate(s, far.employeeId, day(5))).status, 403);
      assert.equal((await cancel(s, far.employeeId)).status, 403);
    }
    assert.equal((await terminate(hr, theirs.employeeId, day(5))).status, 404);
    assert.equal((await cancel(hr, theirs.employeeId)).status, 404);
    assert.equal(await codeOf(await terminate(hr, far.employeeId, day(5), 99)), "VERSION_CONFLICT");
    const bad = await post(postEmployeeTerminate, hr, `${EMP}/${far.employeeId}/terminate`, {
      terminated_on: null,
      reason: " ",
      version: 1,
    });
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /Vui lòng chọn ngày nghỉ việc/);
    const none = await meHandler(req("GET", "/api/app/me"));
    assert.equal(none.status, 401);
    const anon = await postEmployeeTerminate(
      req("POST", `${EMP}/${far.employeeId}/terminate`, { body: { terminated_on: day(1) } }),
    );
    assert.equal(anon.status, 401);
    assert.equal((await state(far.employeeId)).terminated_on, null);
  });

  test("S-ID-36: worker đóng đúng một lần kể cả hai lượt song song; người chưa tới ngày không bị đụng", async () => {
    const due = await account();
    const later = await account();
    await session(due);
    for (const [u, d] of [
      [due, day(3)],
      [later, day(4)],
    ] as const) {
      assert.equal((await terminate(hr, u.employeeId, d)).status, 200);
      await shift(u.employeeId, day(8));
    }
    // Vai trò cấp sau khi đã hẹn ngày nghỉ, hiệu lực trong tương lai: vẫn bị thu hồi khi đóng.
    await withTx((tx) =>
      grantRole(tx, SYSTEM_ACTOR, org.companyId, {
        userId: due.userId,
        role: "team_lead",
        scopeType: "self",
        validFrom: vn(day(6), "00:00:00"),
      }),
    );
    const before = await closeDueOffboardings(db.app, new Date(vn(day(3), "00:00:00").getTime() - 1000));
    assert.equal((await state(due.employeeId)).offboarded, false);
    const at = vn(day(3), "00:00:30");
    const n = await Promise.all([closeDueOffboardings(db.app, at), closeDueOffboardings(db.app, at)]);
    assert.equal(n[0]! + n[1]!, 1, `đã đóng ${before} người khác trước đó`);
    assert.equal(await closeDueOffboardings(db.app, at), 0);
    assert.deepEqual(await state(due.employeeId), {
      terminated_on: day(3),
      offboarded: true,
      disabled: true,
      sessions: 0,
      grants: 0,
      shifts: 0,
      audits: 1,
    });
    const other = await state(later.employeeId);
    assert.deepEqual([other.offboarded, other.disabled, other.grants, other.shifts], [false, false, 1, 1]);
    const log = await db.admin.query(
      "SELECT actor_user_id FROM audit_event WHERE object_id = $1 AND action = 'employee.offboard'",
      [due.employeeId],
    );
    assert.equal(log.rows[0].actor_user_id, null, "hệ thống tự đóng");
  });

  test("S-ID-36: việc định kỳ của worker — một lượt lỗi không dừng vòng; huỷ thì xong lượt rồi thoát", async () => {
    const ctl = new AbortController();
    let runs = 0;
    await runEvery(ctl.signal, 1, "thử", () => {
      runs++;
      if (runs === 3) ctl.abort();
      return Promise.reject(new Error("lỗi tạm"));
    });
    assert.equal(runs, 3);
  });

  test("S-ID-37: huỷ trước ngày thì như cũ; ngày trước ngày vào làm hoặc trước lần vào ca → 422, giờ ra ca đêm thì không cản", async () => {
    const u = await account();
    const s = await session(u);
    await shift(u.employeeId, day(8));
    assert.equal(await codeOf(await cancel(hr, u.employeeId)), "INVALID_STATE");
    assert.equal((await terminate(hr, u.employeeId, day(2))).status, 200);
    assert.equal((await cancel(hr, u.employeeId)).status, 200);
    assert.equal(await me(s), 200);
    const st = await state(u.employeeId);
    assert.deepEqual([st.terminated_on, st.grants, st.shifts, st.sessions], [null, 1, 1, 1]);
    // Đã tới ngày nhưng worker chưa đóng: cũng không huỷ được.
    await db.admin.query("UPDATE employee SET terminated_on = $2 WHERE id = $1", [u.employeeId, day(0)]);
    assert.equal(await codeOf(await cancel(hr, u.employeeId)), "INVALID_STATE");
    await db.admin.query("UPDATE employee SET terminated_on = NULL, hired_on = $2 WHERE id = $1", [
      u.employeeId,
      day(-20),
    ]);
    assert.equal((await terminate(hr, u.employeeId, day(-21))).status, 422);
    // Gõ nhầm năm: ngày nghỉ quá xa làm lượt lưu giữ xoá liên hệ, không hoàn lại được.
    const old = await account();
    const far = await terminate(hr, old.employeeId, day(-91));
    assert.equal(far.status, 422);
    assert.match(await far.text(), /90 ngày/);
    assert.equal((await terminate(hr, old.employeeId, day(-90))).status, 200);
    const event = (kind: "in" | "out", at: Date) =>
      recordEvent(
        db.app,
        { userId: u.userId, companyId: org.companyId, employeeId: u.employeeId },
        { idempotencyKey: randomUUID(), kind, deviceTime: at, source: "gps" },
        at,
      );
    await event("in", vn(day(-3), "22:00:00"));
    await event("out", vn(day(-2), "06:00:00"));
    assert.equal((await terminate(hr, u.employeeId, day(-3))).status, 422, "còn vào ca tối hôm đó");
    assert.equal((await terminate(hr, u.employeeId, day(-2))).status, 200, "chỉ ra ca vào sáng ngày nghỉ");
  });

  test("S-ID-38: bàn giao liệt kê đủ loại, đếm đúng, cắt 20 mục; giao lại xong thì hết", async () => {
    const u = await account();
    const heir = await account();
    const reviewer = await account();
    const exec = await account([{ role: "executive", scopeType: "company" }]);
    const boss = await actor(exec);
    // Vừa nhân sự vừa lãnh đạo: đọc được dự án. Mọi vai trò khác xem ở test phạm vi bên dưới.
    const wide = await account([
      { role: "hr", scopeType: "company" },
      { role: "executive", scopeType: "company" },
      { role: "sales", scopeType: "company" },
    ]);
    const viewAs = async (by: { userId: string }) => {
      const a = await actor(by);
      return handoverOf(db.app, a, (await getEmployee(db.app, a, u.employeeId))!);
    };
    const view = () => viewAs(wide);
    assert.deepEqual(await view(), []);
    const projectId = await withTx(async (tx) => {
      const p = await createProject(tx, boss, {
        code: `P-${uniq()}`,
        name: "Bàn giao",
        managerEmployeeId: u.employeeId,
      });
      const mine = (await loadActor(tx, u.userId))!;
      for (const m of [u, heir, reviewer]) await addMember(tx, mine, p, m.employeeId);
      const task = (title: string, responsible: string, by: string) =>
        createTask(tx, mine, {
          projectId: p,
          title,
          responsibleEmployeeId: responsible,
          reviewerEmployeeId: by,
          acceptanceCriteria: "Xong",
        });
      for (let i = 0; i < 21; i++) await task(`Việc ${i}`, u.employeeId, reviewer.employeeId);
      await task("Chờ nghiệm thu", heir.employeeId, u.employeeId);
      const done = await task("Đã xong", u.employeeId, reviewer.employeeId);
      await tx.query("UPDATE task SET status = 'cancelled' WHERE id = $1", [done]);
      return p;
    });
    const report = (fullName: string, departmentId: string) =>
      withTx(async (tx) => {
        const id = await createEmployee(tx, SYSTEM_ACTOR, org.companyId, { code: uniq(), fullName });
        await assignEmployment(tx, SYSTEM_ACTOR, org.companyId, id, {
          departmentId,
          managerEmployeeId: u.employeeId,
          validFrom: "2026-01-01",
        });
        return id;
      });
    await report("Cấp dưới", org.deptId);
    await report("Người Sài Gòn", sgDept);
    const leaveType = (
      await db.admin.query(
        "INSERT INTO leave_type (company_id, code, name, requires_balance) VALUES ($1, 'P-BG', 'Phép', false) RETURNING id",
        [org.companyId],
      )
    ).rows[0].id;
    for (const [status, from, to] of [
      ["pending", day(1), day(1)],
      ["approved", day(2), day(12)],
      ["approved", day(-9), day(-8)],
    ])
      await db.admin.query(
        `INSERT INTO leave_request (company_id, employee_id, leave_type_id, start_at, end_at, minutes, status, created_by_user_id)
         VALUES ($1, $2, $3, $4, $5, 480, $6, $7)`,
        [
          org.companyId,
          u.employeeId,
          leaveType,
          vn(from!, "08:00:00"),
          vn(to!, "17:00:00"),
          status,
          u.userId,
        ],
      );
    for (const [d, status] of [
      [day(9), "approved"],
      [day(10), "approved"],
      [day(12), "pending"],
    ])
      await ot(u, d!, 60, status);
    await shift(u.employeeId, day(-4));
    await shift(u.employeeId, day(11));
    // Từ ngày 20 thuộc chi nhánh khác: ca sau đó ngoài phạm vi của nhân sự chi nhánh hiện tại.
    await withTx((tx) =>
      assignEmployment(tx, SYSTEM_ACTOR, org.companyId, u.employeeId, {
        departmentId: sgDept,
        validFrom: day(20),
      }),
    );
    await shift(u.employeeId, day(21));
    await db.admin.query("INSERT INTO inquiry_route (company_id, assignee_user_id) VALUES ($1, $2)", [
      org.companyId,
      u.userId,
    ]);
    assert.equal((await terminate(hr, u.employeeId, day(10))).status, 200);
    const seen = new Map((await view()).map((g) => [g.kind, g]));
    const total = (k: HandoverKind) => seen.get(k)?.total ?? 0;
    assert.deepEqual(
      [...seen.keys()].map((k) => [k, total(k)]),
      [
        ["tasks", 21],
        ["reviews", 1],
        ["projects", 1],
        ["reports", 2],
        ["requests", 2],
        ["leaves", 1],
        ["overtime", 1],
        ["shifts", 2],
        ["routes", 1],
      ],
    );
    assert.ok([...seen.values()].every((g) => g.hidden === 0));
    // Nhân sự chi nhánh: đủ số lượng, nhưng không thấy tên dự án, việc, người và ca ngoài phạm vi.
    const limited = await viewAs(hrBranch);
    assert.deepEqual(
      limited.map((g) => [g.kind, g.total, g.hidden, g.items.length]),
      [
        ["tasks", 21, 21, 0],
        ["reviews", 1, 1, 0],
        ["projects", 1, 1, 0],
        ["reports", 2, 1, 1],
        ["requests", 2, 0, 2],
        ["leaves", 1, 0, 1],
        ["overtime", 1, 0, 1],
        ["shifts", 2, 1, 1],
        ["routes", 1, 1, 0],
      ],
    );
    assert.doesNotMatch(JSON.stringify(limited), /Việc|Chờ nghiệm thu|Bàn giao|Sài Gòn/);
    // Người xem không gắn hồ sơ nhân viên: mục dự án vẫn được đếm là bị che, không lẫn vào "còn mục khác".
    const bare = await seedUser(org.companyId, {
      withEmployee: false,
      grants: [{ role: "hr", scopeType: "company" }],
    });
    assert.deepEqual(
      (await viewAs(bare)).slice(0, 3).map((g) => [g.kind, g.total, g.hidden, g.items.length]),
      [
        ["tasks", 21, 21, 0],
        ["reviews", 1, 1, 0],
        ["projects", 1, 1, 0],
      ],
    );
    assert.equal(seen.get("tasks")!.items.length, 20);
    assert.match(seen.get("reports")!.items.join(), /Cấp dưới/);
    await db.admin.query("UPDATE project SET manager_employee_id = $2 WHERE id = $1", [
      projectId,
      heir.employeeId,
    ]);
    await db.admin.query("UPDATE task SET responsible_employee_id = $2 WHERE responsible_employee_id = $1", [
      u.employeeId,
      heir.employeeId,
    ]);
    const left = (await view()).map((g) => g.kind);
    assert.equal(left.includes("tasks") || left.includes("projects"), false);
  });

  test("S-ID-38: giao cấp dưới cho quản lý mới SAU ngày nghỉ qua màn hình phân công thì nhóm đó hết", async () => {
    const u = await account();
    const heir = await account();
    const report = await withTx(async (tx) => {
      const id = await createEmployee(tx, SYSTEM_ACTOR, org.companyId, { code: uniq(), fullName: "Ở lại" });
      const current = await assignEmployment(tx, SYSTEM_ACTOR, org.companyId, id, {
        departmentId: org.deptId,
        managerEmployeeId: u.employeeId,
        validFrom: "2026-01-01",
      });
      return { id, current };
    });
    assert.equal((await terminate(hr, u.employeeId, day(-10))).status, 200);
    const kinds = async () => {
      const a = await actor(hr);
      return (await handoverOf(db.app, a, (await getEmployee(db.app, a, u.employeeId))!)).map((g) => g.kind);
    };
    assert.deepEqual(await kinds(), ["reports"]);
    const { rows } = await db.admin.query("SELECT code FROM employee WHERE id = $1", [heir.employeeId]);
    const r = await post(postAssignment, hr, `${EMP}/${report.id}/assignments`, {
      department_id: org.deptId,
      title: null,
      manager_code: rows[0].code,
      valid_from: day(0),
      current_id: report.current,
    });
    assert.equal(r.status, 201, await r.clone().text());
    assert.deepEqual(await kinds(), []);
  });

  test("S-ID-39: sổ phép vẫn liệt kê người đã nghỉ còn số dư hoặc còn đơn sau ngày nghỉ; hết việc thì thôi", async () => {
    const type = (
      await db.admin.query(
        "INSERT INTO leave_type (company_id, code, name, requires_balance) VALUES ($1, 'P-SO', 'Phép', true) RETURNING id",
        [org.companyId],
      )
    ).rows[0].id;
    const post = (id: string, minutes: number) =>
      db.admin.query(
        "INSERT INTO leave_ledger (company_id, employee_id, leave_type_id, entry_type, minutes, reason) VALUES ($1, $2, $3, 'adjustment', $4, 'x')",
        [org.companyId, id, type, minutes],
      );
    const owed = await account();
    const booked = await account();
    const clear = await account();
    await post(owed.employeeId, 480);
    await db.admin.query(
      `INSERT INTO leave_request (company_id, employee_id, leave_type_id, start_at, end_at, minutes, status, created_by_user_id)
       VALUES ($1, $2, $3, $4, $5, 480, 'approved', $6)`,
      [org.companyId, booked.employeeId, type, vn(day(3), "08:00:00"), vn(day(3), "17:00:00"), booked.userId],
    );
    // `clear` nghỉ đúng hôm nay: ngày đầu tiên không còn làm, không còn gì phải xử lý.
    for (const u of [owed, booked, clear])
      assert.equal((await terminate(hr, u.employeeId, day(0))).status, 200);
    const listed = async (on: string) => {
      const page = await listBalances(db.app, await actor(hr), type, on, { limit: 200, offset: 0 });
      return [owed, booked, clear].map((u) => page.items.some((x) => x.employeeId === u.employeeId));
    };
    for (const on of [day(0), day(1)]) assert.deepEqual(await listed(on), [true, true, false], on);
    await post(owed.employeeId, -480);
    await db.admin.query("UPDATE leave_request SET status = 'cancelled' WHERE employee_id = $1", [
      booked.employeeId,
    ]);
    assert.deepEqual(await listed(day(0)), [false, false, false]);
  });

  test("S-ID-39: kỳ công của người đã nghỉ vẫn khoá được; ẩn danh sau đủ 10 năm từ ngày nghỉ", async () => {
    const u = await account();
    const d1 = "2026-09-01";
    await shift(u.employeeId, d1);
    await shift(u.employeeId, "2026-09-02");
    for (const [kind, time] of [
      ["in", "08:00:00"],
      ["out", "17:00:00"],
    ] as const)
      await recordEvent(
        db.app,
        { userId: u.userId, companyId: org.companyId, employeeId: u.employeeId },
        { idempotencyKey: randomUUID(), kind, deviceTime: vn(d1, time), source: "gps" },
        vn(d1, time),
      );
    // OT và phép đã duyệt trước khi biết ngày nghỉ: ngày còn làm thì tính, từ ngày nghỉ thì không.
    await ot(u, d1, 60);
    await ot(u, "2026-09-02", 90);
    await ot(u, "2026-09-05", 120);
    await db.admin.query(
      `INSERT INTO leave_request (company_id, employee_id, leave_type_id, start_at, end_at, minutes, status, created_by_user_id)
       SELECT $1, $2, t.id, $4, $5, 480, 'approved', $3 FROM (SELECT id FROM leave_type WHERE company_id = $1 LIMIT 1) t`,
      [org.companyId, u.employeeId, u.userId, vn("2026-09-03", "08:00:00"), vn("2026-09-03", "17:00:00")],
    );
    const by = await actor(hr);
    // Đồng hồ cố định: route không nhận ngày nghỉ quá 90 ngày trước hôm nay.
    const { closed } = await withTx(async (tx) =>
      terminateEmployee(
        tx,
        by,
        u.employeeId,
        { date: "2026-09-02", reason: "Hết hợp đồng", version: await versionOf(u.employeeId) },
        vn("2026-09-10", "09:00:00"),
      ),
    );
    assert.equal(closed, true);
    const periodId = await withTx((tx) =>
      createPeriod(tx, by, { code: "2026-09", startDate: "2026-09-01", endDate: "2026-09-30" }),
    );
    await walkToHrClosed(by, periodId);
    await withTx((tx) => lockPeriod(tx, by, periodId));
    const lines = await db.admin.query(
      "SELECT business_date, status, present_minutes, ot_approved_minutes, leave_minutes FROM period_line WHERE period_id = $1 AND employee_id = $2",
      [periodId, u.employeeId],
    );
    assert.deepEqual(
      lines.rows.map((l) => [
        l.business_date,
        l.status,
        l.present_minutes,
        l.ot_approved_minutes,
        l.leave_minutes,
      ]),
      [[d1, "ok", 480, 60, 0]],
      "từ ngày nghỉ không có dòng vắng, OT hay phép",
    );
    const name = async () =>
      (await db.admin.query("SELECT full_name FROM employee WHERE id = $1", [u.employeeId])).rows[0]
        .full_name;
    const before = await name();
    await runRetention({ pool: db.app, now: vn("2036-09-01", "12:00:00") });
    assert.equal(await name(), before, "chưa đủ 10 năm");
    await runRetention({ pool: db.app, now: vn("2036-09-05", "12:00:00") });
    assert.notEqual(await name(), before);
  });
});
