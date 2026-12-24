// Nhắc việc định kỳ (lib/worker/reminders.ts): báo người duyệt được, nhắc hạn việc; chạy lại/chạy song song không trùng; người không còn
// quyền không nhận. Postgres thật, đi trọn outbox → worker → notification.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { requestLeave } from "../../lib/attendance/leave.ts";
import { cancelMyRequest } from "../../lib/attendance/my-requests.ts";
import { giveOtConsent, requestOt } from "../../lib/attendance/ot.ts";
import { decideTrip, requestTrip } from "../../lib/attendance/trips.ts";
import { SYSTEM_ACTOR, type ActorContext } from "../../lib/authz/index.ts";
import { loadActor } from "../../lib/authz/load.ts";
import { withTx } from "../../lib/db/index.ts";
import { localDate } from "../../lib/nen/time.ts";
import { assignEmployment } from "../../lib/org/index.ts";
import { proposeBaseline } from "../../lib/work/progress.ts";
import { addMember, createProject, createTask } from "../../lib/work/tasks.ts";
import { logTime } from "../../lib/work/timesheet.ts";
import { runOnce, scanReminders } from "../../lib/worker/index.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { seedCompany, seedUser, setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();
const DAY = 86_400_000;
const NOW = new Date();
const dayFrom = (n: number) => localDate(new Date(NOW.getTime() + n * DAY));

