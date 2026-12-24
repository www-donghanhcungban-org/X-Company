// HTTP quyền chủ thể dữ liệu (T-040): 401/403 (BFLA), BOLA giữa công ty, Idempotency-Key, luồng tạo → bắt đầu → xử lý → xuất.
// Tên test TĨNH, có tag api1-bola/api5-bfla và "METHOD /api/app/<mẫu>" để `npm run check:authz` đối chiếu.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { meHandler } from "../../lib/identity/routes.ts";
import { base32Decode, hotp } from "../../lib/identity/totp.pure.ts";
import { ApplicationInput, InquiryInput, submitApplication, submitInquiry } from "../../lib/inquiry/index.ts";
import { getApplication, getInquiry, inquiryHistory } from "../../lib/inquiry/inbox.ts";
import { postEmployeeUpdate } from "../../lib/org/routes.ts";
import { getRectify } from "../../lib/privacy/rectify.ts";
import { SELF_DELETE_CONFIRM } from "../../lib/privacy/self-delete.pure.ts";
import {
  getRequestExport,
  getRequests,
  postDeleteOwnAccount,
  postRectify,
  postRequest,
  postRequestAction,
} from "../../lib/privacy/routes.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import {
  cookieFrom,
  req,
  seedCompany,
  seedUser,
  setTestEnv,
  loginThrough,
  nextTotpCode,
  PASSWORD,
  totpStateOf,
} from "../helpers/fixtures.ts";

setTestEnv();
interface S {
  cookie: string;
  csrf: string;
}
async function login(email: string): Promise<S> {
  const r = await loginThrough(email);
  assert.equal(r.status, 200);
  return { cookie: cookieFrom(r), csrf: (await r.json()).csrf_token };
}
const BASE = "/api/app/privacy/requests";

