// Huỷ đơn nghỉ đã duyệt (F-005; S-AT-54, S-AT-55) qua route thật, Postgres thật.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { postCancelApprovedLeave, postLeaveType, getMyRequests } from "../../lib/attendance/leave-routes.ts";
import { leaveBalance } from "../../lib/attendance/leave.ts";
import { listApprovedLeave, postLedgerBatch } from "../../lib/attendance/leave-admin.ts";
import { postDecision, postLeave } from "../../lib/attendance/request-routes.ts";
import { withTx } from "../../lib/db/index.ts";
import { defaultRegistry, runOnce } from "../../lib/worker/index.ts";
import { attendanceWorld, expectError, type Session, type World } from "../helpers/attendance.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();
const PAGE = { limit: 100, offset: 0 };

describe("huỷ đơn nghỉ đã duyệt", () => {
  let w: World;
  let annual: string;
  before(async () => {
    w = await attendanceWorld();
    annual = (
      await w.post(postLeaveType, "/leave-types", w.hr, {
        code: "PN",
        name: "Phép năm",
        paid: true,
        requires_balance: true,
      })
    ).body.id;
    const hr = await w.actor(w.hr);
    await withTx((tx) =>
      postLedgerBatch(tx, hr, {
        employeeIds: [w.emp, w.outsider, w.lead].map((s) => s.employeeId),
        leaveTypeId: annual,
        entryType: "accrual",
        minutes: 4800,
        reason: "Phép năm",
      }),
    );
  });
  after(async () => {
    await w.db.close();
  });

  const balance = (s: Session) => leaveBalance(w.db.app, s.employeeId, annual);
  /** Đơn 480 phút của `s` đã được HR duyệt. */
  const approved = async (s: Session, date: string): Promise<string> => {
    const r = await w.post(postLeave, "/leave-requests", s, {
      leave_type_id: annual,
      start_at: `${date}T08:00:00+07:00`,
      end_at: `${date}T17:00:00+07:00`,
      minutes: 480,
      reason: "việc riêng kín",
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const d = await w.post(postDecision, `/approvals/leave/${r.body.id}/approve`, w.hr, { note: null });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    return r.body.id;
  };
  const cancel = (s: Session, id: string, reason: unknown = "Dự án dời lịch") =>
    w.post(postCancelApprovedLeave, `/leave-requests/${id}/cancel`, s, { reason });
  const list = async (s: Session) => (await listApprovedLeave(w.db.app, await w.actor(s), PAGE)).items;

  test("S-AT-54 trưởng nhóm huỷ đơn phòng mình: hoàn đủ phép, rời danh sách, nhân viên có thông báo riêng và thấy lý do", async () => {
    const id = await approved(w.emp, "2027-02-01");
    assert.equal(await balance(w.emp), 4320);
    const row = (await list(w.lead)).find((x) => x.id === id)!;
    assert.deepEqual([row.minutes, row.leaveType, row.lockedPeriod], [480, "Phép năm", null]);
    assert.ok(!JSON.stringify(row).includes("kín"), "không lộ lý do nghỉ");
    assert.equal((await cancel(w.lead, id)).status, 200);
    assert.equal(await balance(w.emp), 4800);
    assert.ok(!(await list(w.lead)).some((x) => x.id === id));
    const mine = (await w.get(getMyRequests, "/me/requests", w.emp)).body.items.find(
      (x: { id: string }) => x.id === id,
    );
    assert.deepEqual([mine.status, mine.decision_note], ["cancelled", "Dự án dời lịch"]);
    const st = await runOnce({
      registry: defaultRegistry(),
      batchSize: 200,
      now: () => new Date(Date.now() + 3_600_000),
    });
    assert.equal(st.dead, 0);
    const { rows } = await w.db.admin.query(
      "SELECT user_id, topic FROM notification WHERE ref_id = $1 ORDER BY topic",
      [id],
    );
    assert.deepEqual(rows, [
      { user_id: w.emp.userId, topic: "request.approved" },
      { user_id: w.emp.userId, topic: "request.cancelled" },
    ]);
  });

  test("S-AT-55 thiếu lý do → 400; đơn còn chờ → 409; huỷ hai lần cùng lúc → đúng một lần hoàn phép", async () => {
    const id = await approved(w.emp, "2027-02-02");
    for (const bad of [undefined, "  ", "x".repeat(501)])
      assert.equal(
        (await w.post(postCancelApprovedLeave, `/leave-requests/${id}/cancel`, w.lead, { reason: bad }))
          .status,
        400,
      );
    const before = await balance(w.emp);
    const [a, b] = await Promise.all([cancel(w.lead, id), cancel(w.hr, id)]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal(await balance(w.emp), before + 480);
    const pending = await w.post(postLeave, "/leave-requests", w.emp, {
      leave_type_id: annual,
      start_at: "2027-02-03T08:00:00+07:00",
      end_at: "2027-02-03T17:00:00+07:00",
      minutes: 480,
    });
    expectError(await cancel(w.lead, pending.body.id), 409, "INVALID_STATE");
  });

  test("S-AT-55 api1-bola api5-bfla POST /api/app/leave-requests/[id]/cancel — chủ đơn, trưởng nhóm phòng khác → 403; công ty khác, id lạ → 404; đơn của mình → 409; danh sách theo phạm vi", async () => {
    const mine = await approved(w.emp, "2027-02-04");
    const far = await approved(w.outsider, "2027-02-04");
    const own = await approved(w.lead, "2027-02-04");
    const before = await balance(w.emp);
    for (const s of [w.emp, w.colleague]) expectError(await cancel(s, mine), 403, "FORBIDDEN");
    expectError(await cancel(w.lead, far), 403, "FORBIDDEN");
    expectError(await cancel(w.lead, own), 409, "SELF_APPROVAL");
    expectError(await cancel(w.hrOther, mine), 404, "NOT_FOUND");
    expectError(await cancel(w.hr, "khong-phai-uuid"), 404, "NOT_FOUND");
    assert.equal(await balance(w.emp), before);
    const ids = async (s: Session) => new Set((await list(s)).map((x) => x.id));
    assert.deepEqual(await ids(w.lead), new Set([mine]));
    assert.deepEqual(await ids(w.hr), new Set([mine, far, own]));
    assert.deepEqual([(await ids(w.emp)).size, (await ids(w.hrOther)).size], [0, 0]);
  });

  test("S-AT-55 kỳ đã khoá: trưởng nhóm → 403 và sổ phép giữ nguyên; HR huỷ được, bảng công có phiên bản mới", async () => {
    const id = await approved(w.emp, "2027-03-10");
    await w.lockedPeriod("2027-03-01", "2027-03-31");
    const before = await balance(w.emp);
    expectError(await cancel(w.lead, id), 403, "FORBIDDEN");
    assert.equal(await balance(w.emp), before);
    assert.equal((await list(w.lead)).find((x) => x.id === id)?.lockedPeriod, "2027-03-01");
    const version = async () =>
      (
        await w.db.admin.query("SELECT current_version AS v FROM attendance_period WHERE company_id = $1", [
          w.org.companyId,
        ])
      ).rows[0].v as number;
    const v = await version();
    assert.equal((await cancel(w.hr, id)).status, 200);
    assert.deepEqual([await version(), await balance(w.emp)], [v + 1, before + 480]);
  });
});
