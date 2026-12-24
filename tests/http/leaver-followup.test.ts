// Việc còn lại sau khi có người nghỉ việc: sửa công của ngày làm cuối (SPEC-attendance S-AT-79), báo nhân sự và quản lý trực tiếp
// (SPEC-identity-org S-ID-71), việc đang phối hợp (S-ID-72), đổi quản lý dự án (SPEC-work S-WK-86). Route thật, Postgres thật.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { POST as postProjectManager } from "../../app/api/app/projects/[id]/manager/route.ts";
import { adjustableEmployees } from "../../lib/attendance/scope.ts";
import { computeLines } from "../../lib/attendance/period.ts";
import { postAdjustment, postDecision } from "../../lib/attendance/request-routes.ts";
import { withTx } from "../../lib/db/index.ts";
import { closeDueOffboardings, handoverOf } from "../../lib/identity/offboarding.ts";
import { postEmployeeTerminate } from "../../lib/identity/user-routes.ts";
import { localDate } from "../../lib/nen/time.ts";
import { MS_PER_DAY } from "../../lib/nen/units.ts";
import { projectDetail } from "../../lib/work/project-read.ts";
import { postMemberRemove, postProjectUpdate } from "../../lib/work/project-routes.ts";
import { addMember, createProject, createTask } from "../../lib/work/tasks.ts";
import { runOnce } from "../../lib/worker/index.ts";
import { attendanceWorld, expectError, type Session, type World } from "../helpers/attendance.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();
const day = (n: number) => localDate(new Date(Date.now() + n * MS_PER_DAY));

