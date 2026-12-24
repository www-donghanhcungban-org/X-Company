// Chuyển yêu cầu liên hệ thành dự án: đòi cả hai quyền, chỉ yêu cầu đủ điều kiện, một yêu cầu một dự án, không chép dữ liệu của khách.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { InquiryInput, submitInquiry } from "../../lib/inquiry/index.ts";
import { inquiryOfProject, projectOfInquiry } from "../../lib/inquiry/convert.ts";
import { postInquiryConvert } from "../../lib/inquiry/routes.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { cookieFrom, loginThrough, req, seedCompany, seedUser, setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();
interface S {
  cookie: string;
  csrf: string;
}
type Role = "sales" | "project_manager" | "employee";
const GUEST = { name: "Khách Không Được Chép", phone: "0123456781", message: "Nội dung riêng của khách" };

describe("chuyển yêu cầu liên hệ thành dự án", () => {
  let db: TestDb;
  let companyId: string;
  let managerId: string;
  let both: S, sales: S, pm: S, emp: S, stranger: S;

  before(async () => {
    db = await freshDb();
    companyId = (await seedCompany()).companyId;
    const other = (await seedCompany("Công ty Hai")).companyId;
    managerId = (await seedUser(companyId)).employeeId!;
    const who = async (company: string, roles: Role[]): Promise<S> => {
      const u = await seedUser(company, {
        grants: roles.map((role) => ({ role, scopeType: role === "employee" ? "self" : "company" })),
      });
      const r = await loginThrough(u.email);
      return { cookie: cookieFrom(r), csrf: ((await r.json()) as { csrf_token: string }).csrf_token };
    };
    both = await who(companyId, ["sales", "project_manager"]);
    sales = await who(companyId, ["sales"]);
    pm = await who(companyId, ["project_manager"]);
    emp = await who(companyId, ["employee"]);
    stranger = await who(other, ["sales", "project_manager"]);
  });
  after(async () => {
    await db.close();
  });

  let ip = 0;
  const inquiry = async (status = "qualified") => {
    const { code } = await submitInquiry(
      db.app,
      companyId,
      InquiryInput.parse({ submission_id: randomUUID(), ...GUEST, consent: true, elapsed_ms: 9000 }),
      { ip: `10.7.0.${++ip}` },
    );
    const { rows } = await db.admin.query<{ id: string }>(
      "UPDATE inquiry SET status = $2 WHERE code = $1 RETURNING id",
      [code, status],
    );
    return { id: rows[0]!.id, code };
  };
  const convert = (s: S, id: string, over: object = {}) =>
    postInquiryConvert(
      req("POST", `/api/app/inquiries/${id}/convert`, {
        ...s,
        body: {
          code: `DA-${randomUUID().slice(0, 8)}`,
          name: "Nâng cấp trạm điện",
          manager_employee_id: managerId,
          ...over,
        },
      }),
    );
  const code = async (r: Response, status: number, want: string) => {
    const b = (await r.json()) as { code: string };
    assert.deepEqual([r.status, b.code], [status, want]);
  };
  const linked = (id: string) => projectOfInquiry(db.app, companyId, id);

  test("S-WEB-44 dự án mới nối hai chiều với yêu cầu, không chứa dữ liệu của khách", async () => {
    const q = await inquiry();
    const r = await convert(both, q.id);
    assert.equal(r.status, 201, await r.clone().text());
    const { id } = (await r.json()) as { id: string };
    assert.equal((await projectOfInquiry(db.app, companyId, q.id))?.id, id);
    assert.deepEqual(await inquiryOfProject(db.app, companyId, id), { id: q.id, code: q.code });
    const { rows } = await db.admin.query<{ all: string }>(
      `SELECT (SELECT p::text FROM project p WHERE p.id = $1)
              || (SELECT string_agg(a::text, ' ') FROM audit_event a WHERE a.object_id IN ($1::text, $2::text)
                    AND a.action IN ('project.create', 'inquiry.convert')) AS all`,
      [id, q.id],
    );
    for (const v of Object.values(GUEST)) assert.equal(rows[0]!.all.includes(v), false, v);
    assert.match(rows[0]!.all, /inquiry\.convert/);
    assert.match(rows[0]!.all, /project\.create/);
  });

  test("S-WEB-45 api5-bfla POST /api/app/inquiries/[id]/convert: thiếu một trong hai quyền → 403", async () => {
    const q = await inquiry();
    for (const s of [sales, pm, emp]) await code(await convert(s, q.id), 403, "FORBIDDEN");
    assert.equal(await linked(q.id), null);
    assert.equal(
      (await postInquiryConvert(req("POST", `/api/app/inquiries/${q.id}/convert`, { body: {} }))).status,
      401,
    );
  });

  test("S-WEB-45 api1-bola POST /api/app/inquiries/[id]/convert: công ty khác hoặc không có → 404", async () => {
    const q = await inquiry();
    await code(await convert(stranger, q.id), 404, "NOT_FOUND");
    await code(await convert(both, randomUUID()), 404, "NOT_FOUND");
    assert.equal(await linked(q.id), null);
  });

  test("S-WEB-45 sai trạng thái, đã ẩn danh, đã rút đồng ý, bị hạn chế → 409, không có dự án", async () => {
    for (const status of ["new", "assigned", "in_progress", "closed"]) {
      const q = await inquiry(status);
      await code(await convert(both, q.id), 409, "INVALID_STATE");
      assert.equal(await linked(q.id), null);
    }
    const gone = await inquiry();
    await db.admin.query("UPDATE inquiry SET anonymized_at = now() WHERE id = $1", [gone.id]);
    await code(await convert(both, gone.id), 409, "INVALID_STATE");
    const withdrawn = await inquiry();
    await db.admin.query(
      `INSERT INTO consent_record (company_id, subject_type, subject_id, purpose_id, policy_version, event, granted_at,
                                   channel, ui_snapshot_hash, withdrawn_at)
       SELECT company_id, subject_type, subject_id, purpose_id, policy_version, 'withdraw', granted_at, channel, ui_snapshot_hash, now()
         FROM consent_record WHERE subject_id = $1 AND purpose_id = 'inquiry_contact'`,
      [withdrawn.id],
    );
    await code(await convert(both, withdrawn.id), 409, "PROCESSING_RESTRICTED");
    assert.equal(await linked(withdrawn.id), null);
    const restricted = await inquiry();
    await db.admin.query(
      "INSERT INTO processing_restriction (company_id, subject_type, subject_id, kind, reason) VALUES ($1, 'inquiry', $2, 'restrict', 'thử')",
      [companyId, restricted.id],
    );
    await code(await convert(both, restricted.id), 409, "PROCESSING_RESTRICTED");
  });

  test("S-WEB-45 chuyển lần hai → 409; hai người cùng chuyển → đúng một dự án; mã trùng không giữ chỗ yêu cầu", async () => {
    const q = await inquiry();
    const taken = `DA-${randomUUID().slice(0, 8)}`;
    assert.equal((await convert(both, q.id, { code: taken })).status, 201);
    await code(await convert(both, q.id), 409, "DUPLICATE");
    const race = await inquiry();
    await code(await convert(both, race.id, { code: taken }), 409, "DUPLICATE");
    const rs = await Promise.all([convert(both, race.id), convert(both, race.id)]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409]);
  });
});
