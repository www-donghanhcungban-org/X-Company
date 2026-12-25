// Đồng ý RIÊNG của nhân viên cho việc ghi vị trí khi chấm công (D-032): tự cấp, tự rút qua route thật, Postgres thật.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { geoGate } from "../../lib/attendance/events.ts";
import { consentText, GEO_NOTICE_VERSION, getGeoConsent, recordConsent } from "../../lib/privacy/consent.ts";
import { completeRequest, createRequest, startRequest } from "../../lib/privacy/index.ts";
import { withTx } from "../../lib/db/index.ts";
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

  test("S-AT-85 mỗi lần cấp/rút đổi `revision`; 8 lượt cấp cùng lúc chỉ thêm một dòng", async () => {
    flag(true);
    const before = (await rows()).length;
    const replies = await Promise.all(Array.from({ length: 8 }, () => set(w.colleague, true)));
    assert.deepEqual(new Set(replies.map((r) => r.status)), new Set([200]));
    assert.equal((await rows()).length, before + 1);
    const granted = (await getGeoConsent(w.db.admin, w.colleague.employeeId)).revision;
    assert.equal((await set(w.colleague, false, { seen: granted })).status, 200);
    assert.notEqual((await getGeoConsent(w.db.admin, w.colleague.employeeId)).revision, granted);
  });

  test("S-AT-86 đồng ý cho văn bản cũ → báo cũ; đồng ý lại ghi phiên bản mới", async () => {
    flag(true);
    const who = w.outsider.employeeId;
    await withTx((tx) =>
      recordConsent(tx, {
        companyId: w.org.companyId,
        subjectType: "employee",
        subjectId: who,
        purposeId: "geo_attendance",
        policyVersion: "2026-01-01",
        channel: "app",
        at: new Date(),
      }),
    );
    assert.equal((await getGeoConsent(w.db.admin, who)).outdated, true);
    assert.equal((await set(w.outsider, true)).status, 200);
    assert.equal((await getGeoConsent(w.db.admin, who)).outdated, false);
  });

  test("S-AT-87 đã tự rút rồi HR hoàn tất yêu cầu rút đồng ý → hoàn tất, ghi là đã rút trước", async () => {
    flag(true);
    assert.equal((await set(w.hr, true)).status, 200);
    const actor = { userId: w.hr.userId, companyId: w.org.companyId };
    const request = await withTx((tx) =>
      createRequest(tx, actor, {
        subject_type: "employee",
        subject_ref: w.hr.employeeId,
        kind: "withdraw_consent",
      }),
    );
    await withTx((tx) => startRequest(tx, actor, request.id));
    assert.equal((await set(w.hr, false)).status, 200);
    const done = await withTx((tx) => completeRequest(tx, actor, request.id));
    assert.equal(done.status, "done");
  });

  test("tài khoản đã vô hiệu không ghi được đồng ý (đường xoá chạy chồng)", async () => {
    flag(true);
    const gone = await w.member([]);
    await w.db.admin.query("UPDATE app_user SET disabled_at = now() WHERE id = $1", [gone.userId]);
    const { setGeoConsent } = await import("../../lib/privacy/consent.ts");
    await assert.rejects(
      () => withTx((tx) => setGeoConsent(tx, { ...gone, companyId: w.org.companyId }, true)),
      { code: "FORBIDDEN" },
    );
  });

  test("đang xoá hồ sơ (giữ khoá hàng) thì lượt cấp phải chờ rồi bị từ chối", async () => {
    flag(true);
    const gone = await w.member([]);
    const { setGeoConsent } = await import("../../lib/privacy/consent.ts");
    let locked!: () => void;
    let release!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const hold = new Promise<void>((r) => (release = r));
    const erasing = withTx(async (tx) => {
      await tx.query("SELECT 1 FROM employee WHERE id = $1 FOR NO KEY UPDATE", [gone.employeeId]);
      await tx.query("UPDATE app_user SET disabled_at = now() WHERE id = $1", [gone.userId]);
      locked();
      await hold;
    });
    await isLocked;
    const granting = assert.rejects(
      () => withTx((tx) => setGeoConsent(tx, { ...gone, companyId: w.org.companyId }, true)),
      { code: "FORBIDDEN" },
    );
    await new Promise((r) => setTimeout(r, 300));
    release();
    await Promise.all([erasing, granting]);
  });

  test("đổi chữ văn bản đồng ý thì phải đổi GEO_NOTICE_VERSION", () => {
    const hash = createHash("sha256").update(consentText("geo_attendance")).digest("hex").slice(0, 16);
    assert.deepEqual([GEO_NOTICE_VERSION, hash], ["2026-10-19", "afbf77ae6acdc917"]);
  });
});
