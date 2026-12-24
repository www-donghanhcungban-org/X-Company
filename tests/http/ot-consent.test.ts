// Đồng ý làm thêm sau khi đơn đã tạo và đơn vượt hạn mức kèm căn cứ (F-005; S-AT-56, S-AT-57) qua route thật, Postgres thật.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { pendingApprovals } from "../../lib/attendance/approvals.ts";
import { getMyRequests } from "../../lib/attendance/leave-routes.ts";
import { postDecision, postOt, postOtConsent } from "../../lib/attendance/request-routes.ts";
import { attendanceWorld, expectError, type Session, type World } from "../helpers/attendance.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();

describe("làm thêm: đồng ý sau và vượt hạn mức", () => {
  let w: World;
  before(async () => {
    w = await attendanceWorld();
  });
  after(async () => {
    await w.db.close();
  });
  const send = (body: object, s = w.emp) =>
    w.post(postOt, "/ot-requests", s, {
      business_date: "2027-02-01",
      minutes: 60,
      reason: "gấp",
      consent: true,
      ...body,
    });
  const consent = (s: Session, id: string) => w.post(postOtConsent, `/ot-requests/${id}/consent`, s);
  const approve = (s: Session, id: string) =>
    w.post(postDecision, `/approvals/ot/${id}/approve`, s, { note: null });
  const mine = async (id: string) =>
    (await w.get(getMyRequests, "/me/requests", w.emp)).body.items.find((x: { id: string }) => x.id === id);

  test("S-AT-56 đơn chưa đồng ý không duyệt được; chính chủ đồng ý rồi thì duyệt được; đồng ý lần hai → 404", async () => {
    const { id } = (await send({ consent: false })).body;
    assert.equal((await mine(id)).awaiting_consent, true);
    expectError(await approve(w.lead, id), 422, "OT_CONSENT_REQUIRED");
    assert.equal((await consent(w.emp, id)).status, 200);
    assert.equal((await mine(id)).awaiting_consent, false);
    expectError(await consent(w.emp, id), 404, "NOT_FOUND");
    assert.equal((await approve(w.lead, id)).status, 200);
  });

  test("S-AT-56 api1-bola POST /api/app/ot-requests/[id]/consent — đồng nghiệp, trưởng nhóm, HR, công ty khác → 404 và đơn vẫn chờ; đơn đã từ chối → 404", async () => {
    const { id } = (await send({ consent: false })).body;
    for (const s of [w.colleague, w.lead, w.hr, w.hrOther])
      expectError(await consent(s, id), 404, "NOT_FOUND");
    assert.equal((await mine(id)).awaiting_consent, true);
    await w.post(postDecision, `/approvals/ot/${id}/reject`, w.lead, { note: "không cần" });
    expectError(await consent(w.emp, id), 404, "NOT_FOUND");
    assert.equal((await mine(id)).awaiting_consent, false);
  });

  test("S-AT-57 vượt hạn mức: thiếu căn cứ → 422; có căn cứ → người duyệt thấy căn cứ, trưởng nhóm → 403, HR duyệt được", async () => {
    const big = { business_date: "2027-02-02", minutes: 300 };
    const no = await send(big);
    expectError(no, 422, "OT_LIMIT_DAY");
    assert.match(no.body.error.message, /căn cứ/);
    expectError(await send({ ...big, exception_basis: "   " }), 422, "OT_LIMIT_DAY");
    assert.equal((await send({ ...big, exception_basis: "x".repeat(1001) })).status, 400);
    const r = await send({ ...big, exception_basis: "Quyết định 12 của Nguyễn Văn Kín" });
    assert.equal(r.status, 201);
    const item = (await pendingApprovals(w.db.app, await w.actor(w.lead))).find((x) => x.id === r.body.id)!;
    assert.match(item.summary, /Có căn cứ vượt hạn mức: Quyết định 12/);
    expectError(await approve(w.lead, r.body.id), 403, "FORBIDDEN");
    assert.equal((await approve(w.hr, r.body.id)).status, 200);
    const { rows } = await w.db.admin.query<{ x: string }>(
      "SELECT a::text AS x FROM audit_event a WHERE object_id = $1",
      [r.body.id],
    );
    assert.ok(rows.length >= 2 && rows.every((a) => !a.x.includes("Văn Kín")), "audit không chép căn cứ");
  });
});
