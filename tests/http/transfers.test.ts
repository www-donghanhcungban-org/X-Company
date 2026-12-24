// Điều chuyển nhân viên (SPEC-identity-org S-ID-68..70, SPEC-attendance S-AT-75): vai trò gắn đơn vị cũ, huỷ lịch chuyển nhập nhầm, quản lý
// đã nghỉ việc, và công/giờ của ngày nào thì xét theo phòng ban của ngày đó. Route thật, Postgres thật.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { POST as postCancelAssignment } from "../../app/api/app/org/employees/[id]/assignments/cancel/route.ts";
import { POST as postGrantEnd } from "../../app/api/app/grants/[id]/end/route.ts";
import { getApprovals, postAdjustment, postDecision } from "../../lib/attendance/request-routes.ts";
import { listReviews } from "../../lib/attendance/review.ts";
import { postReview } from "../../lib/attendance/routes.ts";
import { dashboard } from "../../lib/dashboard/index.ts";
import { withTx } from "../../lib/db/index.ts";
import { objectAccess } from "../../lib/files/index.ts";
import { localDate } from "../../lib/nen/time.ts";
import { MS_PER_DAY } from "../../lib/nen/units.ts";
import { assignEmployment } from "../../lib/org/index.ts";
import { postAssignment, postEmployee } from "../../lib/org/routes.ts";
import { getReconcile, postExplain } from "../../lib/work/time-routes.ts";
import { listReconcilable } from "../../lib/work/timesheet.ts";
import { runOnce } from "../../lib/worker/index.ts";
import { attendanceWorld, expectError, type Session, type World } from "../helpers/attendance.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();
const day = (n: number) => localDate(new Date(Date.now() + n * MS_PER_DAY));
const vn = (d: string, time: string) => `${d}T${time}:00+07:00`;

