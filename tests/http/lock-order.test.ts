// Thứ tự khoá với khoá audit của công ty: khoá dòng nghiệp vụ TRƯỚC, audit SAU. Mỗi ca xếp hai thao tác đúng thứ tự từng gây
// khoá chéo 40P01 (một bên nhận 500) rồi đòi cả hai cùng xong.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { createLeaveType, postLedgerBatch, updateLeaveType } from "../../lib/attendance/leave-admin.ts";
import { SYSTEM_ACTOR, type ActorContext } from "../../lib/authz/index.ts";
import { loadActor } from "../../lib/authz/load.ts";
import { withTx, type Queryable } from "../../lib/db/index.ts";
import { diskStorage, setStorage } from "../../lib/files/storage.ts";
import { loginHandler } from "../../lib/identity/routes.ts";
import { postUserReset } from "../../lib/identity/user-routes.ts";
import { createUser } from "../../lib/identity/users.ts";
import { COLUMNS, importInitial, type ImportKind } from "../../lib/import/index.ts";
import { localDate } from "../../lib/nen/time.ts";
import { assignEmployment, createDepartment, createEmployee } from "../../lib/org/index.ts";
import {
  postAssignment,
  postDepartmentUpdate,
  postEmployee,
  postEmployeeUpdate,
} from "../../lib/org/routes.ts";
import { completeRequest, insertRequest } from "../../lib/privacy/index.ts";
import { postDeleteOwnAccount } from "../../lib/privacy/routes.ts";
import { SELF_DELETE_CONFIRM } from "../../lib/privacy/self-delete.pure.ts";
import { removeMember } from "../../lib/work/plan.ts";
import { postEvidenceFile } from "../../lib/work/routes.ts";
import { addMember, createProject, createTask, updateTask } from "../../lib/work/tasks.ts";
import { logTime } from "../../lib/work/timesheet.ts";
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
  TEST_ORIGIN,
  totpStateOf,
} from "../helpers/fixtures.ts";
import { outcome, queuedOn, queuedOnAudit } from "../helpers/locks.ts";
import { waitFor } from "../helpers/wait.ts";

setTestEnv();
const PDF = Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