describe("việc còn lại của người nghỉ việc", () => {
  let w: World;
  let exec: Session;

  const placed = async (deptId: string, managerId: string | null = null): Promise<Session> => {
    const s = await w.member([]);
    await w.db.admin.query(
      "UPDATE employment_history SET department_id = $2, manager_employee_id = $3 WHERE employee_id = $1",
      [s.employeeId, deptId, managerId],
    );
    return s;
  };
  const terminate = async (s: Session, employeeId: string, date: string) => {
    const version = (await w.db.admin.query("SELECT version FROM employee WHERE id = $1", [employeeId]))
      .rows[0].version;
    return w.post(postEmployeeTerminate, `/org/employees/${employeeId}/terminate`, s, {
      terminated_on: date,
      reason: "Hết hợp đồng",
      version,
    });
  };
  /** [người nhận, chủ đề, mã] của mọi thông báo về nhân viên này. */
  const notes = async (employeeId: string) => {
    const s = await runOnce({ batchSize: 200, now: () => new Date(Date.now() + 3_600_000) });
    assert.equal(s.dead + s.retried, 0);
    return (
      await w.db.admin.query<{ user_id: string; topic: string; code: string }>(
        "SELECT user_id, topic, code FROM notification WHERE ref_type = 'employee' AND ref_id = $1",
        [employeeId],
      )
    ).rows
      .map((r) => [r.user_id, r.topic, r.code])
      .sort();
  };
  const codeOf = async (id: string): Promise<string> =>
    (await w.db.admin.query("SELECT code FROM employee WHERE id = $1", [id])).rows[0].code;
  const project = (managerEmployeeId: string) =>
    withTx(async (tx) =>
      createProject(tx, await w.actor(exec), {
        code: `P-${randomUUID().slice(0, 6)}`,
        name: "Cầu",
        managerEmployeeId,
      }),
    );

  before(async () => {
    w = await attendanceWorld();
    exec = await w.member([{ role: "executive", scopeType: "company" }]);
  });
  after(() => w.db.close());

  test("S-AT-79 người đã nghỉ quên giờ ra ở ngày làm cuối: nhân sự chọn được và đề nghị hộ, trưởng nhóm duyệt, dòng công đủ", async () => {
    const gone = await placed(w.org.deptId);
    const last = day(-1);
    const tpl = (
      await w.db.admin.query(
        `INSERT INTO shift_template (company_id, code, name, start_time, end_time) VALUES ($1, 'CU', 'Ca', '08:00', '17:00') RETURNING id`,
        [w.org.companyId],
      )
    ).rows[0].id;
    await w.db.admin.query(
      "INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id) VALUES ($1, $2, $3, $4)",
      [w.org.companyId, gone.employeeId, last, tpl],
    );
    await w.db.admin.query(
      `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, device, status)
       VALUES ($1, $2, $3, 'x', 'in', $4, 'gps', 'd1', 'accepted')`,
      [w.org.companyId, gone.employeeId, randomUUID(), `${last}T08:00:00+07:00`],
    );
    assert.equal((await terminate(w.hr, gone.employeeId, day(0))).status, 200);
    const line = async () => (await computeLines(w.db.app, w.org.companyId, last, last, gone.employeeId))[0]!;
    assert.equal((await line()).status, "incomplete");

    const pick = async (s: Session) =>
      (await adjustableEmployees(w.db.app, await w.actor(s), { limit: 200, offset: 0 })).items.find(
        (x) => x.id === gone.employeeId,
      );
    assert.equal((await pick(w.hr))?.ended, true, "danh sách sửa công hộ có người vừa nghỉ, có đánh dấu");
    assert.equal((await pick(w.lead))?.ended, true);
    for (const s of [w.emp, w.hrOther]) assert.equal(await pick(s), undefined);

    const r = await w.post(postAdjustment, "/adjustments", w.hr, {
      employee_id: gone.employeeId,
      action: "add_event",
      new_kind: "out",
      new_at: `${last}T17:00:00+07:00`,
      reason: "bảo vệ xác nhận",
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const decide = (s: Session) =>
      w.post(postDecision, `/approvals/adjustment/${r.body.id}/approve`, s, { note: null });
    expectError(await decide(w.hr), 409, "SELF_APPROVAL");
    assert.equal((await decide(w.lead)).status, 200);
    assert.equal((await line()).status, "ok");
    // Nghỉ đã lâu thì không còn trong danh sách.
    await w.db.admin.query("UPDATE employee SET terminated_on = $2 WHERE id = $1", [
      gone.employeeId,
      day(-100),
    ]);
    assert.equal(await pick(w.hr), undefined);
  });

  test("S-ID-71 đặt ngày nghỉ → báo nhân sự khác và quản lý trực tiếp; không báo người thao tác, người nghỉ, công ty khác", async () => {
    const boss = await placed(w.org.deptId);
    const hr2 = await w.member([{ role: "hr", scopeType: "company" }]);
    const hrElsewhere = await w.member([{ role: "hr", scopeType: "department", scopeId: w.org.otherDeptId }]);
    const gone = await placed(w.org.deptId, boss.employeeId);
    const code = await codeOf(gone.employeeId);
    assert.equal((await terminate(w.hr, gone.employeeId, day(10))).status, 200);
    assert.deepEqual(
      await notes(gone.employeeId),
      [
        [hr2.userId, "employee.leaving", code],
        [boss.userId, "employee.leaving_team", code],
      ].sort(),
    );
    assert.ok(!(await notes(gone.employeeId)).some(([u]) => u === hrElsewhere.userId));

    // Tới ngày, worker đóng: còn việc treo thì báo tiếp, kể cả người đã đặt ngày.
    await project(gone.employeeId);
    await w.db.admin.query("UPDATE employee SET terminated_on = $2 WHERE id = $1", [gone.employeeId, day(0)]);
    await w.db.admin.query("DELETE FROM notification");
    await Promise.all([closeDueOffboardings(w.db.app), closeDueOffboardings(w.db.app)]);
    assert.deepEqual(
      await notes(gone.employeeId),
      [
        [hr2.userId, "employee.handover_open", code],
        [w.hr.userId, "employee.handover_open", code],
        [boss.userId, "employee.handover_open_team", code],
      ].sort(),
    );
  });

  test("S-ID-71 đóng mà không còn việc nào treo → không báo thêm", async () => {
    const gone = await placed(w.org.deptId);
    await w.db.admin.query("UPDATE employee SET terminated_on = $2 WHERE id = $1", [gone.employeeId, day(0)]);
    assert.equal(await closeDueOffboardings(w.db.app), 1);
    assert.deepEqual(await notes(gone.employeeId), []);
  });

  test("S-ID-72 bàn giao liệt kê việc đang phối hợp; đúng những việc chặn gỡ khỏi dự án", async () => {
    const pm = await w.member([]);
    const doer = await w.member([]);
    const helper = await w.member([]);
    const projectId = await project(pm.employeeId);
    await withTx(async (tx) => {
      const a = await w.actor(pm);
      await addMember(tx, a, projectId, doer.employeeId);
      await addMember(tx, a, projectId, helper.employeeId);
      const base = { projectId, responsibleEmployeeId: doer.employeeId, requiresAcceptance: false };
      await createTask(tx, a, { ...base, title: "Đổ móng", collaborators: [helper.employeeId] });
      const off = await createTask(tx, a, { ...base, title: "Đã bỏ", collaborators: [helper.employeeId] });
      await tx.query("UPDATE task SET status = 'cancelled' WHERE id = $1", [off]);
    });
    const remove = () =>
      w.post(postMemberRemove, `/projects/${projectId}/members/${helper.employeeId}/remove`, pm);
    expectError(await remove(), 409, "MEMBER_HAS_OPEN_TASKS");
    const groups = async (s: Session) =>
      handoverOf(w.db.app, await w.actor(s), {
        id: helper.employeeId,
        terminatedOn: null,
        offboarded: false,
      });
    const [g, ...rest] = await groups(exec);
    assert.deepEqual([g!.kind, g!.total, g!.hidden, rest.length], ["collaborations", 1, 0, 0]);
    assert.match(g!.items[0]!, /Đổ móng$/);
    // Nhân sự không đọc được dự án: đếm nhưng không nêu tên.
    const [masked] = await groups(w.hr);
    assert.deepEqual([masked!.total, masked!.hidden, masked!.items], [1, 1, []]);
    await w.db.admin.query("DELETE FROM task_collaborator WHERE employee_id = $1", [helper.employeeId]);
    assert.deepEqual(await groups(exec), []);
    assert.equal((await remove()).status, 200);
  });

  describe("S-WK-86 đổi quản lý dự án khi quản lý đã nghỉ", () => {
    const change = async (s: Session, projectId: string, managerId: string, version?: number) =>
      w.post(postProjectManager, `/projects/${projectId}/manager`, s, {
        manager_employee_id: managerId,
        version:
          version ??
          (await w.db.admin.query("SELECT version FROM project WHERE id = $1", [projectId])).rows[0].version,
        reason: "Quản lý cũ nghỉ việc",
      });
    const managerOf = async (id: string) =>
      (await w.db.admin.query("SELECT manager_employee_id FROM project WHERE id = $1", [id])).rows[0]
        .manager_employee_id;

    test("người tạo được dự án (lãnh đạo) đổi được, chỉ khi quản lý đã nghỉ; người mới quản lý được ngay; có audit", async () => {
      const old = await w.member([]);
      const next = await w.member([]);
      const id = await project(old.employeeId);
      expectError(await change(exec, id, next.employeeId), 403, "FORBIDDEN");
      assert.equal((await projectDetail(w.db.app, await w.actor(exec), id)).canReplaceManager, false);
      await w.db.admin.query("UPDATE employee SET terminated_on = $2 WHERE id = $1", [
        old.employeeId,
        day(0),
      ]);
      assert.equal((await projectDetail(w.db.app, await w.actor(exec), id)).canReplaceManager, true);
      // Đường sửa dự án thường vẫn cần quyền quản lý: ngoại lệ chỉ cho đổi người, không mở các trường khác.
      expectError(
        await w.post(postProjectUpdate, `/projects/${id}/update`, exec, {
          version: 1,
          name: "Tên khác",
          manager_employee_id: next.employeeId,
          status: "active",
          reason: "x",
        }),
        403,
        "FORBIDDEN",
      );
      expectError(await change(exec, id, old.employeeId), 422, "INVALID_REFERENCE");
      expectError(await change(exec, id, next.employeeId, 99), 409, "VERSION_CONFLICT");
      const other = await w.member([]);
      const both = await Promise.all([
        change(exec, id, next.employeeId, 1),
        change(exec, id, other.employeeId, 1),
      ]);
      assert.equal(both.filter((r) => r.status === 200).length, 1, "hai người đổi cùng lúc: một lần thắng");
      const winner = both[0].status === 200 ? next : other;
      assert.equal(await managerOf(id), winner.employeeId);
      assert.ok((await projectDetail(w.db.app, await w.actor(winner), id)).access.canManage);
      const audit = await w.db.admin.query(
        "SELECT reason, before, after FROM audit_event WHERE object_id = $1 AND action = 'project.replace_manager'",
        [id],
      );
      assert.deepEqual(audit.rows, [
        {
          reason: "Quản lý cũ nghỉ việc",
          before: { managerEmployeeId: old.employeeId },
          after: { managerEmployeeId: winner.employeeId },
        },
      ]);
    });

    test("api5-bfla api1-bola POST /api/app/projects/[id]/manager: thành viên 403, người ngoài và công ty khác 404, không đổi gì", async () => {
      const old = await w.member([]);
      const member = await w.member([]);
      const id = await project(old.employeeId);
      await withTx(async (tx) => addMember(tx, await w.actor(old), id, member.employeeId));
      await w.db.admin.query("UPDATE employee SET terminated_on = $2 WHERE id = $1", [
        old.employeeId,
        day(0),
      ]);
      expectError(await change(member, id, member.employeeId), 403, "FORBIDDEN");
      expectError(await change(w.outsider, id, w.outsider.employeeId), 404, "NOT_FOUND");
      expectError(await change(w.hrOther, id, w.hrOther.employeeId), 404, "NOT_FOUND");
      assert.equal(await managerOf(id), old.employeeId);
    });
  });
});