describe("nhắc duyệt và nhắc hạn", () => {
  let db: TestDb;
  let companyId: string;
  let lead: ActorContext, hr: ActorContext, otherLead: ActorContext, exec: ActorContext, pm: ActorContext;
  let dev: ActorContext;
  let projectId: string, leaveType: string;

  before(async () => {
    db = await freshDb();
    const org = await seedCompany();
    companyId = org.companyId;
    const mk = async (o: Parameters<typeof seedUser>[1] = {}, deptId?: string) => {
      const u = await seedUser(companyId, o);
      if (deptId)
        await withTx((tx) =>
          assignEmployment(tx, SYSTEM_ACTOR, companyId, u.employeeId!, {
            departmentId: deptId,
            validFrom: "2026-01-01",
          }),
        );
      return (await loadActor(db.app, u.userId))!;
    };
    lead = await mk(
      { grants: [{ role: "team_lead", scopeType: "department", scopeId: org.deptId }] },
      org.deptId,
    );
    otherLead = await mk({
      grants: [{ role: "team_lead", scopeType: "department", scopeId: org.otherDeptId }],
    });
    hr = await mk({ grants: [{ role: "hr", scopeType: "company" }] });
    exec = await mk({ grants: [{ role: "executive", scopeType: "company" }] });
    pm = await mk();
    dev = await mk({}, org.subDeptId);
    leaveType = (
      await db.admin.query(
        "INSERT INTO leave_type (company_id, code, name, requires_balance) VALUES ($1, 'KL', 'Không lương', false) RETURNING id",
        [companyId],
      )
    ).rows[0].id;
    projectId = await withTx((tx) =>
      createProject(tx, exec, { code: "DA", name: "Dự án", managerEmployeeId: pm.employeeId! }),
    );
    await withTx((tx) => addMember(tx, pm, projectId, dev.employeeId!));
  });
  after(async () => {
    await db.close();
  });
  beforeEach(async () => {
    await db.admin.query("DELETE FROM timesheet_entry");
    await db.admin.query("DELETE FROM leave_request");
    await db.admin.query("DELETE FROM ot_request");
    await db.admin.query("DELETE FROM attendance_trip");
    await db.admin.query("DELETE FROM plan_baseline");
    await db.admin.query("DELETE FROM task_history");
    await db.admin.query("DELETE FROM task");
    await clear();
  });

  const clear = async () => {
    await db.admin.query("DELETE FROM notification");
    await db.admin.query("DELETE FROM processed_message");
    await db.admin.query("DELETE FROM outbox_event");
  };
  const work = async () => {
    const s = await runOnce({ batchSize: 200, now: () => new Date(Date.now() + 3_600_000) });
    assert.equal(s.dead + s.retried, 0);
  };
  /** [người nhận, chủ đề, loại, id], đã sắp. */
  const notes = async () =>
    (
      await db.admin.query<{ user_id: string; topic: string; ref_type: string; ref_id: string }>(
        "SELECT user_id, topic, ref_type, ref_id FROM notification",
      )
    ).rows
      .map((r) => [r.user_id, r.topic, r.ref_type, r.ref_id])
      .sort();
  const leave = (actor: ActorContext, employeeId = actor.employeeId!) =>
    withTx((tx) =>
      requestLeave(tx, actor, {
        employeeId,
        leaveTypeId: leaveType,
        startAt: new Date(`${dayFrom(5)}T01:00:00Z`),
        endAt: new Date(`${dayFrom(5)}T05:00:00Z`),
        minutes: 240,
      }),
    );
  const task = (dueDate: string | null, title = "Việc") =>
    withTx((tx) =>
      createTask(tx, pm, {
        projectId,
        title,
        responsibleEmployeeId: dev.employeeId!,
        requiresAcceptance: false,
        dueDate,
      }),
    );

  test("đơn nghỉ mới → trưởng nhóm đúng phòng (cả cây con) và HR; không báo trưởng phòng khác, chủ đơn, lãnh đạo; quét lại và quét song song không trùng", async () => {
    const id = await leave(dev);
    const both = await Promise.all([scanReminders(db.app), scanReminders(db.app)]);
    assert.equal(both[0].approvals + both[1].approvals, 1);
    await work();
    const want = [lead, hr].map((a) => [a.userId, "approval.requested", "leave_request", id]).sort();
    assert.deepEqual(await notes(), want);
    assert.equal((await scanReminders(db.app)).approvals, 0);
    await work();
    assert.deepEqual(await notes(), want);
    assert.ok(!want.some(([u]) => u === otherLead.userId));
  });

  test("trưởng nhóm tạo hộ → không tự báo mình, vẫn báo HR", async () => {
    const id = await leave(lead, dev.employeeId!);
    await scanReminders(db.app);
    await work();
    assert.deepEqual(await notes(), [[hr.userId, "approval.requested", "leave_request", id]]);
  });

  test("quyền mất trước khi worker xử lý → không nhận; đơn đã xử lý xong → không báo ai", async () => {
    await leave(dev);
    await scanReminders(db.app);
    await db.admin.query("UPDATE role_grant SET revoked_at = now() WHERE user_id = $1", [hr.userId]);
    try {
      await work();
      assert.deepEqual(
        (await notes()).map((n) => n[0]),
        [lead.userId],
      );
    } finally {
      await db.admin.query("UPDATE role_grant SET revoked_at = NULL WHERE user_id = $1", [hr.userId]);
    }
    await clear();
    await scanReminders(db.app);
    await db.admin.query("UPDATE leave_request SET status = 'cancelled'");
    await work();
    assert.deepEqual(await notes(), []);
  });

  test("làm thêm tạo hộ: báo người lao động xin đồng ý trước; đồng ý rồi mới báo người duyệt", async () => {
    const id = await withTx((tx) =>
      requestOt(tx, lead, {
        employeeId: dev.employeeId!,
        businessDate: dayFrom(3),
        minutes: 60,
        reason: "Gấp",
      }),
    );
    await scanReminders(db.app);
    await work();
    assert.deepEqual(await notes(), [[dev.userId, "approval.consent_needed", "ot_request", id]]);
    await withTx((tx) => giveOtConsent(tx, dev, id));
    await db.admin.query("DELETE FROM notification");
    await scanReminders(db.app);
    await work();
    assert.deepEqual(await notes(), [[hr.userId, "approval.requested", "ot_request", id]]);
  });

  const trip = (actor: ActorContext, from: number, employeeId = actor.employeeId!) =>
    withTx((tx) =>
      requestTrip(tx, actor, {
        employeeId,
        kind: "business_trip",
        startDate: dayFrom(from),
        endDate: dayFrom(from + 1),
        reason: "Khảo sát",
        responsibleEmployeeId: pm.employeeId!,
      }),
    );

  test("đơn công tác mới → trưởng nhóm đúng phòng và HR, một lần; tạo hộ thì không báo người tạo; đã huỷ thì không báo ai", async () => {
    const id = await trip(dev, 3);
    const both = await Promise.all([scanReminders(db.app), scanReminders(db.app)]);
    assert.equal(both[0].approvals + both[1].approvals, 1);
    await work();
    assert.deepEqual(
      await notes(),
      [lead, hr].map((a) => [a.userId, "approval.requested", "attendance_trip", id]).sort(),
    );
    assert.equal((await scanReminders(db.app)).approvals, 0);
    await clear();
    await db.admin.query("DELETE FROM attendance_trip");
    const onBehalf = await trip(lead, 3, dev.employeeId!);
    const gone = await trip(dev, 6);
    await scanReminders(db.app);
    await withTx((tx) => cancelMyRequest(tx, dev, "trip", gone));
    await work();
    assert.deepEqual(await notes(), [[hr.userId, "approval.requested", "attendance_trip", onBehalf]]);
  });

  test("đơn công tác được duyệt hoặc bị từ chối → báo chủ đơn, không báo người quyết; sự kiện không chép lý do", async () => {
    const [ok, no] = [await trip(dev, 3), await trip(dev, 6)];
    await withTx((tx) => decideTrip(tx, lead, ok, "approve"));
    await withTx((tx) => decideTrip(tx, hr, no, "reject", "Trùng lịch riêng"));
    const { rows } = await db.admin.query("SELECT payload FROM outbox_event WHERE topic LIKE 'request.%'");
    assert.equal(rows.length, 2);
    assert.doesNotMatch(JSON.stringify(rows), /Trùng lịch riêng|Khảo sát/);
    await work();
    assert.deepEqual(
      await notes(),
      [
        [dev.userId, "request.approved", "attendance_trip", ok],
        [dev.userId, "request.rejected", "attendance_trip", no],
      ].sort(),
    );
  });

  test("giờ dự án → quản lý dự án; baseline → lãnh đạo, dẫn tới dự án", async () => {
    const t = await task(null);
    const wp = (
      await db.admin.query(
        "INSERT INTO work_package (company_id, project_id, code, name) VALUES ($1, $2, 'H1', 'Hạng mục') ON CONFLICT (project_id, code) DO UPDATE SET name = excluded.name RETURNING id",
        [companyId, projectId],
      )
    ).rows[0].id as string;
    await clear();
    const entry = await withTx((tx) =>
      logTime(tx, dev, { taskId: t, businessDate: dayFrom(0), minutes: 30 }),
    );
    await withTx((tx) => proposeBaseline(tx, pm, projectId, { [wp]: 1 }, "Lần đầu"));
    await scanReminders(db.app);
    await work();
    assert.deepEqual(
      await notes(),
      [
        [pm.userId, "approval.requested", "timesheet_entry", entry],
        [exec.userId, "approval.requested", "project", projectId],
      ].sort(),
    );
  });

  test("hạn việc: hôm nay/ngày mai → sắp đến hạn; hôm qua → quá hạn; ngày kia, không hạn, đã xong, quá cửa sổ → không nhắc", async () => {
    const today = await task(dayFrom(0));
    const tomorrow = await task(dayFrom(1));
    const late = await task(dayFrom(-1));
    await task(dayFrom(2));
    await task(null);
    await task(dayFrom(-8));
    const done = await task(dayFrom(0));
    await db.admin.query("UPDATE task SET status = 'done' WHERE id = $1", [done]);
    await clear();
    assert.equal((await scanReminders(db.app, NOW)).tasks, 3);
    await work();
    assert.deepEqual(
      await notes(),
      [
        [dev.userId, "task.due_soon", "task", today],
        [dev.userId, "task.due_soon", "task", tomorrow],
        [dev.userId, "task.overdue", "task", late],
      ].sort(),
    );
    assert.equal((await scanReminders(db.app, NOW)).tasks, 0, "một lần mỗi hạn mỗi trạng thái");
    // Sang ngày mai: hai việc hạn hôm nay/ngày mai không nhắc "sắp đến" lần nữa; việc hạn hôm nay thành quá hạn; việc hạn ngày kia vào tầm.
    const next = await scanReminders(db.app, new Date(NOW.getTime() + DAY));
    assert.equal(next.tasks, 2);
  });

  test("dời hạn hoặc giao người khác → nhắc lại cho đúng hạn, đúng người; dự án tạm dừng → không nhắc", async () => {
    const id = await task(dayFrom(1));
    await clear();
    assert.equal((await scanReminders(db.app, NOW)).tasks, 1);
    await db.admin.query("UPDATE task SET due_date = $2 WHERE id = $1", [id, dayFrom(0)]);
    assert.equal((await scanReminders(db.app, NOW)).tasks, 1);
    await db.admin.query("UPDATE task SET responsible_employee_id = $2 WHERE id = $1", [id, lead.employeeId]);
    assert.equal((await scanReminders(db.app, NOW)).tasks, 1);
    await clear();
    await db.admin.query("UPDATE project SET status = 'on_hold' WHERE id = $1", [projectId]);
    try {
      assert.equal((await scanReminders(db.app, NOW)).tasks, 0);
    } finally {
      await db.admin.query("UPDATE project SET status = 'active' WHERE id = $1", [projectId]);
    }
  });
});
