// Tạo hộ đơn nghỉ, làm thêm, sửa công (SPEC-attendance S-AT-64): trong phạm vi `attendance.approve`, người tạo không tự duyệt.
// Route thật, Postgres thật.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { getMyRequests } from "../../lib/attendance/leave-routes.ts";
import {
  postAdjustment,
  postDecision,
  postLeave,
  postOt,
  postOtConsent,
} from "../../lib/attendance/request-routes.ts";
import {
  attendanceWorld,
  expectError,
  type Handler,
  type Session,
  type World,
} from "../helpers/attendance.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();

describe("tạo hộ đơn", () => {
  let w: World;
  let leaveType: string;
  before(async () => {
    w = await attendanceWorld();
    leaveType = (
      await w.db.admin.query(
        "INSERT INTO leave_type (company_id, code, name, requires_balance) VALUES ($1, 'KL', 'Không lương', false) RETURNING id",
        [w.org.companyId],
      )
    ).rows[0].id;
  });
  after(() => w.db.close());

  const forms: { type: string; url: string; handler: Handler; body: () => object }[] = [
    {
      type: "leave",
      url: "/leave-requests",
      handler: postLeave,
      body: () => ({
        leave_type_id: leaveType,
        start_at: "2026-11-02T08:00:00+07:00",
        end_at: "2026-11-02T12:00:00+07:00",
        minutes: 240,
        reason: "báo qua điện thoại",
      }),
    },
    {
      type: "ot",
      url: "/ot-requests",
      handler: postOt,
      body: () => ({ business_date: "2026-11-03", minutes: 60, reason: "gấp", consent: false }),
    },
    {
      type: "adjustment",
      url: "/adjustments",
      handler: postAdjustment,
      body: () => ({
        action: "add_event",
        new_kind: "in",
        new_at: "2026-10-05T08:00:00+07:00",
        reason: "quên điện thoại",
      }),
    },
  ];
  const TABLE: Record<string, string> = {
    leave: "leave_request",
    ot: "ot_request",
    adjustment: "attendance_adjustment",
  };
  const owner = async (type: string, id: string) =>
    (
      await w.db.admin.query(
        `SELECT employee_id, created_by_user_id, status FROM ${TABLE[type]!} WHERE id = $1`,
        [id],
      )
    ).rows[0];
  const count = async (type: string): Promise<number> =>
    Number((await w.db.admin.query(`SELECT count(*) AS n FROM ${TABLE[type]!}`)).rows[0].n);
  const approve = (s: Session, type: string, id: string) =>
    w.post(postDecision, `/approvals/${type}/${id}/approve`, s, { note: null });

  for (const f of forms)
    test(`S-AT-64 trưởng nhóm tạo hộ (${f.type}): đơn chờ của nhân viên, người tạo và chính chủ không tự duyệt, HR duyệt được`, async () => {
      const r = await w.post(f.handler, f.url, w.lead, { ...f.body(), employee_id: w.emp.employeeId });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      const id = r.body.id as string;
      assert.deepEqual(await owner(f.type, id), {
        employee_id: w.emp.employeeId,
        created_by_user_id: w.lead.userId,
        status: "pending",
      });
      const mine = (await w.get(getMyRequests, "/me/requests", w.emp)).body.items as { id: string }[];
      assert.ok(mine.some((x) => x.id === id));
      expectError(await approve(w.lead, f.type, id), 409, "SELF_APPROVAL");
      expectError(await approve(w.emp, f.type, id), 403, "FORBIDDEN");
      if (f.type === "ot") {
        expectError(await approve(w.hr, "ot", id), 422, "OT_CONSENT_REQUIRED");
        assert.equal((await w.post(postOtConsent, `/ot-requests/${id}/consent`, w.emp)).status, 200);
      }
      assert.equal((await approve(w.hr, f.type, id)).status, 200);
    });

  test("S-AT-64 api1-bola POST /api/app/adjustments, POST /api/app/ot-requests, POST /api/app/leave-requests — nhân viên gửi mã người khác, trưởng nhóm ngoài phạm vi → 403; công ty khác, mã lạ → 404; không đơn nào được tạo", async () => {
    for (const f of forms) {
      const before = await count(f.type);
      const send = (s: Session, employeeId: string) =>
        w.post(f.handler, f.url, s, { ...f.body(), employee_id: employeeId });
      expectError(await send(w.emp, w.colleague.employeeId), 403, "FORBIDDEN");
      expectError(await send(w.lead, w.outsider.employeeId), 403, "FORBIDDEN");
      expectError(await send(w.hrOther, w.emp.employeeId), 404, "NOT_FOUND");
      expectError(await send(w.hr, randomUUID()), 404, "NOT_FOUND");
      assert.equal((await send(w.lead, "khong-phai-uuid")).status, 400);
      assert.equal(await count(f.type), before);
    }
  });

  test("S-AT-64 gửi mã của chính mình hoặc bỏ trống → đơn của mình như trước", async () => {
    for (const f of forms)
      for (const employee_id of [w.colleague.employeeId, null, undefined]) {
        const r = await w.post(f.handler, f.url, w.colleague, { ...f.body(), employee_id });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        assert.equal((await owner(f.type, r.body.id)).employee_id, w.colleague.employeeId);
      }
  });

  test("S-AT-64 làm thêm tạo hộ: người tạo không đồng ý thay được (422), không tạo đơn", async () => {
    const before = await count("ot");
    const r = await w.post(postOt, "/ot-requests", w.lead, {
      business_date: "2026-11-04",
      minutes: 60,
      reason: "gấp",
      consent: true,
      employee_id: w.emp.employeeId,
    });
    expectError(r, 422, "VALIDATION");
    assert.equal(await count("ot"), before);
  });
});
