// Thứ tự khoá với khoá audit của công ty: khoá dòng nghiệp vụ TRƯỚC, audit SAU. Mỗi ca xếp hai thao tác đúng thứ tự từng gây
// khoá chéo 40P01 (một bên nhận 500) rồi đòi cả hai cùng xong.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { createLeaveType, postLedgerBatch } from "../../lib/attendance/leave-admin.ts";
import { SYSTEM_ACTOR, type ActorContext } from "../../lib/authz/index.ts";
import { loadActor } from "../../lib/authz/load.ts";
import { withTx, type Queryable } from "../../lib/db/index.ts";
import { diskStorage, setStorage } from "../../lib/files/storage.ts";
import { loginHandler } from "../../lib/identity/routes.ts";
import { postUserReset } from "../../lib/identity/user-routes.ts";
import { createUser } from "../../lib/identity/users.ts";
import { localDate } from "../../lib/nen/time.ts";
import { assignEmployment, createEmployee } from "../../lib/org/index.ts";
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
import { outcome, queuedOnAudit } from "../helpers/locks.ts";

setTestEnv();
const PDF = Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");

describe("thứ tự khoá: dòng nghiệp vụ trước, audit sau", () => {
  let db: TestDb;
  let org: Awaited<ReturnType<typeof seedCompany>>;
  const actorOf = async (userId: string): Promise<ActorContext> => (await loadActor(db.app, userId))!;
  const user = (role: "hr" | "executive" | "employee") =>
    seedUser(org.companyId, { grants: [{ role, scopeType: role === "employee" ? "self" : "company" }] });
  const session = async (email: string) => {
    const r = await loginThrough(email);
    assert.equal(r.status, 200);
    return { cookie: cookieFrom(r), csrf: ((await r.json()) as { csrf_token: string }).csrf_token };
  };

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
    const s = await session(hr.email);
    await db.admin.query("UPDATE app_user SET totp_last_step_seq = NULL WHERE id = $1", [hr.userId]);
    const totp = await nextTotpCode((await totpStateOf(hr.email)).secret!, null);
    const [reset, login] = await queuedOnAudit(
      db,
      org.companyId,
      () =>
        postUserReset(
          req("POST", `/api/app/users/${target.userId}/reset-password`, {
            ...s,
            body: { current_password: PASSWORD, totp },
          }),
        ).then((r) => r.status),
      () =>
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
});