describe("thứ tự khoá: dòng nghiệp vụ trước, audit sau", () => {
  let db: TestDb;
  let org: Awaited<ReturnType<typeof seedCompany>>;
  const actorOf = async (userId: string): Promise<ActorContext> => (await loadActor(db.app, userId))!;
  const user = (role: "hr" | "executive" | "employee" | "sysadmin") =>
    seedUser(org.companyId, { grants: [{ role, scopeType: role === "employee" ? "self" : "company" }] });
  const session = async (email: string) => {
    const r = await loginThrough(email);
    assert.equal(r.status, 200);
    return { cookie: cookieFrom(r), csrf: ((await r.json()) as { csrf_token: string }).csrf_token };
  };
  /** Đặt lại mật khẩu qua route với mã TOTP còn dùng được; trả hàm để bắt đầu đúng lúc cần. */
  const resetBy = async (by: { userId: string; email: string }, targetId: string) => {
    const s = await session(by.email);
    await db.admin.query("UPDATE app_user SET totp_last_step_seq = NULL WHERE id = $1", [by.userId]);
    const totp = await nextTotpCode((await totpStateOf(by.email)).secret!, null);
    return () =>
      postUserReset(
        req("POST", `/api/app/users/${targetId}/reset-password`, {
          ...s,
          body: { current_password: PASSWORD, totp },
        }),
      ).then((r) => r.status);
  };
  const reassign = (employeeId: string) =>
    withTx((tx) =>
      assignEmployment(tx, SYSTEM_ACTOR, org.companyId, employeeId, {
        departmentId: org.otherDeptId,
        validFrom: "2026-06-01",
      }),
    ).then(() => "ok");
  /** Yêu cầu xoá còn ở `received` (chưa có người xử lý) cho một nhân viên. */
  const deleteRequest = (hrId: string, employeeId: string) =>
    withTx((tx) =>
      insertRequest(
        tx,
        { userId: hrId, companyId: org.companyId },
        { subject_type: "employee", subject_ref: employeeId, kind: "delete" },
        employeeId,
      ),
    );
  const complete = (hrId: string, requestId: string) =>
    withTx((tx) => completeRequest(tx, { userId: hrId, companyId: org.companyId }, requestId)).then(
      (r) => r.status,
    );
  const giveContact = (employeeId: string) =>
    db.admin.query("UPDATE employee SET work_email = id::text || '@x.test' WHERE id = $1", [employeeId]);

  before(async () => {
    db = await freshDb();
    org = await seedCompany();
    setStorage(diskStorage(mkdtempSync(path.join(tmpdir(), "xc-locks-"))));
  });
  after(async () => {
    setStorage(undefined);
    await db.close();
  });

  test("đặt lại mật khẩu × chính người đó đăng nhập: không bên nào 500, vẫn đủ audit xác thực lại", async () => {
    const hr = await user("hr");
    const target = await user("employee");
    const [reset, login] = await queuedOnAudit(db, org.companyId, await resetBy(hr, target.userId), () =>
      loginHandler(
        req("POST", "/api/app/auth/login", { body: { email: target.email, password: PASSWORD } }),
      ).then((r) => r.status),
    );
    // Đăng nhập xếp sau: mật khẩu cũ vừa bị thay nên 401, không phải 500 và không cấp phiên.
    assert.deepEqual([outcome(reset), outcome(login)], [200, 401]);
    const { rows } = await db.admin.query<{ action: string }>(
      "SELECT action FROM audit_event WHERE actor_user_id = $1 AND action IN ('auth.reauth', 'auth.set_password')",
      [hr.userId],
    );
    assert.deepEqual(rows.map((r) => r.action).sort(), ["auth.reauth", "auth.set_password"]);
  });

  for (const other of ["sửa việc", "khai giờ"] as const)
    test(`nộp tệp bằng chứng × ${other} trên cùng việc: cả hai xong`, async () => {
      const exec = await user("executive");
      const worker = await user("employee");
      const reviewer = await user("employee");
      const boss = await actorOf(exec.userId);
      const me = await actorOf(worker.userId);
      const taskId = await withTx(async (tx) => {
        const projectId = await createProject(tx, boss, {
          code: randomUUID().slice(0, 8),
          name: "Khoá",
          managerEmployeeId: exec.employeeId!,
        });
        for (const u of [worker, reviewer]) await addMember(tx, boss, projectId, u.employeeId!);
        return createTask(tx, boss, {
          projectId,
          title: "Việc",
          responsibleEmployeeId: worker.employeeId!,
          reviewerEmployeeId: reviewer.employeeId!,
          acceptanceCriteria: "Xong",
        });
      });
      const s = await session(worker.email);
      const form = new FormData();
      form.set("file", new File([new Uint8Array(PDF)], "a.pdf"));
      const upload = () =>
        postEvidenceFile(
          new Request(`${TEST_ORIGIN}/api/app/tasks/${taskId}/evidence-file`, {
            method: "POST",
            headers: {
              origin: TEST_ORIGIN,
              cookie: s.cookie,
              "x-csrf-token": s.csrf,
              "idempotency-key": randomUUID(),
            },
            body: form,
          }),
        ).then((r) => r.status);
      const [up, rest] = await queuedOnAudit(db, org.companyId, upload, () =>
        withTx<unknown>((tx) =>
          other === "sửa việc"
            ? updateTask(tx, boss, taskId, 1, { priority: 3 })
            : logTime(tx, me, { taskId, businessDate: localDate(new Date()), minutes: 30 }),
        ).then(() => "ok"),
      );
      assert.deepEqual([outcome(up), outcome(rest)], [201, "ok"]);
      const n = await db.admin.query("SELECT 1 FROM task_evidence WHERE task_id = $1", [taskId]);
      assert.equal(n.rowCount, 1);
    });

  for (const [name, minutes, other] of [
    ["cộng phép × đổi phân công", 60, "assign"],
    ["điều chỉnh âm × đổi phân công", -1, "assign"],
    ["cộng phép × tạo tài khoản", 60, "account"],
  ] as const)
    test(`S-AT-34 lô ${name} của người sau trong lô: cả hai xong`, async () => {
      const hr = await user("hr");
      const h = await actorOf(hr.userId);
      const people: { id: string; code: string }[] = [];
      for (let i = 0; i < 3; i++) {
        const code = `K-${randomUUID().slice(0, 8)}`;
        const id = await withTx(async (tx) => {
          const e = await createEmployee(tx, SYSTEM_ACTOR, org.companyId, { code, fullName: code });
          await assignEmployment(tx, SYSTEM_ACTOR, org.companyId, e, {
            departmentId: org.deptId,
            validFrom: "2026-01-01",
          });
          return e;
        });
        people.push({ id, code });
      }
      const leaveTypeId = await withTx((tx) =>
        createLeaveType(tx, h, {
          code: randomUUID().slice(0, 8),
          name: "Phép",
          paid: true,
          requiresBalance: true,
        }),
      );
      const batch = (m: number) =>
        withTx((tx) =>
          postLedgerBatch(tx, h, {
            employeeIds: people.map((p) => p.id),
            leaveTypeId,
            entryType: m > 0 ? "accrual" : "adjustment",
            minutes: m,
            reason: "Thử khoá",
          }),
        );
      if (minutes < 0) await batch(600);
      const last = [...people].sort((a, b) => (a.id < b.id ? -1 : 1)).at(-1)!;
      const change = (tx: Queryable): Promise<unknown> =>
        other === "assign"
          ? assignEmployment(tx, SYSTEM_ACTOR, org.companyId, last.id, {
              departmentId: org.otherDeptId,
              validFrom: "2026-06-01",
            })
          : createUser(tx, h, {
              email: `${last.code}@x.test`,
              displayName: last.code,
              employeeCode: last.code,
            });
      const [ledger, changed] = await queuedOnAudit(
        db,
        org.companyId,
        () => batch(minutes),
        () => withTx(change).then(() => "ok"),
      );
      assert.deepEqual([outcome(ledger), outcome(changed)], [3, "ok"]);
    });

  test("HR hoàn tất yêu cầu xoá × quản trị đặt lại mật khẩu của chính HR đó: cả hai xong", async () => {
    const hr = await user("hr");
    const admin = await user("sysadmin");
    const subject = await seedUser(org.companyId);
    // Chủ thể không có tài khoản: chỉ còn cặp khoá trên dòng app_user của người xử lý.
    await db.admin.query("UPDATE app_user SET employee_id = NULL WHERE id = $1", [subject.userId]);
    const r = await deleteRequest(hr.userId, subject.employeeId!);
    const [done, reset] = await queuedOnAudit(
      db,
      org.companyId,
      () => complete(hr.userId, r.id),
      await resetBy(admin, hr.userId),
    );
    assert.deepEqual([outcome(done), outcome(reset)], ["done", 200]);
  });

  test("HR hoàn tất yêu cầu xoá: chờ khoá sysadmin của công ty khi CHƯA giữ dòng tài khoản người xử lý", async () => {
    const hr = await user("hr");
    const subject = await user("employee");
    const r = await deleteRequest(hr.userId, subject.employeeId!);
    // Vô hiệu/đặt lại tài khoản HR: giữ khoá sysadmin trước, rồi mới khoá dòng app_user của HR.
    const holder = await db.admin.connect();
    let running: Promise<string> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('grant-revoke:' || $1, 0))", [
        org.companyId,
      ]);
      running = complete(hr.userId, r.id);
      running.catch(() => undefined);
      await waitFor(
        async () =>
          (
            await db.admin.query(
              "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
            )
          ).rowCount === 1,
        "hoàn tất yêu cầu chờ khoá sysadmin",
      );
      await holder.query("SELECT 1 FROM app_user WHERE id = $1 FOR UPDATE NOWAIT", [hr.userId]);
      await holder.query("COMMIT");
      assert.equal(await running, "done");
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await running?.catch(() => undefined);
    }
  });

  test("HR hoàn tất yêu cầu xoá × đổi phân công của chủ thể: cả hai xong, liên hệ đã xoá", async () => {
    const hr = await user("hr");
    const subject = await user("employee");
    await giveContact(subject.employeeId!);
    const r = await deleteRequest(hr.userId, subject.employeeId!);
    const [done, moved] = await queuedOnAudit(
      db,
      org.companyId,
      () => complete(hr.userId, r.id),
      () => reassign(subject.employeeId!),
    );
    assert.deepEqual([outcome(done), outcome(moved)], ["done", "ok"]);
    const { rows } = await db.admin.query("SELECT work_email FROM employee WHERE id = $1", [
      subject.employeeId,
    ]);
    assert.equal(rows[0].work_email, null);
  });

  test("tự xoá tài khoản × đổi phân công của chính người đó: cả hai xong", async () => {
    const me = await user("employee");
    await giveContact(me.employeeId!);
    const s = await session(me.email);
    const [erased, moved] = await queuedOnAudit(
      db,
      org.companyId,
      () =>
        postDeleteOwnAccount(
          req("POST", "/api/app/me/delete", {
            ...s,
            headers: { "idempotency-key": randomUUID() },
            body: { password: PASSWORD, confirm: SELF_DELETE_CONFIRM },
          }),
        ).then((r) => r.status),
      () => reassign(me.employeeId!),
    );
    assert.deepEqual([outcome(erased), outcome(moved)], [200, "ok"]);
  });

  const updateBy = async (hr: { email: string }, employeeId: string, body: object) => {
    const s = await session(hr.email);
    const { rows } = await db.admin.query<{ version: number; hired_on: string | null }>(
      "SELECT version, hired_on FROM employee WHERE id = $1",
      [employeeId],
    );
    return () =>
      postEmployeeUpdate(
        req("POST", `/api/app/org/employees/${employeeId}/update`, {
          ...s,
          body: { full_name: "Tên Thật", work_email: null, phone: null, ...rows[0], ...body },
        }),
      ).then((r) => r.status);
  };

  for (const first of ["sửa họ tên", "tự xoá"] as const)
    test(`S-ID-30 sửa họ tên × người đó tự xoá tài khoản (${first} trước): không khoá chéo, tên thật không quay lại tài khoản đã xoá`, async () => {
      const hr = await user("hr");
      const me = await user("employee");
      const s = await session(me.email);
      const rename = await updateBy(hr, me.employeeId!, {});
      const erase = () =>
        postDeleteOwnAccount(
          req("POST", "/api/app/me/delete", {
            ...s,
            headers: { "idempotency-key": randomUUID() },
            body: { password: PASSWORD, confirm: SELF_DELETE_CONFIRM },
          }),
        ).then((r) => r.status);
      const order = first === "tự xoá" ? ([erase, rename] as const) : ([rename, erase] as const);
      const rs = await queuedOn(
        db,
        ["SELECT 1 FROM employee WHERE id = $1 FOR UPDATE", [me.employeeId]],
        ...order,
      );
      assert.deepEqual(rs.map(outcome), [200, 200]);
      const { rows } = await db.admin.query(
        "SELECT u.display_name, e.full_name FROM app_user u JOIN employee e ON e.id = u.employee_id WHERE u.id = $1",
        [me.userId],
      );
      assert.equal(rows[0].full_name, "Tên Thật", "hồ sơ lao động phải giữ nên họ tên vẫn sửa được");
      assert.notEqual(rows[0].display_name, "Tên Thật");
    });

  test("S-ID-32 giao ca đang ghi dở × dời ngày vào làm: lần sửa chờ rồi thấy ca, 422", async () => {
    const hr = await user("hr");
    const who = await user("employee");
    const move = await updateBy(hr, who.employeeId!, { hired_on: "2026-06-10" });
    const tpl = await db.admin.query(
      `INSERT INTO shift_template (company_id, code, name, start_time, end_time, break_minutes)
       VALUES ($1, 'HC', 'Hành chính', '08:00', '17:00', 60) RETURNING id`,
      [org.companyId],
    );
    // Cùng khoá và cùng lệnh ghi với `assignShifts`, dừng ngay trước COMMIT.
    const assigning = await db.admin.connect();
    let moving: Promise<number> | undefined;
    try {
      await assigning.query("BEGIN");
      await assigning.query("SELECT pg_advisory_xact_lock(hashtextextended('att:' || $1, 0))", [
        who.employeeId,
      ]);
      await assigning.query(
        "INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id) VALUES ($1, $2, '2026-06-01', $3)",
        [org.companyId, who.employeeId, tpl.rows[0].id],
      );
      let done = false;
      moving = move().finally(() => (done = true));
      await waitFor(
        async () =>
          done ||
          (
            await db.admin.query(
              "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
            )
          ).rowCount === 1,
        "sửa ngày vào làm chờ khoá chấm công",
      );
      await assigning.query("COMMIT");
      assert.equal(await moving, 422);
    } finally {
      await assigning.query("ROLLBACK");
      assigning.release();
      await Promise.allSettled([moving]);
    }
  });

  for (const other of ["đổi phân công", "tạo tài khoản"] as const)
    test(`tạo nhân viên × ${other} của người quản lý trực tiếp: cả hai xong`, async () => {
      const hr = await user("hr");
      const h = await actorOf(hr.userId);
      const s = await session(hr.email);
      const code = `K-${randomUUID().slice(0, 8)}`;
      const managerId = await withTx((tx) =>
        createEmployee(tx, SYSTEM_ACTOR, org.companyId, { code, fullName: code }),
      );
      const [created, changed] = await queuedOnAudit(
        db,
        org.companyId,
        () =>
          postEmployee(
            req("POST", "/api/app/org/employees", {
              ...s,
              headers: { "idempotency-key": randomUUID() },
              body: {
                code: `N-${randomUUID().slice(0, 8)}`,
                full_name: "Người mới",
                work_email: null,
                phone: null,
                hired_on: "2026-01-01",
                department_id: org.deptId,
                title: null,
                manager_code: code,
              },
            }),
          ).then((r) => r.status),
        () =>
          other === "đổi phân công"
            ? reassign(managerId)
            : withTx((tx) =>
                createUser(tx, h, { email: `${code}@x.test`, displayName: code, employeeCode: code }),
              ).then(() => "ok"),
      );
      assert.deepEqual([outcome(created), outcome(changed)], [201, "ok"]);
      const { rowCount } = await db.admin.query(
        "SELECT 1 FROM employment_history WHERE manager_employee_id = $1",
        [managerId],
      );
      assert.equal(rowCount, 1);
    });

  /** Lưu phân công đầu tiên qua route (người chưa có phân công), trả hàm để bắt đầu đúng lúc cần. */
  const assignBy = async (hr: { email: string }, employeeId: string, managerCode: string | null) => {
    const s = await session(hr.email);
    return () =>
      postAssignment(
        req("POST", `/api/app/org/employees/${employeeId}/assignments`, {
          ...s,
          body: {
            department_id: org.deptId,
            title: null,
            manager_code: managerCode,
            valid_from: "2026-01-01",
            current_id: null,
          },
        }),
      ).then((r) => r.status);
  };
  const newPerson = async () => {
    const code = `K-${randomUUID().slice(0, 8)}`;
    const id = await withTx((tx) =>
      createEmployee(tx, SYSTEM_ACTOR, org.companyId, { code, fullName: code }),
    );
    return { id, code };
  };
  // SHARE chặn lệnh ghi nhưng không chặn đọc: thao tác dừng ở lần ghi phân công, sau khi đã khoá dòng nhân viên của mình.
  const HOLD_WRITES: [string, unknown[]] = ["LOCK TABLE employment_history IN SHARE MODE", []];

  test("A nhận quản lý B × B nhận quản lý A: cả hai xong, không khoá chéo", async () => {
    const [h1, h2, a, b] = [await user("hr"), await user("hr"), await newPerson(), await newPerson()];
    const rs = await queuedOn(
      db,
      HOLD_WRITES,
      await assignBy(h1, a.id, b.code),
      await assignBy(h2, b.id, a.code),
    );
    assert.deepEqual(rs.map(outcome), [201, 201]);
  });

  test("hai HR cùng lưu phân công của một người: vẫn tuần tự, người sau 409", async () => {
    const [h1, h2, a] = [await user("hr"), await user("hr"), await newPerson()];
    const rs = await queuedOn(
      db,
      HOLD_WRITES,
      await assignBy(h1, a.id, null),
      await assignBy(h2, a.id, null),
    );
    assert.deepEqual(rs.map(outcome), [201, 409]);
  });

  test("tạo nhân viên vào một phòng ban × sửa chính phòng ban đó: cả hai xong", async () => {
    const [h1, h2] = [await user("hr"), await user("hr")];
    const departmentId = await withTx((tx) =>
      createDepartment(tx, SYSTEM_ACTOR, org.companyId, {
        code: randomUUID().slice(0, 8),
        name: "Phòng thử",
        branchId: org.branchId,
        parentId: null,
      }),
    );
    const [s1, s2] = [await session(h1.email), await session(h2.email)];
    const rs = await queuedOnAudit(
      db,
      org.companyId,
      () =>
        postEmployee(
          req("POST", "/api/app/org/employees", {
            ...s1,
            body: {
              code: `N-${randomUUID().slice(0, 8)}`,
              full_name: "Người mới",
              work_email: null,
              phone: null,
              hired_on: "2026-01-01",
              department_id: departmentId,
              title: null,
              manager_code: null,
            },
          }),
        ).then((r) => r.status),
      () =>
        postDepartmentUpdate(
          req("POST", `/api/app/org/departments/${departmentId}/update`, {
            ...s2,
            body: { version: 1, name: "Tên mới", active: true },
          }),
        ).then((r) => r.status),
    );
    assert.deepEqual(rs.map(outcome), [201, 200]);
  });

  // Lô nhập giữ khoá audit từ dòng đầu tới hết lô: mọi dòng nghiệp vụ mà các dòng CSV sau cần đều phải khoá trước đó.
  const importing = (a: ActorContext, kind: ImportKind, rows: string[][]) => () =>
    importInitial(a, {
      kind,
      batch: randomUUID(),
      data: Buffer.from([COLUMNS[kind], ...rows].map((r) => r.join(",")).join("\n")),
      apply: true,
    }).then((r) => r.status);
  const codeOf = async (table: "employee" | "department", id: string) =>
    (await db.admin.query<{ code: string }>(`SELECT code FROM ${table} WHERE id = $1`, [id])).rows[0]!.code;

  test("S-ID-67 nhập dự án × đặt lại mật khẩu của quản lý ở dòng sau: cả hai xong", async () => {
    const [exec, admin, manager] = [await user("executive"), await user("sysadmin"), await user("employee")];
    const first = await newPerson();
    const key = randomUUID().slice(0, 8);
    const rs = await queuedOnAudit(
      db,
      org.companyId,
      importing(await actorOf(exec.userId), "project", [
        [`A-${key}`, "Một", first.code, "", ""],
        [`B-${key}`, "Hai", await codeOf("employee", manager.employeeId!), "", ""],
      ]),
      await resetBy(admin, manager.userId),
    );
    assert.deepEqual([outcome(rs[0]), outcome(rs[1])], ["applied", 200]);
  });

  test("S-ID-67 nhập nhân viên × đặt lại mật khẩu của chính người chạy: cả hai xong", async () => {
    const [hr, admin] = [await user("hr"), await user("sysadmin")];
    const department = await codeOf("department", org.deptId);
    const rs = await queuedOnAudit(
      db,
      org.companyId,
      importing(await actorOf(hr.userId), "employee", [
        [`N-${randomUUID().slice(0, 8)}`, "Người mới", "", "", "2026-01-01", department, "", ""],
      ]),
      await resetBy(admin, hr.userId),
    );
    assert.deepEqual([outcome(rs[0]), outcome(rs[1])], ["applied", 200]);
  });

  test("S-ID-67 nhập số dư phép × sửa loại nghỉ ở dòng sau: cả hai xong", async () => {
    const h = await actorOf((await user("hr")).userId);
    const who = await newPerson();
    await reassign(who.id);
    const types: { id: string; code: string }[] = [];
    for (let i = 0; i < 2; i++) {
      const code = randomUUID().slice(0, 8);
      const id = await withTx((tx) =>
        createLeaveType(tx, h, { code, name: "Phép", paid: true, requiresBalance: true }),
      );
      types.push({ id, code });
    }
    const rs = await queuedOnAudit(
      db,
      org.companyId,
      importing(
        h,
        "leave_balance",
        types.map((x) => [who.code, x.code, "60"]),
      ),
      () =>
        withTx((tx) =>
          updateLeaveType(tx, h, types[1]!.id, 1, {
            name: "Tên mới",
            paid: true,
            requiresBalance: true,
            active: true,
          }),
        ).then(() => "ok"),
    );
    assert.deepEqual(rs.map(outcome), ["applied", "ok"]);
  });

  test("S-ID-67 nhập việc × gỡ thành viên ở dòng sau: lô xong, gỡ bị từ chối vì người đó vừa có việc", async () => {
    const exec = await user("executive");
    const boss = await actorOf(exec.userId);
    const [a, b] = [await newPerson(), await newPerson()];
    const code = randomUUID().slice(0, 8);
    const projectId = await withTx(async (tx) => {
      const id = await createProject(tx, boss, { code, name: "Khoá", managerEmployeeId: exec.employeeId! });
      for (const p of [a, b]) await addMember(tx, boss, id, p.id);
      return id;
    });
    const task = (title: string, who: string) => [code, title, "", who, "", "", "", "", "false", "", ""];
    const rs = await queuedOnAudit(
      db,
      org.companyId,
      importing(boss, "task", [task("Một", a.code), task("Hai", b.code)]),
      () => withTx((tx) => removeMember(tx, boss, projectId, b.id)).then(() => "ok"),
    );
    assert.deepEqual(rs.map(outcome), ["applied", "MEMBER_HAS_OPEN_TASKS"]);
  });
});