describe("API quyền chủ thể dữ liệu (T-040)", () => {
  let db: TestDb;
  let hr: S, hr2: S, emp: S;
  let code: string;
  let companyId: string;

  before(async () => {
    db = await freshDb();
    const org = await seedCompany();
    companyId = org.companyId;
    const org2 = await seedCompany("Công ty Hai");
    hr = await login(
      (await seedUser(org.companyId, { grants: [{ role: "hr", scopeType: "company" }] })).email,
    );
    hr2 = await login(
      (await seedUser(org2.companyId, { grants: [{ role: "hr", scopeType: "company" }] })).email,
    );
    emp = await login(
      (await seedUser(org.companyId, { grants: [{ role: "employee", scopeType: "self" }] })).email,
    );
    const r = await submitInquiry(
      db.app,
      org.companyId,
      InquiryInput.parse({
        submission_id: randomUUID(),
        name: "Khách HTTP",
        email: "khach.http@example.test",
        message: "Cần báo giá",
        consent: true,
        elapsed_ms: 9000,
      }),
      { ip: "10.5.5.5" },
    );
    code = r.code;
  });
  after(async () => {
    await db.close();
  });

  const create = (s: S | null, body: unknown, key?: string | null) =>
    postRequest(req("POST", BASE, { cookie: s?.cookie, csrf: s?.csrf, body, idempotencyKey: key }));
  const act = (s: S | null, id: string, action: string, body: unknown = {}) =>
    postRequestAction(req("POST", `${BASE}/${id}/${action}`, { cookie: s?.cookie, csrf: s?.csrf, body }));
  const body = (kind: string, ref = code) => ({ subject_type: "inquiry", subject_ref: ref, kind });

  test("api5-bfla GET /api/app/privacy/requests POST /api/app/privacy/requests — chưa đăng nhập 401, không phải HR 403 (kể cả audit denied)", async () => {
    assert.equal((await getRequests(req("GET", BASE))).status, 401);
    assert.equal((await create(null, body("access"))).status, 401);
    const g = await getRequests(req("GET", BASE, { cookie: emp.cookie }));
    assert.equal(g.status, 403);
    assert.equal(g.headers.get("cache-control"), "no-store");
    assert.equal((await create(emp, body("access"))).status, 403);
    const denied = await db.admin.query(
      "SELECT 1 FROM audit_event WHERE action = 'privacy.manage' AND result = 'denied'",
    );
    assert.ok(denied.rowCount! >= 2);
    assert.equal((await db.admin.query("SELECT 1 FROM data_subject_request")).rowCount, 0);
  });

  test("api1-bola GET /api/app/privacy/requests — HR công ty khác không thấy yêu cầu của công ty này", async () => {
    const c = await create(hr, body("restrict"));
    assert.equal(c.status, 201);
    const mine = (await (await getRequests(req("GET", BASE, { cookie: hr.cookie }))).json()).items;
    assert.equal(mine.length, 1);
    assert.equal(typeof mine[0].overdue, "boolean");
    const theirs = (await (await getRequests(req("GET", BASE, { cookie: hr2.cookie }))).json()).items;
    assert.deepEqual(theirs, []);
    const bad = await getRequests(req("GET", `${BASE}?status=zzz`, { cookie: hr.cookie }));
    assert.equal(bad.status, 400);
    const overdue = await getRequests(req("GET", `${BASE}?overdue=1`, { cookie: hr.cookie }));
    assert.deepEqual((await overdue.json()).items, []);
  });

  test("api1-bola api5-bfla POST /api/app/privacy/requests — Idempotency-Key bắt buộc; gửi lại cùng khoá không tạo thêm; mã công ty khác 404; đầu vào sai 400", async () => {
    assert.equal((await create(hr, body("access"), null)).status, 400);
    const key = randomUUID();
    const a = await create(hr, body("access"), key);
    const b = await create(hr, body("access"), key);
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal((await a.json()).request.id, (await b.json()).request.id);
    assert.equal(
      (await db.admin.query("SELECT 1 FROM data_subject_request WHERE kind = 'access'")).rowCount,
      1,
    );
    assert.equal((await create(hr2, body("access"))).status, 404, "mã hồ sơ của công ty khác");
    assert.equal(
      (await create(hr, { ...body("access"), subject_ref: "khach.http@example.test" })).status,
      400,
    );
    assert.equal((await create(hr, body("xoa-het"))).status, 400);
    const dup = await create(hr, body("access"));
    assert.equal(dup.status, 409, "đang có yêu cầu mở cùng loại");
  });

  test("api1-bola api5-bfla POST /api/app/privacy/requests/[id]/[action] — HR công ty khác 404, người không phải HR 403, action lạ 404, reject thiếu căn cứ 422", async () => {
    const id = (await db.admin.query("SELECT id FROM data_subject_request WHERE kind = 'access'")).rows[0].id;
    assert.equal((await act(null, id, "start")).status, 401);
    assert.equal((await act(emp, id, "start")).status, 403);
    assert.equal((await act(hr2, id, "start")).status, 404);
    assert.equal((await act(hr, id, "boom")).status, 404);
    assert.equal((await act(hr, "khong-phai-uuid", "start")).status, 404);
    assert.equal((await act(hr, id, "reject", {})).status, 422);
    const started = await act(hr, id, "start");
    assert.equal(started.status, 200);
    assert.equal((await started.json()).request.status, "in_progress");
    assert.equal((await act(hr, id, "start")).status, 409);
  });

  test("api1-bola api5-bfla GET /api/app/privacy/requests/[id]/[action] — xuất dữ liệu: HR đúng công ty mới được; không phải HR 403; công ty khác 404; yêu cầu không phải access 409", async () => {
    const access = (await db.admin.query("SELECT id FROM data_subject_request WHERE kind = 'access'")).rows[0]
      .id;
    const exp = (s: S | null, id: string, action = "export") =>
      getRequestExport(req("GET", `${BASE}/${id}/${action}`, { cookie: s?.cookie }));
    assert.equal((await exp(null, access)).status, 401);
    assert.equal((await exp(emp, access)).status, 403);
    assert.equal((await exp(hr2, access)).status, 404);
    assert.equal((await exp(hr, access, "khac")).status, 404);
    const ok = await exp(hr, access);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    const j = await ok.json();
    assert.equal(j.data.inquiry.email, "khach.http@example.test");
    const restrict = (await db.admin.query("SELECT id FROM data_subject_request WHERE kind = 'restrict'"))
      .rows[0].id;
    assert.equal((await exp(hr, restrict)).status, 409);
  });

  test("api1-bola GET /api/app/privacy/requests/[id]/[action] — xuất nhân viên gồm thông báo của chính tài khoản, không chứa thông báo người khác (AUD-DATA-007)", async () => {
    const a = await seedUser(companyId, { grants: [{ role: "employee", scopeType: "self" }] });
    const b = await seedUser(companyId, { grants: [{ role: "employee", scopeType: "self" }] });
    const ids = async (email: string) =>
      (await db.admin.query("SELECT id, employee_id FROM app_user WHERE email = $1", [email])).rows[0];
    const ua = await ids(a.email);
    const ub = await ids(b.email);
    const refA = randomUUID();
    const refB = randomUUID();
    const ins = (u: string, ref: string, code: string, ev: number, read: boolean) =>
      db.admin.query(
        `INSERT INTO notification (company_id, user_id, topic, ref_type, ref_id, code, source_event_id, read_at)
         VALUES ($1, $2, 'inquiry.created', 'inquiry', $3, $4, $5, CASE WHEN $6 THEN now() END)`,
        [companyId, u, ref, code, ev, read],
      );
    await ins(ua.id, refA, "LH-AAA", 9001, false);
    await ins(ua.id, randomUUID(), "LH-AA2", 9002, true);
    await ins(ub.id, refB, "LH-BBB", 9003, false);
    const empCode = (await db.admin.query("SELECT code FROM employee WHERE id = $1", [ua.employee_id]))
      .rows[0].code;
    const created = await (
      await create(hr, { subject_type: "employee", subject_ref: empCode, kind: "access" })
    ).json();
    const rid = created.request.id as string;
    const res = await getRequestExport(req("GET", `${BASE}/${rid}/export`, { cookie: hr.cookie }));
    assert.equal(res.status, 200);
    const j = await res.json();
    const list = j.data.notifications as Record<string, unknown>[];
    assert.equal(list.length, 2);
    assert.deepEqual(list.map((n) => n.code).sort(), ["LH-AA2", "LH-AAA"]);
    assert.deepEqual(Object.keys(list[0]!).sort(), [
      "code",
      "created_at",
      "read_at",
      "ref_id",
      "ref_type",
      "topic",
    ]);
    const text = JSON.stringify(j.data);
    assert.ok(!text.includes("LH-BBB") && !text.includes(refB), "không lộ thông báo của người khác");
  });

  test("luồng HR: tạo → bắt đầu → hoàn tất yêu cầu xoá qua HTTP; danh sách phản ánh, phản hồi phát lại theo khoá", async () => {
    const r2 = await submitInquiry(
      db.app,
      companyId,
      InquiryInput.parse({
        submission_id: randomUUID(),
        name: "Khách Cần Xoá HTTP",
        email: "xoa.http@example.test",
        message: "Xoá giúp",
        consent: true,
        elapsed_ms: 9000,
      }),
      { ip: "10.5.5.6" },
    );
    const created = await (await create(hr, body("delete", r2.code))).json();
    const id = created.request.id as string;
    assert.equal((await act(hr, id, "start")).status, 200);
    const key = randomUUID();
    const send = () =>
      postRequestAction(
        req("POST", `${BASE}/${id}/complete`, {
          cookie: hr.cookie,
          csrf: hr.csrf,
          body: {},
          idempotencyKey: key,
        }),
      );
    const first = await send();
    assert.equal(first.status, 200);
    const done = (await first.json()).request;
    assert.equal(done.status, "done");
    assert.equal(done.result.outcome, "anonymized");
    const replay = await send();
    assert.equal(replay.status, 200, "cùng khoá → phát lại, không 409");
    const row = (await db.admin.query("SELECT name, status FROM inquiry WHERE code = $1", [r2.code])).rows[0];
    assert.equal(row.name, "[đã ẩn danh]");
    assert.equal(row.status, "processing_stopped");
  });

  test("api5-bfla POST /api/app/privacy/requests/[id]/[action] — API trả hạn theo loại; respond/extend: thiếu lý do 422, gia hạn lần hai 409, không phải HR 403", async () => {
    const r3 = await submitInquiry(
      db.app,
      companyId,
      InquiryInput.parse({
        submission_id: randomUUID(),
        name: "Khách Hạn",
        email: "khach.han@example.test",
        message: "Cần báo giá",
        consent: true,
        elapsed_ms: 9000,
      }),
      { ip: "10.5.5.7" },
    );
    const c = await (await create(hr, body("delete", r3.code))).json();
    const rq = c.request;
    const ms = (a: string, b: string) => Date.parse(a) - Date.parse(b);
    assert.equal(ms(rq.due_at, rq.received_at), 20 * 86_400_000, "xoá = 20 ngày");
    assert.equal(typeof rq.respond_due_at, "string", "có hạn phản hồi");
    assert.equal(rq.responded_at, null);
    assert.equal((await act(emp, rq.id, "respond")).status, 403);
    assert.equal((await act(emp, rq.id, "extend", { reason: "x" })).status, 403);
    const resp = await act(hr, rq.id, "respond");
    assert.equal(resp.status, 200);
    assert.equal(typeof (await resp.json()).request.responded_at, "string");
    assert.equal((await act(hr, rq.id, "extend", {})).status, 422, "thiếu lý do");
    const ext = await act(hr, rq.id, "extend", { reason: "Cần xác minh danh tính chủ thể" });
    assert.equal(ext.status, 200);
    const extended = (await ext.json()).request;
    assert.equal(ms(extended.due_at, rq.due_at), 15 * 86_400_000);
    assert.equal(extended.extension_days, 15);
    const second = await act(hr, rq.id, "extend", { reason: "Lần hai" });
    assert.equal(second.status, 409);
    assert.equal((await second.json()).error.code, "EXTENSION_ALREADY_USED");
    assert.equal((await act(hr2, rq.id, "extend", { reason: "Công ty khác" })).status, 404);
    const listed = (await (await getRequests(req("GET", BASE, { cookie: hr.cookie }))).json()).items.find(
      (x: { id: string }) => x.id === rq.id,
    );
    assert.equal(listed.respond_overdue, false);
    assert.equal(listed.overdue, false);
  });

  /** Hồ sơ công khai mới + một yêu cầu đang mở của nó. */
  const subject = async (type: "inquiry" | "job_application", kind = "rectify") => {
    const base = {
      submission_id: randomUUID(),
      name: "Nguyễn Văn Sai",
      email: "sai@example.test",
      phone: "0900000000",
      consent: true,
      elapsed_ms: 9000,
    };
    const meta = { ip: `10.7.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` };
    const { code: ref } =
      type === "inquiry"
        ? await submitInquiry(
            db.app,
            companyId,
            InquiryInput.parse({ ...base, message: "Nội dung cũ" }),
            meta,
          )
        : await submitApplication(
            db.app,
            companyId,
            ApplicationInput.parse({ ...base, cover_letter: "Thư cũ" }),
            meta,
          );
    const r = await create(hr, { subject_type: type, subject_ref: ref, kind });
    assert.equal(r.status, 201);
    const row = (await r.json()).request as { id: string; subject_id: string };
    return { requestId: row.id, id: row.subject_id, ref };
  };
  const right = {
    name: "Nguyễn Văn Đúng",
    email: "Dung@example.test",
    phone: null as string | null,
    text: "Nội dung đúng" as string | null,
    version: 1,
  };
  const rectify = (s: S | null, id: string, patch: object = {}) =>
    postRectify(
      req("POST", `${BASE}/${id}/rectify`, {
        cookie: s?.cookie,
        csrf: s?.csrf,
        body: { ...right, ...patch },
      }),
    );
  const requestRow = async (id: string) =>
    (await db.admin.query("SELECT status, result FROM data_subject_request WHERE id = $1", [id])).rows[0];

  test("S-WEB-30: HR sửa dữ liệu khách liên hệ và ứng viên theo yêu cầu; audit và kết quả chỉ có tên trường", async () => {
    const q = await subject("inquiry");
    const seen = await inquiryHistory(db.app, companyId, q.id, { limit: 20, offset: 0 });
    const r = await rectify(hr, q.requestId);
    assert.equal(r.status, 200, await r.clone().text());
    assert.deepEqual(await r.json(), { corrected_fields: ["name", "email", "phone", "message"] });
    const now = (await getInquiry(db.app, companyId, q.id))!;
    assert.deepEqual(
      [now.name, now.email, now.phone, now.message],
      ["Nguyễn Văn Đúng", "dung@example.test", null, "Nội dung đúng"],
    );
    const bidx = await db.admin.query("SELECT phone_enc, phone_bidx, version FROM inquiry WHERE id = $1", [
      q.id,
    ]);
    assert.deepEqual(bidx.rows[0], { phone_enc: null, phone_bidx: null, version: 2 });
    const history = await inquiryHistory(db.app, companyId, q.id, { limit: 20, offset: 0 });
    assert.equal(history.total, seen.total + 1, "người đang xử lý thấy thông tin vừa đổi");

    // Sửa lần hai trong cùng yêu cầu: gộp tên trường; lưu y nguyên thì không ghi thêm.
    assert.equal((await rectify(hr, q.requestId, { version: 2, phone: "0900000000" })).status, 200);
    assert.deepEqual(await (await rectify(hr, q.requestId, { version: 3, phone: "0900000000" })).json(), {
      corrected_fields: [],
    });
    const fields = ["name", "email", "phone", "message"];
    assert.deepEqual(await requestRow(q.requestId), {
      status: "in_progress",
      result: { corrected_fields: fields },
    });
    const done = await act(hr, q.requestId, "complete");
    assert.equal(done.status, 200);
    assert.deepEqual((await requestRow(q.requestId)).result, { corrected_fields: fields });

    const a = await subject("job_application");
    assert.equal((await rectify(hr, a.requestId, { text: "" })).status, 200);
    const app = (await getApplication(db.app, companyId, a.id))!;
    assert.deepEqual([app.name, app.email, app.cover_letter], ["Nguyễn Văn Đúng", "dung@example.test", null]);

    const log = await db.admin.query<{ action: string; before: object; after: object; j: string }>(
      `SELECT action, before, after, row_to_json(v)::text AS j FROM audit_event v
        WHERE object_id = ANY($1::text[]) OR object_id = ANY($2::text[]) ORDER BY seq`,
      [
        [q.id, a.id],
        [q.requestId, a.requestId],
      ],
    );
    const edits = log.rows.filter((x) => x.action === "privacy.rectify");
    assert.equal(edits.length, 3);
    assert.deepEqual(edits[2]!.before, {
      name: "[đã che]",
      email: "[đã che]",
      phone: "[đã che]",
      cover_letter: "[đã che]",
    });
    assert.deepEqual(edits[2]!.after, {
      name: "[đã che]",
      email: "[đã che]",
      phone: null,
      cover_letter: null,
      request_id: a.requestId,
    });
    const stored = await db.admin.query("SELECT row_to_json(i)::text AS j FROM idempotency_record i");
    for (const x of [...log.rows, ...stored.rows])
      assert.doesNotMatch(x.j, /Văn Sai|Văn Đúng|sai@example|dung@example|0900000000|Nội dung đúng/i);
  });

  test("api5-bfla api1-bola POST /api/app/privacy/requests/[id]/rectify: S-WEB-31 sai quyền, công ty, loại, trạng thái, phiên bản → dữ liệu giữ nguyên", async () => {
    const q = await subject("inquiry");
    assert.equal((await rectify(null, q.requestId)).status, 401);
    assert.equal((await rectify(emp, q.requestId)).status, 403);
    assert.equal((await rectify(hr2, q.requestId)).status, 404);
    assert.equal(await getRectify(db.app, randomUUID(), q.requestId), null, "trang của công ty khác");
    assert.equal((await rectify(hr, "khong-phai-uuid")).status, 404);
    const codeOf = async (r: Response) => ((await r.json()) as { code: string }).code;
    assert.equal(await codeOf(await rectify(hr, q.requestId, { version: 7 })), "VERSION_CONFLICT");
    const other = await subject("inquiry", "access");
    assert.equal(await codeOf(await rectify(hr, other.requestId)), "INVALID_STATE");
    assert.equal(await getRectify(db.app, companyId, other.requestId), null);
    // Hai người cùng lưu một phiên bản: đúng một người thành công.
    const both = await Promise.all([rectify(hr, q.requestId), rectify(hr, q.requestId, { name: "Bản B" })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    const closed = await subject("job_application");
    assert.equal((await act(hr, closed.requestId, "reject", { reason: "Không xác minh được" })).status, 200);
    assert.equal(await codeOf(await rectify(hr, closed.requestId)), "INVALID_STATE");
    assert.equal((await getApplication(db.app, companyId, closed.id))!.name, "Nguyễn Văn Sai");
    const anon = await subject("inquiry");
    await db.admin.query("UPDATE inquiry SET name = '[đã ẩn danh]', anonymized_at = now() WHERE id = $1", [
      anon.id,
    ]);
    assert.equal(await codeOf(await rectify(hr, anon.requestId, { version: 2 })), "INVALID_STATE");
    assert.equal((await getRectify(db.app, companyId, anon.requestId))!.anonymized, true);
  });

  test("S-WEB-32: luật của biểu mẫu công khai vẫn áp; hồ sơ đang bị hạn chế xử lý vẫn sửa được", async () => {
    const q = await subject("inquiry");
    for (const [patch, status] of [
      [{ email: null, phone: null }, 422],
      [{ text: "  " }, 422],
      [{ text: "x".repeat(4001) }, 422],
      [{ name: " " }, 400],
      [{ email: "khong-phai-email" }, 400],
      [{ phone: "abc" }, 400],
      [{ status: "closed" }, 400],
    ] as const)
      assert.equal(
        (await rectify(hr, q.requestId, patch)).status,
        status,
        JSON.stringify(patch).slice(0, 60),
      );
    const a = await subject("job_application");
    assert.equal((await rectify(hr, a.requestId, { email: null, phone: "0900000000" })).status, 422);
    assert.equal((await rectify(hr, a.requestId, { text: "x".repeat(8000) })).status, 200);
    const limit = await create(hr, body("restrict", q.ref));
    const { id } = (await limit.json()).request;
    assert.equal((await act(hr, id, "complete")).status, 200);
    assert.equal((await rectify(hr, q.requestId)).status, 200);
  });

  test("S-WEB-30: chỉ khác khoảng trắng cuối hoặc kiểu xuống dòng thì không báo là đã sửa", async () => {
    const a = await subject("job_application");
    await db.admin.query("UPDATE job_application SET cover_letter = $2, name = name || ' ' WHERE id = $1", [
      a.id,
      "Dòng một\r\nDòng hai\n ",
    ]);
    const { rows } = await db.admin.query("SELECT version FROM job_application WHERE id = $1", [a.id]);
    const r = await rectify(hr, a.requestId, {
      version: rows[0].version,
      name: "Nguyễn Văn Sai",
      email: "sai@example.test",
      phone: null,
      text: "Dòng một\nDòng hai",
    });
    assert.deepEqual(await r.json(), { corrected_fields: ["phone"] });
  });

  test("S-WEB-33: yêu cầu của nhân viên — sửa ở hồ sơ, hoàn tất ghi tên trường đã sửa kể từ khi nhận", async () => {
    const u = await seedUser(companyId, { grants: [{ role: "employee", scopeType: "self" }] });
    let version = 0;
    const edit = (patch: object) =>
      postEmployeeUpdate(
        req("POST", `/api/app/org/employees/${u.employeeId}/update`, {
          cookie: hr.cookie,
          csrf: hr.csrf,
          body: {
            full_name: "Tên cũ",
            work_email: null,
            phone: null,
            hired_on: "2026-01-01",
            version: ++version,
            ...patch,
          },
        }),
      );
    assert.equal((await edit({})).status, 200); // trước khi nhận yêu cầu: không tính
    const r = await create(hr, { subject_type: "employee", subject_ref: u.employeeId, kind: "rectify" });
    const { id } = (await r.json()).request;
    assert.equal((await rectify(hr, id)).status, 409, "nhân viên không sửa qua đường này");
    assert.equal((await edit({ work_email: "moi@example.test" })).status, 200);
    assert.equal((await act(hr, id, "complete")).status, 200);
    assert.deepEqual((await requestRow(id)).result, { corrected_fields: ["work_email"] });
  });
});

// Xoá tài khoản TỰ PHỤC VỤ (T-121, CMP-RIGHTS-007, D-075): xác thực lại trong cùng request, chủ thể luôn là chính mình.
describe("xoá tài khoản tự phục vụ (T-121)", () => {
  let db: TestDb;
  let companyId: string;
  const DEL = "/api/app/me/delete";
  const del = (s: S | null, body: unknown, key?: string | null) =>
    postDeleteOwnAccount(req("POST", DEL, { cookie: s?.cookie, csrf: s?.csrf, body, idempotencyKey: key }));
  const valid = (over: Record<string, unknown> = {}) => ({
    password: PASSWORD,
    confirm: SELF_DELETE_CONFIRM,
    ...over,
  });
  const me = (s: S) => meHandler(req("GET", "/api/app/me", { cookie: s.cookie }));
  const codeOf = async (r: Response) => ((await r.json()) as { error: { code: string } }).error.code;
  const pwFailures = async (email: string) =>
    (
      await db.admin.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM login_attempt WHERE email = $1 AND NOT success",
        [email],
      )
    ).rows[0]!.n;
  type Grants = NonNullable<Parameters<typeof seedUser>[1]>["grants"];
  const newUser = async (grants: Grants = [{ role: "employee", scopeType: "self" }], withEmployee = true) => {
    const u = await seedUser(companyId, { grants, withEmployee });
    return { ...u, s: await login(u.email) };
  };
  const accountOf = async (userId: string) =>
    (
      await db.admin.query(
        "SELECT email, password_hash, totp_secret_enc, disabled_at FROM app_user WHERE id = $1",
        [userId],
      )
    ).rows[0];

  before(async () => {
    db = await freshDb();
    companyId = (await seedCompany("Công ty Xoá")).companyId;
  });
  after(async () => {
    await db.close();
  });

  test("api5-bfla POST /api/app/me/delete — chưa đăng nhập 401; tài khoản không gắn nhân viên 403 (audit denied); thiếu Idempotency-Key 400; thiếu CSRF 403", async () => {
    assert.equal((await del(null, valid())).status, 401);
    const noEmp = await newUser([], false);
    const denied = await del(noEmp.s, valid());
    assert.equal(denied.status, 403);
    const audit = await db.admin.query(
      "SELECT 1 FROM audit_event WHERE action = 'account.delete_own' AND result = 'denied' AND actor_user_id = $1",
      [noEmp.userId],
    );
    assert.equal(audit.rowCount, 1);
    const e = await newUser();
    assert.equal((await del(e.s, valid(), null)).status, 400, "thiếu Idempotency-Key");
    assert.equal((await del({ cookie: e.s.cookie, csrf: "" }, valid())).status, 403, "thiếu CSRF");
    assert.equal((await me(e.s)).status, 200, "tài khoản còn nguyên");
    assert.equal((await me(noEmp.s)).status, 200);
  });

  test("api5-bfla POST /api/app/me/delete — thiếu/sai confirm hoặc khoá lạ → 400 trước khi kiểm mật khẩu; sai mật khẩu → 403 và tăng đếm sai", async () => {
    const e = await newUser();
    const noConfirm = await del(e.s, { password: PASSWORD });
    assert.equal(noConfirm.status, 400);
    assert.equal(await codeOf(noConfirm), "VALIDATION");
    assert.equal((await del(e.s, valid({ confirm: "xoa tai khoan" }))).status, 400);
    assert.equal((await del(e.s, valid({ password: "" }))).status, 400);
    assert.equal(await pwFailures(e.email), 0, "400 không chạm bộ đếm mật khẩu");

    const wrong = await del(e.s, valid({ password: "Sai-mat-khau-hoan-toan-1" }));
    assert.equal(wrong.status, 403);
    assert.equal(await codeOf(wrong), "REAUTH_FAILED");
    assert.equal(await pwFailures(e.email), 1, "sai mật khẩu tính vào bộ đếm đăng nhập");
    assert.equal(
      (
        await db.admin.query(
          "SELECT 1 FROM audit_event WHERE action = 'auth.reauth' AND result = 'denied' AND actor_user_id = $1",
          [e.userId],
        )
      ).rowCount,
      1,
    );
    assert.equal((await me(e.s)).status, 200, "phiên còn hiệu lực");
    assert.ok((await accountOf(e.userId)).password_hash !== null);
    assert.equal((await db.admin.query("SELECT 1 FROM data_subject_request")).rowCount, 0);
  });

  test("api1-bola POST /api/app/me/delete — người khác không xoá được tài khoản của tôi: không có tham số chủ thể (khoá lạ 400), chỉ tài khoản của phiên bị xoá", async () => {
    const mine = await newUser();
    const other = await newUser();
    const mineEmail = (await accountOf(mine.userId)).email;
    for (const extra of [
      { user_id: mine.userId },
      { employee_id: mine.employeeId },
      { subject_ref: mine.employeeId },
    ]) {
      const r = await del(other.s, valid(extra));
      assert.equal(r.status, 400, JSON.stringify(Object.keys(extra)));
    }
    const res = await del(other.s, valid());
    assert.equal(res.status, 200);
    assert.equal((await me(mine.s)).status, 200, "tài khoản của tôi không bị đụng");
    assert.equal((await accountOf(mine.userId)).email, mineEmail);
    assert.equal((await accountOf(other.userId)).disabled_at instanceof Date, true);
    const subjects = (
      await db.admin.query(
        "SELECT subject_id FROM data_subject_request WHERE kind = 'delete' AND status = 'done'",
      )
    ).rows.map((r) => r.subject_id);
    assert.deepEqual(subjects, [other.employeeId]);
  });

  test("api1-bola POST /api/app/me/delete — xoá xong: mọi phiên cũ 401, đăng nhập lại thất bại, cookie bị xoá; yêu cầu ghi phần xoá/giữ", async () => {
    const e = await newUser();
    const second = await login(e.email); // phiên thứ hai (thiết bị khác)
    const key = randomUUID();
    const res = await del(e.s, valid(), key);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("set-cookie") ?? "", /Max-Age=0/);
    assert.equal(res.headers.get("clear-site-data"), '"cache", "storage"');
    const rq = (await res.json()).request;
    assert.equal(rq.status, "done");
    assert.equal(rq.kind, "delete");
    assert.equal(rq.subject_type, "employee");
    assert.equal(rq.result.erased, true);
    assert.equal(rq.result.deleted.account.sessions, 2);
    assert.equal(rq.result.deleted.account.account, 1);
    const retained = rq.result.retained as { reason: string }[];
    assert.ok(retained.length >= 2 && retained.every((r) => r.reason.length > 0));
    assert.equal((await me(e.s)).status, 401);
    assert.equal((await me(second)).status, 401);
    assert.equal((await loginThrough(e.email)).status, 401, "đăng nhập lại thất bại");
    assert.equal((await del(e.s, valid(), key)).status, 401, "gửi lại cùng khoá: phiên đã mất");
    const acc = await accountOf(e.userId);
    assert.equal(acc.password_hash, null);
    assert.notEqual(acc.email, e.email.toLowerCase());
  });

  test("api1-bola POST /api/app/me/delete — TOTP đã bật: thiếu mã 403, mã đã dùng (phát lại) 403 và tăng đếm sai TOTP; mã mới → xoá, xoá cả bí mật TOTP", async () => {
    const h = await newUser([{ role: "hr", scopeType: "company" }]); // vai trò bắt buộc TOTP → đăng ký ở lần đăng nhập
    const st = await totpStateOf(h.email);
    assert.ok(st.secret !== null && st.lastStep !== null);
    const mfaFailures = async () =>
      (
        await db.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM mfa_failure WHERE user_id = $1", [
          h.userId,
        ])
      ).rows[0]!.n;
    const missing = await del(h.s, valid());
    assert.equal(missing.status, 403);
    assert.equal(await codeOf(missing), "MFA_CODE_REQUIRED");
    const used = hotp(base32Decode(st.secret!)!, st.lastStep!);
    const replay = await del(h.s, valid({ totp: used }));
    assert.equal(replay.status, 403);
    assert.equal(await codeOf(replay), "INVALID_MFA_CODE");
    assert.equal(await mfaFailures(), 1, "phát lại tính vào bộ đếm sai TOTP");
    assert.equal((await me(h.s)).status, 200);
    const fresh = await nextTotpCode(st.secret!, st.lastStep);
    const ok = await del(h.s, valid({ totp: fresh }));
    assert.equal(ok.status, 200);
    const acc = await accountOf(h.userId);
    assert.equal(acc.totp_secret_enc, null);
    assert.equal(await mfaFailures(), 0, "lần sai TOTP của tài khoản đã xoá cũng xoá");
  });

  test("api1-bola POST /api/app/me/delete — sysadmin hiệu lực cuối: 409, không xoá gì, không tính là lần sai mật khẩu", async () => {
    const a = await newUser([{ role: "sysadmin", scopeType: "company" }]);
    const st = await totpStateOf(a.email);
    const before = await pwFailures(a.email);
    const r = await del(a.s, valid({ totp: await nextTotpCode(st.secret!, st.lastStep) }));
    assert.equal(r.status, 409);
    assert.equal(await codeOf(r), "LAST_SYSADMIN");
    assert.equal(await pwFailures(a.email), before);
    assert.equal((await me(a.s)).status, 200);
    assert.ok((await accountOf(a.userId)).password_hash !== null);
  });

  test("api1-bola POST /api/app/me/delete — hai request song song cùng phiên: đúng một lần xoá, request kia bị từ chối (không 500)", async () => {
    const e = await newUser();
    const rs = await Promise.all([del(e.s, valid()), del(e.s, valid())]);
    const codes = rs.map((r) => r.status).sort();
    assert.equal(codes.filter((c) => c === 200).length, 1, JSON.stringify(codes));
    assert.ok(
      codes.every((c) => [200, 401, 403, 409].includes(c)),
      JSON.stringify(codes),
    );
    const n = await db.admin.query(
      "SELECT 1 FROM data_subject_request WHERE subject_id = $1 AND kind = 'delete' AND status = 'done'",
      [e.employeeId],
    );
    assert.equal(n.rowCount, 1);
  });
});
