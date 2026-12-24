// Cảnh báo nghỉ theo luật khi giao ca và trên màn ca, kỳ công (F-004; S-AT-12, S-AT-58) qua route thật, Postgres thật.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { durationText, pageOfWarnings, restWarnings } from "../../lib/attendance/rest-warnings.ts";
import { postShifts, postShiftTemplate } from "../../lib/attendance/shift-routes.ts";
import { attendanceWorld, type Session, type World } from "../helpers/attendance.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();

describe("cảnh báo nghỉ", () => {
  let w: World;
  let day: string, night: string, short: string;
  before(async () => {
    w = await attendanceWorld();
    const template = async (code: string, start_time: string, end_time: string, break_minutes: number) =>
      (
        await w.post(postShiftTemplate, "/attendance/shift-templates", w.hr, {
          code,
          name: `Ca ${code}`,
          start_time,
          end_time,
          break_minutes,
          early_grace_minutes: 0,
          late_grace_minutes: 0,
        })
      ).body.id as string;
    day = await template("NGAY", "08:00", "17:00", 60);
    night = await template("DEM", "22:00", "06:00", 45);
    short = await template("NGAN", "08:00", "17:00", 29);
  });
  after(async () => {
    await w.db.close();
  });
  const assign = (s: Session, who: Session[], shift_template_id: string, from: string, to = from) =>
    w.post(postShifts, "/attendance/shifts", s, {
      employee_ids: who.map((x) => x.employeeId),
      shift_template_id,
      from,
      to,
    });
  const seen = async (
    s: Session,
    from: string,
    to = from,
    action: "shift.manage" | "period.manage" = "shift.manage",
  ) =>
    (await restWarnings(w.db.app, await w.actor(s), { from, to, action })).map((x) => [
      x.employeeId,
      x.businessDate,
      x.code,
      x.actualMinutes,
    ]);

  test("S-AT-58 ca đủ nghỉ không cảnh báo; nghỉ giữa ca 29 phút và hai ca sát nhau thì ca vẫn được giao kèm cảnh báo", async () => {
    const ok = await assign(w.lead, [w.emp], day, "2027-02-01");
    assert.deepEqual(
      [ok.status, ok.body.created, ok.body.rest_warning_count, ok.body.rest_warnings, ok.body.rest_note],
      [201, 1, 0, [], "Không có cảnh báo nghỉ."],
    );
    // 17:00 ngày 1 → 22:00 ngày 1: cách 5 giờ, dưới 12 giờ.
    const r = await assign(w.lead, [w.emp], night, "2027-02-01");
    assert.deepEqual([r.status, r.body.created, r.body.rest_warning_count], [201, 1, 1]);
    const [x] = r.body.rest_warnings;
    assert.deepEqual(
      [x.employee_id, x.business_date, x.code, x.actual_minutes, x.required_minutes],
      [w.emp.employeeId, "2027-02-01", "REST_BETWEEN_SHIFTS", 300, 720],
    );
    assert.match(r.body.rest_note, /1 cảnh báo nghỉ, ví dụ .+ ngày 01\/02\/2027: cách ca trước 5 giờ/);
    const b = await assign(w.lead, [w.emp], short, "2027-02-10");
    assert.deepEqual(
      b.body.rest_warnings.map((v: { code: string; actual_minutes: number }) => [v.code, v.actual_minutes]),
      [["BREAK_TOO_SHORT", 29]],
    );
  });

  test("S-AT-58 ca liền trước nằm ngoài khoảng đang xem vẫn được tính; tám ngày liền không nghỉ → nghỉ tuần", async () => {
    // Đêm 14/02 (tuần trước) hết lúc 06:00 ngày 15; ca 08:00 ngày 15 cách 2 giờ.
    await assign(w.lead, [w.colleague], night, "2027-02-14");
    await assign(w.lead, [w.colleague], day, "2027-02-15");
    const pair = [w.colleague.employeeId, "2027-02-15", "REST_BETWEEN_SHIFTS", 120];
    assert.deepEqual(await seen(w.lead, "2027-02-15", "2027-02-21"), [pair]);
    assert.deepEqual(await seen(w.lead, "2027-02-14"), [pair], "ngày của ca trước cũng thấy");
    assert.deepEqual(await seen(w.lead, "2027-02-16", "2027-02-21"), []);
    const r = await assign(w.lead, [w.colleague], day, "2027-03-01", "2027-03-08");
    assert.deepEqual(
      r.body.rest_warnings.map((v: { code: string; business_date: string }) => [v.code, v.business_date]),
      [["WEEKLY_REST", "2027-03-01"]],
    );
  });

  test("S-AT-58 đúng bảy ngày liền rồi không có ca → cảnh báo ngay; làm sáu ngày thì không", async () => {
    const weekly = (r: { body: { rest_warnings: { code: string; business_date: string }[] } }) =>
      r.body.rest_warnings.filter((v) => v.code === "WEEKLY_REST").map((v) => v.business_date);
    assert.deepEqual(weekly(await assign(w.hr, [w.outsider], day, "2027-05-03", "2027-05-08")), []);
    assert.deepEqual(weekly(await assign(w.hr, [w.outsider], day, "2027-05-09")), ["2027-05-03"]);
    assert.deepEqual(await seen(w.hr, "2027-05-03", "2027-05-09"), [
      [w.outsider.employeeId, "2027-05-03", "WEEKLY_REST", 900],
    ]);
  });

  test("S-AT-58 giao từng tuần: mỗi tuần đủ bảy ca đều cảnh báo; giao thêm một ngày nối vào bảy ngày trước cũng cảnh báo", async () => {
    const codes = async (from: string, to = from) =>
      (await assign(w.hr, [w.lead], day, from, to)).body.rest_warnings.map((v: { code: string }) => v.code);
    assert.deepEqual(await codes("2027-06-07", "2027-06-13"), ["WEEKLY_REST"]);
    assert.deepEqual(await codes("2027-06-14", "2027-06-20"), ["WEEKLY_REST"]);
    assert.deepEqual(await codes("2027-06-21"), ["WEEKLY_REST"], "ngày thứ mười lăm");
    assert.deepEqual(await codes("2027-06-23"), [], "đã nghỉ trọn ngày 22");
  });

  test("S-AT-58 chỉ thấy trong phạm vi quản lý: trưởng nhóm phòng mình, HR cả công ty, nhân viên và công ty khác không thấy gì", async () => {
    await assign(w.hr, [w.emp, w.outsider], short, "2027-04-01");
    const who = async (s: Session, action?: "period.manage") =>
      (await seen(s, "2027-04-01", "2027-04-01", action)).map((x) => x[0]);
    assert.deepEqual(await who(w.lead), [w.emp.employeeId]);
    assert.deepEqual(new Set(await who(w.hr)), new Set([w.emp.employeeId, w.outsider.employeeId]));
    assert.equal((await who(w.hr, "period.manage")).length, 2);
    assert.deepEqual(
      [await who(w.lead, "period.manage"), await who(w.emp), await who(w.hrOther)],
      [[], [], []],
    );
  });

  test("S-AT-58 thời lượng không làm tròn; cắt trang đúng ranh", async () => {
    assert.deepEqual([0, 59, 60, 719].map(durationText), ["0 phút", "59 phút", "1 giờ", "11 giờ 59 phút"]);
    const all = await restWarnings(w.db.app, await w.actor(w.hr), {
      from: "2027-04-01",
      to: "2027-04-01",
      action: "shift.manage",
    });
    const next = (limit: number, offset: number) => pageOfWarnings(all, { limit, offset }).next_offset;
    assert.deepEqual([next(1, 0), next(1, 1), next(2, 0)], [1, null, null]);
  });
});
