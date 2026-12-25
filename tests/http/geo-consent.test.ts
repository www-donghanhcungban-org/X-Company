// Đồng ý RIÊNG của nhân viên cho việc ghi vị trí khi chấm công (D-032): tự cấp, tự rút qua route thật, Postgres thật.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { geoGate } from "../../lib/attendance/events.ts";
import { getGeoConsent } from "../../lib/privacy/consent.ts";
import { postGeoConsent } from "../../lib/privacy/routes.ts";
import { attendanceWorld, expectError, type Session, type World } from "../helpers/attendance.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();

describe("đồng ý vị trí chấm công", () => {
  let w: World;
  before(async () => {
    w = await attendanceWorld();
  });
  after(async () => {
    await w.db.close();
  });
  const flag = (on: boolean) => {
    process.env.GEO_CAPTURE_ENABLED = on ? "true" : "false";
  };
  const set = (s: Session, consent: boolean, extra: object = {}) =>
    w.post(postGeoConsent, "/me/geo-consent", s, { consent, ...extra });
  const rows = async () =>
    (
      await w.db.admin.query<{ subject_id: string; event: string; channel: string }>(
        "SELECT subject_id, event, channel FROM consent_record WHERE purpose_id = 'geo_attendance' ORDER BY id",
      )
    ).rows;

  test("S-AT-82 cổng tắt: không nhận đồng ý (409), rút vẫn được; không ghi gì", async () => {
    flag(false);
    expectError(await set(w.emp, true), 409, "GEO_DISABLED");
    assert.equal((await set(w.emp, false)).status, 200);
    assert.deepEqual(await rows(), []);
  });

  test("S-AT-83 cấp → cổng GPS nhận; cấp lại không thêm dòng; rút → cổng bỏ toạ độ; mỗi lần đổi có audit", async () => {
    flag(true);
    assert.equal(await geoGate(w.db.admin, w.emp.employeeId), "no_consent");
    assert.equal((await set(w.emp, true)).status, 200);
    assert.equal((await set(w.emp, true)).status, 200);
    assert.equal(await geoGate(w.db.admin, w.emp.employeeId), null);
    assert.equal((await getGeoConsent(w.db.admin, w.emp.employeeId)).granted, true);
    assert.equal((await set(w.emp, false)).status, 200);
    assert.equal(await geoGate(w.db.admin, w.emp.employeeId), "no_consent");
    assert.deepEqual(
      (await rows()).map((r) => [r.subject_id, r.event, r.channel]),
      [
        [w.emp.employeeId, "grant", "app"],
        [w.emp.employeeId, "withdraw", "app"],
      ],
    );
    const audit = await w.db.admin.query<{ action: string }>(
      "SELECT action FROM audit_event WHERE object_type = 'consent' ORDER BY seq",
    );
    assert.deepEqual(
      audit.rows.map((r) => r.action),
      ["consent.grant", "consent.withdraw"],
    );
  });

  test("S-AT-84 api1-bola POST /api/app/me/geo-consent — chủ thể luôn là người gọi dù thân mang id người khác; thiếu trường → 400", async () => {
    flag(true);
    assert.equal((await set(w.lead, true, { employee_id: w.emp.employeeId })).status, 200);
    assert.equal((await getGeoConsent(w.db.admin, w.emp.employeeId)).granted, false);
    assert.equal((await getGeoConsent(w.db.admin, w.lead.employeeId)).granted, true);
    const bad = await w.post(postGeoConsent, "/me/geo-consent", w.emp, {});
    assert.equal(bad.status, 400);
  });
});