describe("điều chuyển nhân viên", () => {
  let w: World;
  let leadB: Session;
  let admin: Session;

  const openId = async (employeeId: string): Promise<string | null> =>
    (
      await w.db.admin.query(
        "SELECT id FROM employment_history WHERE employee_id = $1 AND valid_to IS NULL",
        [employeeId],
      )
    ).rows[0]?.id ?? null;
  const history = async (employeeId: string) =>
    (
      await w.db.admin.query<{ department_id: string; valid_from: string; valid_to: string | null }>(
        "SELECT department_id, valid_from, valid_to FROM employment_history WHERE employee_id = $1 ORDER BY valid_from",
        [employeeId],
      )
    ).rows;
  const assign = async (s: Session, employeeId: string, body: object) =>
    w.post(postAssignment, `/org/employees/${employeeId}/assignments`, s, {
      current_id: await openId(employeeId),
      title: null,
      manager_code: null,
      ...body,
    });
  const cancel = async (s: Session, employeeId: string, currentId?: string | null) =>
    w.post(postCancelAssignment, `/org/employees/${employeeId}/assignments/cancel`, s, {
      current_id: currentId ?? (await openId(employeeId)),
      reason: "Gõ nhầm năm",
    });
  const move = (employeeId: string, departmentId: string, validFrom: string) =>
    withTx((tx) =>
      assignEmployment(tx, { userId: null }, w.org.companyId, employeeId, { departmentId, validFrom }),
    );
  const lead = (deptId: string) =>
    w.member([{ role: "team_lead", scopeType: "department", scopeId: deptId }]);
  const person = () => w.member([]);
  /** Người nhận thông báo theo chủ đề và đối tượng. */
  const notified = async (topic: string, refId: string): Promise<string[]> => {
    const s = await runOnce({ batchSize: 200, now: () => new Date(Date.now() + 3_600_000) });
    assert.equal(s.dead + s.retried, 0);
    return (
      await w.db.admin.query<{ user_id: string }>(
        "SELECT user_id FROM notification WHERE topic = $1 AND ref_id = $2",
        [topic, refId],
      )
    ).rows
      .map((r) => r.user_id)
      .sort();
  };
  const codeOf = async (id: string): Promise<string> =>
    (await w.db.admin.query("SELECT code FROM employee WHERE id = $1", [id])).rows[0].code;

  before(async () => {
    w = await attendanceWorld();
    leadB = await lead(w.org.otherDeptId);
    admin = await w.member([{ role: "sysadmin", scopeType: "company" }]);
  });
  after(() => w.db.close());

  test("S-ID-68 điều chuyển sang phòng khác → quản trị hệ thống được báo về vai trò còn gắn phòng cũ, vai trò giữ nguyên tới khi họ quyết", async () => {
    const boss = await w.member([]);
    await move(boss.employeeId, w.org.subDeptId, day(-10));
    await w.db.admin.query(
      "INSERT INTO role_grant (company_id, user_id, role, scope_type, scope_id) VALUES ($1, $2, 'team_lead', 'department', $3)",
      [w.org.companyId, boss.userId, w.org.deptId],
    );
    const grants = async () =>
      (
        await w.db.admin.query<{ id: string; valid_to: Date | null }>(
          "SELECT id, valid_to FROM role_grant WHERE user_id = $1 AND scope_type = 'department' AND revoked_at IS NULL",
          [boss.userId],
        )
      ).rows;
    // Đổi chức danh trong cùng cây phòng ban: vai trò vẫn đúng chỗ, không báo.
    assert.equal(
      (await assign(w.hr, boss.employeeId, { department_id: w.org.deptId, valid_from: day(1) })).status,
      201,
    );
    assert.deepEqual(await notified("grant.outdated", boss.userId), []);
    assert.equal(
      (await assign(w.hr, boss.employeeId, { department_id: w.org.otherDeptId, valid_from: day(5) })).status,
      201,
    );
    assert.deepEqual(await notified("grant.outdated", boss.userId), [admin.userId]);
    const [g] = await grants();
    assert.equal(g!.valid_to, null, "HR không tự thu hồi vai trò");

    // Quản trị hệ thống hẹn vai trò hết hạn đúng ngày hiệu lực; HR thì không được.
    const end = (s: Session, at: string) =>
      w.post(postGrantEnd, `/grants/${g!.id}/end`, s, { valid_to: at, reason: "Điều chuyển" });
    expectError(await end(w.hr, vn(day(5), "00:00")), 403, "FORBIDDEN");
    expectError(await end(admin, vn(day(-1), "00:00")), 422, "VALIDATION");
    assert.equal((await end(admin, vn(day(5), "00:00"))).status, 200);
    assert.equal((await grants())[0]!.valid_to!.getTime(), Date.parse(vn(day(5), "00:00")));
    expectError(await end(admin, vn(day(6), "00:00")), 422, "VALIDATION"); // chỉ rút ngắn, không gia hạn
    const audit = await w.db.admin.query(
      "SELECT reason FROM audit_event WHERE object_id = $1 AND action = 'grant.end'",
      [g!.id],
    );
    assert.deepEqual(audit.rows, [{ reason: "Điều chuyển" }]);

    // Huỷ lịch chuyển: vai trò đã hẹn hết hạn theo lịch đó cần xem lại.
    await w.db.admin.query("DELETE FROM notification");
    assert.equal((await cancel(w.hr, boss.employeeId)).status, 200);
    assert.deepEqual(await notified("grant.outdated", boss.userId), [admin.userId]);
  });

  test("api5-bfla api1-bola POST /api/app/grants/[id]/end: công ty khác 404, vai trò đã thu hồi 404, thiếu lý do 400", async () => {
    const other = await w.member([{ role: "team_lead", scopeType: "department", scopeId: w.org.deptId }]);
    const id = (
      await w.db.admin.query("SELECT id FROM role_grant WHERE user_id = $1 AND role = 'team_lead'", [
        other.userId,
      ])
    ).rows[0].id;
    const end = (s: Session, grantId: string, body: object = {}) =>
      w.post(postGrantEnd, `/grants/${grantId}/end`, s, {
        valid_to: vn(day(3), "00:00"),
        reason: "x",
        ...body,
      });
    expectError(await end(w.emp, id), 403, "FORBIDDEN");
    expectError(await end(admin, randomUUID()), 404, "NOT_FOUND");
    assert.equal((await end(admin, id, { reason: "" })).status, 400);
    await w.db.admin.query("UPDATE role_grant SET revoked_at = now() WHERE id = $1", [id]);
    expectError(await end(admin, id), 404, "NOT_FOUND");
  });

  test("S-ID-68 hẹn hết hạn vai trò quản trị hệ thống: luôn còn một người không có ngày hết hạn, kể cả hai người hẹn cùng lúc", async () => {
    const second = await w.member([{ role: "sysadmin", scopeType: "company" }]);
    const grantOf = async (s: Session): Promise<string> =>
      (
        await w.db.admin.query("SELECT id FROM role_grant WHERE user_id = $1 AND role = 'sysadmin'", [
          s.userId,
        ])
      ).rows[0].id;
    const [a, b] = [await grantOf(admin), await grantOf(second)];
    const end = (s: Session, id: string, at: string) =>
      w.post(postGrantEnd, `/grants/${id}/end`, s, { valid_to: vn(at, "00:00"), reason: "x" });
    const reset = () =>
      w.db.admin.query("UPDATE role_grant SET valid_to = NULL WHERE id = ANY($1::uuid[])", [[a, b]]);
    try {
      assert.equal((await end(admin, b, day(10))).status, 200);
      // Người kia còn hạn tới D+10 nhưng sau đó không còn ai: hết hạn sớm hơn hay muộn hơn đều không được.
      for (const d of [5, 15]) expectError(await end(admin, a, day(d)), 409, "LAST_SYSADMIN");
      assert.equal(
        (await end(admin, b, day(8))).status,
        200,
        "rút ngắn tiếp người đã có ngày hết hạn thì được",
      );
      await reset();
      const both = await Promise.all([end(admin, b, day(5)), end(second, a, day(9))]);
      assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    } finally {
      await reset();
      await w.db.admin.query("UPDATE role_grant SET revoked_at = now() WHERE id = $1", [b]);
    }
  });

  test("S-ID-69 huỷ điều chuyển chưa tới ngày: bản trước mở lại, có lý do và audit, nhập lại ngày đúng được", async () => {
    const e = await person();
    assert.equal(
      (await assign(w.hr, e.employeeId, { department_id: w.org.deptId, valid_from: day(400) })).status,
      201,
    );
    // Lỗi gốc: đã lưu ngày xa thì ngày gần hơn bị từ chối.
    expectError(
      await assign(w.hr, e.employeeId, { department_id: w.org.deptId, valid_from: day(40) }),
      422,
      "BACKDATED_ASSIGNMENT",
    );
    const wrong = await openId(e.employeeId);
    const both = await Promise.all([cancel(w.hr, e.employeeId, wrong), cancel(w.hr, e.employeeId, wrong)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], "hai lần huỷ cùng lúc: một lần thắng");
    assert.deepEqual(await history(e.employeeId), [
      { department_id: w.org.otherDeptId, valid_from: "2026-01-01", valid_to: null },
    ]);
    const audit = await w.db.admin.query(
      "SELECT reason, before FROM audit_event WHERE object_id = $1 AND action = 'employment.cancel'",
      [e.employeeId],
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].reason, "Gõ nhầm năm");
    assert.equal(audit.rows[0].before.valid_from, day(400));
    assert.equal(
      (await assign(w.hr, e.employeeId, { department_id: w.org.deptId, valid_from: day(40) })).status,
      201,
    );
  });

  describe("S-ID-69 huỷ điều chuyển khi quản lý ở bản trước nghỉ việc", () => {
    const setup = async (left: string | null) => {
      const [boss, e] = [await person(), await person()];
      await w.db.admin.query(
        "UPDATE employment_history SET manager_employee_id = $2, title = 'Kỹ sư' WHERE employee_id = $1",
        [e.employeeId, boss.employeeId],
      );
      await move(e.employeeId, w.org.deptId, day(20));
      await leave(boss, left);
      assert.equal((await cancel(w.hr, e.employeeId)).status, 200);
      const at = { department_id: w.org.otherDeptId, title: "Kỹ sư" };
      return {
        e,
        rows: await rowsOf(e),
        boss: { ...at, manager_employee_id: boss.employeeId },
        none: { ...at, manager_employee_id: null },
      };
    };
    const leave = (s: Session, on: string | null) =>
      w.db.admin.query("UPDATE employee SET terminated_on = $2 WHERE id = $1", [s.employeeId, on]);
    const rowsOf = async (s: Session) =>
      (
        await w.db.admin.query(
          "SELECT department_id, title, manager_employee_id, valid_from, valid_to FROM employment_history WHERE employee_id = $1 ORDER BY valid_from",
          [s.employeeId],
        )
      ).rows;
    /** Mục đích của việc huỷ: nhập lại được ngày đúng, gần hơn ngày đã gõ nhầm. */
    const reenter = async (s: Session, on: string) =>
      assert.equal(
        (await assign(w.hr, s.employeeId, { department_id: w.org.deptId, valid_from: on })).status,
        201,
        `nhập lại từ ${on}`,
      );

    test("đã nghỉ tính tới hôm nay: giữ quản lý tới ngày nghỉ, sau đó để trống; nhập lại từ ngày mai được", async () => {
      for (const left of [day(-3), day(0)]) {
        const { e, rows, boss, none } = await setup(left);
        assert.deepEqual(rows, [
          { ...boss, valid_from: "2026-01-01", valid_to: left },
          { ...none, valid_from: left, valid_to: null },
        ]);
        await reenter(e, day(1));
      }
      // Nghỉ trước cả ngày bắt đầu của bản trước (dữ liệu cũ): chỉ bỏ quản lý.
      const { rows, none } = await setup("2025-12-01");
      assert.deepEqual(rows, [{ ...none, valid_from: "2026-01-01", valid_to: null }]);
    });

    test("chưa tới ngày nghỉ, hoặc còn làm: mở lại nguyên như cũ; nhập lại trước, đúng và sau ngày nghỉ đều được", async () => {
      for (const left of [day(1), day(7), day(20), day(21), null])
        for (const again of [day(1), day(7), day(9)]) {
          const { e, rows, boss } = await setup(left);
          assert.deepEqual(rows, [{ ...boss, valid_from: "2026-01-01", valid_to: null }]);
          await reenter(e, again);
        }
    });

    test("hai lịch tương lai: huỷ lần lượt từng lịch, về đúng phân công đang có hiệu lực, rồi nhập lại được", async () => {
      for (const left of [day(15), day(5), day(0), day(-2)]) {
        const [boss, e] = [await person(), await person()];
        await withTx((tx) =>
          assignEmployment(tx, { userId: null }, w.org.companyId, e.employeeId, {
            departmentId: w.org.deptId,
            validFrom: day(10),
            managerEmployeeId: boss.employeeId,
          }),
        );
        await move(e.employeeId, w.org.subDeptId, day(20));
        await leave(boss, left);
        const froms = async () => (await rowsOf(e)).map((r) => r.valid_from);
        assert.equal((await cancel(w.hr, e.employeeId)).status, 200);
        assert.deepEqual(await froms(), ["2026-01-01", day(10)]);
        const gone = left <= day(0);
        assert.equal((await rowsOf(e))[1].manager_employee_id, gone ? null : boss.employeeId);
        assert.equal((await cancel(w.hr, e.employeeId)).status, 200);
        assert.deepEqual(await froms(), ["2026-01-01"]);
        expectError(await cancel(w.hr, e.employeeId), 409, "INVALID_STATE");
        await reenter(e, day(5));
      }
    });
  });

  test("S-ID-69 không huỷ được phân công đã có hiệu lực (kể cả từ hôm nay) hoặc phân công duy nhất", async () => {
    const e = await person();
    expectError(await cancel(w.hr, e.employeeId), 409, "INVALID_STATE");
    assert.equal(
      (await assign(w.hr, e.employeeId, { department_id: w.org.deptId, valid_from: day(0) })).status,
      201,
    );
    expectError(await cancel(w.hr, e.employeeId), 409, "INVALID_STATE");
    assert.equal((await history(e.employeeId)).length, 2);
    // Người mới tuyển, chưa tới ngày vào làm: không có bản trước để mở lại.
    const r = await w.post(postEmployee, "/org/employees", w.hr, {
      code: `M-${randomUUID().slice(0, 6)}`,
      full_name: "Người Mới",
      hired_on: day(10),
      department_id: w.org.deptId,
      title: null,
      manager_code: null,
      phone: null,
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    expectError(await cancel(w.hr, r.body.id), 409, "INVALID_STATE");
  });

  test("api5-bfla api1-bola POST /api/app/org/employees/[id]/assignments/cancel: nhân viên, trưởng nhóm 403; công ty khác 404; bản cũ 409", async () => {
    const e = await person();
    await move(e.employeeId, w.org.deptId, day(30));
    expectError(await cancel(w.emp, e.employeeId), 403, "FORBIDDEN");
    expectError(await cancel(w.lead, e.employeeId), 403, "FORBIDDEN");
    expectError(await cancel(w.hrOther, e.employeeId), 404, "NOT_FOUND");
    expectError(await cancel(w.hr, e.employeeId, randomUUID()), 409, "VERSION_CONFLICT");
    assert.equal((await history(e.employeeId)).length, 2);
  });

  test("S-ID-70 quản lý trực tiếp đã nghỉ việc tại ngày hiệu lực → 422 khi tạo và khi điều chuyển; nghỉ sau ngày đó thì được", async () => {
    const boss = await person();
    const e = await person();
    await w.db.admin.query("UPDATE employee SET terminated_on = $2 WHERE id = $1", [
      boss.employeeId,
      day(10),
    ]);
    const manager_code = await codeOf(boss.employeeId);
    const to = (valid_from: string) =>
      assign(w.hr, e.employeeId, { department_id: w.org.deptId, valid_from, manager_code });
    expectError(await to(day(10)), 422, "INVALID_REFERENCE");
    const hire = (hired_on: string) =>
      w.post(postEmployee, "/org/employees", w.hr, {
        code: `Q-${randomUUID().slice(0, 6)}`,
        full_name: "Người Mới",
        hired_on,
        department_id: w.org.deptId,
        title: null,
        manager_code,
        phone: null,
      });
    expectError(await hire(day(11)), 422, "INVALID_REFERENCE");
    assert.equal((await to(day(9))).status, 201);
    assert.equal((await hire(day(9))).status, 201);
  });

  describe("S-AT-75 dữ liệu của ngày nào xét theo phòng ban của ngày đó", () => {
    // Nhân viên ở phòng Kỹ thuật (trưởng nhóm `lead`) tới hết D-6, từ D-5 sang Hành chính (`leadB`).
    const oldDay = day(-7);
    const newDay = day(-3);
    let e: Session;
    before(async () => {
      e = await person();
      await w.db.admin.query("UPDATE employment_history SET department_id = $2 WHERE employee_id = $1", [
        e.employeeId,
        w.org.deptId,
      ]);
      await move(e.employeeId, w.org.otherDeptId, day(-5));
      const tpl = (
        await w.db.admin.query(
          `INSERT INTO shift_template (company_id, code, name, start_time, end_time) VALUES ($1, 'DC', 'Ca', '08:00', '17:00') RETURNING id`,
          [w.org.companyId],
        )
      ).rows[0].id;
      for (const d of [oldDay, newDay]) {
        const a = await w.db.admin.query(
          "INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id) VALUES ($1, $2, $3, $4) RETURNING id",
          [w.org.companyId, e.employeeId, d, tpl],
        );
        await w.db.admin.query(
          `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, device, status, shift_assignment_id)
           VALUES ($1, $2, $3, 'x', 'in', $4, 'gps', 'd1', 'accepted', $5)`,
          [w.org.companyId, e.employeeId, randomUUID(), vn(d, "08:00"), a.rows[0].id],
        );
      }
    });

    const inbox = async (s: Session): Promise<string[]> =>
      ((await w.get(getApprovals, "/approvals?limit=200", s)).body.items as { id: string }[]).map(
        (x) => x.id,
      );
    const ask = async (s: Session, date: string, extra: object = {}) =>
      w.post(postAdjustment, "/adjustments", s, {
        action: "add_event",
        new_kind: "out",
        new_at: vn(date, "17:00"),
        reason: "quên giờ ra",
        ...extra,
      });

    test("sửa công: hộp duyệt, quyết định, bình luận và đề nghị hộ đều theo ngày công", async () => {
      const old = (await ask(e, oldDay)).body.id as string;
      const recent = (await ask(e, newDay)).body.id as string;
      const [a, b] = [await inbox(w.lead), await inbox(leadB)];
      assert.deepEqual([a.includes(old), a.includes(recent)], [true, false]);
      assert.deepEqual([b.includes(old), b.includes(recent)], [false, true]);
      assert.ok((await objectAccess(w.db.app, await w.actor(w.lead), "attendance_adjustment", old)).canRead);
      await assert.rejects(objectAccess(w.db.app, await w.actor(leadB), "attendance_adjustment", old));
      const approve = (s: Session, id: string) =>
        w.post(postDecision, `/approvals/adjustment/${id}/approve`, s, { note: null });
      expectError(await approve(leadB, old), 403, "FORBIDDEN");
      assert.equal((await approve(w.lead, old)).status, 200);
      expectError(await approve(w.lead, recent), 403, "FORBIDDEN");
      const behalf = { employee_id: e.employeeId, new_kind: "break_start" };
      expectError(await ask(leadB, oldDay, behalf), 403, "FORBIDDEN");
      assert.equal((await ask(w.lead, oldDay, behalf)).status, 201);
      expectError(await ask(w.lead, newDay, behalf), 403, "FORBIDDEN");
      assert.equal((await ask(leadB, newDay, behalf)).status, 201);
      // Huỷ lần chấm không có thật: người ngoài phạm vi nhận 403, không dò được mã lần chấm.
      const probe = {
        action: "void_event",
        target_event_id: randomUUID(),
        reason: "x",
        employee_id: e.employeeId,
      };
      expectError(await w.post(postAdjustment, "/adjustments", w.outsider, probe), 403, "FORBIDDEN");
    });

    test("đối chiếu giờ và giải trình: chỉ thấy, chỉ ghi được ngày thuộc phòng mình", async () => {
      const read = (s: Session, from: string, to: string) =>
        w.get(getReconcile, `/reconcile?employee_id=${e.employeeId}&from=${from}&to=${to}`, s);
      const days = async (s: Session, from: string, to: string) =>
        ((await read(s, from, to)).body.items as { business_date: string }[]).map((d) => d.business_date);
      expectError(await read(leadB, day(-9), day(-6)), 403, "FORBIDDEN");
      expectError(await read(w.lead, day(-5), day(0)), 403, "FORBIDDEN");
      assert.deepEqual(await days(leadB, day(-9), day(0)), [newDay]);
      assert.deepEqual(await days(w.lead, day(-9), day(0)), [oldDay]);
      assert.deepEqual(await days(e, day(-9), day(0)), [oldDay, newDay], "chính chủ thấy đủ");
      assert.deepEqual(await days(w.hr, day(-9), day(0)), [oldDay, newDay]);
      const explain = (s: Session, business_date: string) =>
        w.post(postExplain, "/reconcile", s, {
          employee_id: e.employeeId,
          business_date,
          note: "họp",
        });
      expectError(await explain(leadB, oldDay), 403, "FORBIDDEN");
      expectError(await explain(w.lead, newDay), 403, "FORBIDDEN");
      assert.equal((await explain(w.lead, oldDay)).status, 200);
      const pick = async (s: Session, from: string, to: string) =>
        (
          await listReconcilable(w.db.app, await w.actor(s), { limit: 100, offset: 0 }, { from, to })
        ).items.some((p) => p.id === e.employeeId);
      assert.deepEqual(
        [await pick(w.lead, day(-9), day(0)), await pick(w.lead, day(-4), day(0))],
        [true, false],
        "trưởng nhóm cũ chọn được người đã chuyển khi khoảng ngày còn chạm thời gian ở phòng mình",
      );
    });

    test("Tổng quan và lần chấm cần xác minh", async () => {
      for (const d of [oldDay, newDay])
        await w.db.admin.query(
          `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, device, status, review_reason)
           VALUES ($1, $2, $3, 'x', 'in', $4, 'gps', 'd9', 'needs_review', 'clock_skew')`,
          [w.org.companyId, e.employeeId, randomUUID(), vn(d, "12:00")],
        );
      // Sửa công ở test trước đã khép ngày cũ; mở lại để có cảnh báo thiếu giờ ra ở cả hai ngày.
      await w.db.admin.query(
        "UPDATE attendance_event SET status = 'rejected' WHERE employee_id = $1 AND source = 'manual_request'",
        [e.employeeId],
      );
      const seen = async (s: Session) => {
        const { alerts } = await dashboard(w.db.app, await w.actor(s), day(0));
        const of = (code: string) =>
          alerts.filter((x) => x.code === code).map((x) => localDate(new Date(x.since!)));
        return [of("MISSING_CHECKOUT"), of("ATTENDANCE_NEEDS_REVIEW")];
      };
      assert.deepEqual(await seen(w.lead), [[oldDay], [oldDay]]);
      assert.deepEqual(await seen(leadB), [[newDay], [newDay]]);
      const list = async (s: Session) =>
        (await listReviews(w.db.app, await w.actor(s), { limit: 50, offset: 0 })).items;
      const [mine] = await list(w.lead);
      assert.equal(localDate(mine!.deviceTime), oldDay);
      assert.equal((await list(w.lead)).length, 1);
      const review = (s: Session) =>
        w.post(postReview, `/attendance/events/${mine!.id}/review`, s, {
          decision: "reject",
          note: "máy lệch giờ",
        });
      expectError(await review(leadB), 403, "FORBIDDEN");
      assert.equal((await review(w.lead)).status, 200);
    });
  });
});
