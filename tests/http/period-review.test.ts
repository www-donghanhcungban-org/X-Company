// Đối chiếu kỳ công qua HTTP (F-006, S-AT-60…S-AT-66): hạn do HR công bố, nhân viên và quản lý xác nhận, cổng chuyển bước và khoá,
// kế toán nhận bản xuất, lịch nghỉ lễ.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { POST as postAdvance } from "../../app/api/app/periods/[id]/advance/route.ts";
import { POST as postPeriod } from "../../app/api/app/periods/route.ts";
import { addDays } from "../../lib/attendance/compute.ts";
import { localDate } from "../../lib/nen/time.ts";
import { attendanceWorld, expectError, type Session, type World } from "../helpers/attendance.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();

describe("đối chiếu kỳ công (F-006)", () => {
  let w: World;
  const today = localDate(new Date());
  const advance = (id: string, to: string, extra: object = {}, by: Session = w.hr) =>
    w.post(postAdvance, `/periods/${id}/advance`, by, { to, ...extra });
  const openPeriod = async (start: string, end: string): Promise<string> => {
    const r = await w.post(postPeriod, "/periods", w.hr, { code: start, start_date: start, end_date: end });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id;
  };
  const row = async (id: string) =>
    (await w.db.admin.query("SELECT status, review_deadline FROM attendance_period WHERE id = $1", [id]))
      .rows[0];

  before(async () => {
    w = await attendanceWorld();
  });
  after(async () => {
    await w.db.close();
  });

  describe("S-AT-60: hạn đối chiếu", () => {
    test("mở đối chiếu phải có hạn, không trước hôm nay; đúng hôm nay thì được; bước khác không nhận hạn", async () => {
      const id = await openPeriod("2025-01-01", "2025-01-31");
      const missing = await advance(id, "employee_review");
      expectError(missing, 400, "VALIDATION");
      assert.equal(missing.body.fields[0].path, "review_deadline");
      expectError(await advance(id, "employee_review", { review_deadline: "2025-02-30" }), 400, "VALIDATION");
      const past = await advance(id, "employee_review", { review_deadline: addDays(today, -1) });
      expectError(past, 422, "VALIDATION");
      assert.deepEqual(await row(id), { status: "open", review_deadline: null });
      assert.equal((await advance(id, "employee_review", { review_deadline: today })).status, 200);
      assert.deepEqual(await row(id), { status: "employee_review", review_deadline: today });
      const other = await advance(id, "manager_confirmed", { review_deadline: addDays(today, 9) });
      expectError(other, 400, "VALIDATION");
      assert.equal((await advance(id, "manager_confirmed")).status, 200);
      assert.deepEqual(await row(id), { status: "manager_confirmed", review_deadline: today });
    });

    test("quá hạn không tự chuyển bước; kỳ mở đối chiếu trước bản này nhận ngày đóng đối chiếu làm hạn", async () => {
      const id = await openPeriod("2025-02-01", "2025-02-28");
      await advance(id, "employee_review", { review_deadline: today });
      await w.db.admin.query("UPDATE attendance_period SET review_deadline = '2025-03-03' WHERE id = $1", [
        id,
      ]);
      assert.equal((await row(id)).status, "employee_review");
      await w.db.admin.query("UPDATE attendance_period SET review_deadline = NULL WHERE id = $1", [id]);
      assert.equal((await advance(id, "manager_confirmed")).status, 200);
      assert.deepEqual(await row(id), { status: "manager_confirmed", review_deadline: today });
    });
  });
});
