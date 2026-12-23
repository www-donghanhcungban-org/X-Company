// HTTP hộp tiếp nhận (day-du-8): cập nhật liên hệ, quy tắc phân công, trạng thái hồ sơ ứng viên, tải tệp hồ sơ.
// 401/403 (BFLA), BOLA giữa công ty, chống ghi đè, ca biên. Tên test TĨNH để `npm run check:authz` đối chiếu.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { withTx } from "../../lib/db/index.ts";
import { getStorage } from "../../lib/files/storage.ts";
import { ApplicationInput, InquiryInput, submitApplication, submitInquiry } from "../../lib/inquiry/index.ts";
import {
  getApplication,
  getInquiry,
  inquiryHistory,
  listApplicationRows,
  listInquiryHandlers,
  listInquiryRoutes,
  listInquiryRows,
} from "../../lib/inquiry/inbox.ts";
import {
  getApplicationFile,
  postApplicationStatus,
  postInquiryRoute,
  postInquiryRouteDelete,
  postInquiryUpdate,
} from "../../lib/inquiry/routes.ts";
import { MAX_PAGE } from "../../lib/nen/pagination.ts";
import { completeRequest, createRequest, registerSubjectFile } from "../../lib/privacy/index.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { cookieFrom, loginThrough, req, seedCompany, seedUser, setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();
process.env.FILE_STORAGE_DIR = mkdtempSync(path.join(tmpdir(), "xc-inbox-"));

interface S {
  cookie: string;
  csrf: string;
  userId: string;
}
const PDF = Buffer.from("%PDF-1.4\n%CV thử\n");

describe("API hộp tiếp nhận", () => {
  let db: TestDb;
  let companyId: string;
  let sales: S, sales2: S, hr: S, emp: S, strangerSales: S, strangerHr: S;

  before(async () => {
    db = await freshDb();
    companyId = (await seedCompany()).companyId;
    const other = (await seedCompany("Công ty Hai")).companyId;
    const who = async (company: string, role: "sales" | "hr" | "employee"): Promise<S> => {
      const u = await seedUser(company, {
        grants: [{ role, scopeType: role === "employee" ? "self" : "company" }],
      });
      const r = await loginThrough(u.email);
      assert.equal(r.status, 200);
      return { cookie: cookieFrom(r), csrf: (await r.json()).csrf_token, userId: u.userId };
    };
    sales = await who(companyId, "sales");
    sales2 = await who(companyId, "sales");
    hr = await who(companyId, "hr");
    emp = await who(companyId, "employee");
    strangerSales = await who(other, "sales");
    strangerHr = await who(other, "hr");
  });
  after(async () => {
    await db.close();
  });

  let ip = 0;
  const inquiry = async (service?: string) => {
    const { code } = await submitInquiry(
      db.app,
      companyId,
      InquiryInput.parse({
        submission_id: randomUUID(),
        name: "Khách Hộp Thư",
        phone: "0123456781",
        message: "Cần báo giá",
        service,
        consent: true,
        elapsed_ms: 9000,
      }),
      { ip: `10.8.0.${++ip}` },
    );
    const { rows } = await db.admin.query<{ id: string }>("SELECT id FROM inquiry WHERE code = $1", [code]);
    return { id: rows[0]!.id, code };
  };
  const application = async () => {
    const { code } = await submitApplication(
      db.app,
      companyId,
      ApplicationInput.parse({
        submission_id: randomUUID(),
        name: "Ứng Viên Một",
        email: "ung.vien@example.test",
        cover_letter: "Thư ứng tuyển",
        consent: true,
        elapsed_ms: 9000,
      }),
      { ip: `10.9.0.${++ip}` },
    );
    const { rows } = await db.admin.query<{ id: string }>("SELECT id FROM job_application WHERE code = $1", [
      code,
    ]);
    return { id: rows[0]!.id, code };
  };
  const version = async (id: string) => (await inquiryHistory(db.app, companyId, id, MAX_PAGE)).total;
  const update = (s: S, id: string, body: unknown) =>
    postInquiryUpdate(req("POST", `/api/app/inquiries/${id}/update`, { ...s, body }));
  const route = (s: S, body: unknown) =>
    postInquiryRoute(req("POST", "/api/app/inquiry-routes", { ...s, body }));
  const unroute = (s: S, id: string) =>
    postInquiryRouteDelete(req("POST", `/api/app/inquiry-routes/${id}/delete`, { ...s }));
  const move = (s: S, id: string, from: string, to: string) =>
    postApplicationStatus(req("POST", `/api/app/applications/${id}/status`, { ...s, body: { from, to } }));
  const file = (s: Partial<S>, id: string, fileId: string) =>
    getApplicationFile(req("GET", `/api/app/applications/${id}/files/${fileId}`, s));
  const code = async (r: Response, status: number, want: string) => {
    const b = (await r.json()) as { code: string };
    assert.deepEqual([r.status, b.code], [status, want]);
  };
  const body = (v: number, status: string, assignee: string | null, note?: string) => ({
    version: v,
    status,
    assignee_user_id: assignee,
    note: note ?? null,
  });

  test("401 khi không có phiên ở mọi route", async () => {
    const id = randomUUID();
    const anon = { cookie: "", csrf: "", userId: "" };
    assert.equal((await update(anon, id, {})).status, 401);
    assert.equal((await route(anon, {})).status, 401);
    assert.equal((await unroute(anon, id)).status, 401);
    assert.equal((await move(anon, id, "new", "screening")).status, 401);
    assert.equal((await file({}, id, id)).status, 401);
  });

  test("api5-bfla POST /api/app/inquiries/[id]/update: nhân viên và nhân sự 403", async () => {
    const q = await inquiry();
    for (const s of [emp, hr]) assert.equal((await update(s, q.id, body(1, "closed", null))).status, 403);
  });

  test("api1-bola POST /api/app/inquiries/[id]/update: kinh doanh công ty khác → 404, dữ liệu không đổi", async () => {
    const q = await inquiry();
    assert.equal((await update(strangerSales, q.id, body(await version(q.id), "closed", null))).status, 404);
    assert.equal(await getInquiry(db.app, randomUUID(), q.id), null);
    assert.equal((await getInquiry(db.app, companyId, q.id))!.status, "new");
  });

  test("liên hệ mới: chọn người phụ trách mà giữ trạng thái Mới → tự thành Đã giao; không chọn ai → vẫn báo chưa đổi", async () => {
    const q = await inquiry();
    await code(await update(sales, q.id, body(await version(q.id), "new", null)), 409, "INVALID_STATE");
    const r = await update(sales, q.id, body(await version(q.id), "new", sales.userId, "Giao cho tôi"));
    assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
    const row = (await getInquiry(db.app, companyId, q.id))!;
    assert.deepEqual([row.status, row.assignee_user_id], ["assigned", sales.userId]);
    const h = (await inquiryHistory(db.app, companyId, q.id, MAX_PAGE)).page.items[0]!;
    assert.deepEqual([h.to_status, h.note], ["assigned", "Giao cho tôi"]);
  });

  test("liên hệ: giao việc → ghi chú → đổi người → đóng; lịch sử và người phụ trách đúng, audit không chứa ghi chú", async () => {
    const q = await inquiry();
    const go = async (status: string, who: string | null, note?: string) => {
      const r = await update(sales, q.id, body(await version(q.id), status, who, note));
      assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
    };
    await go("assigned", sales.userId);
    await code(
      await update(sales, q.id, body(await version(q.id), "assigned", sales.userId)),
      409,
      "INVALID_STATE",
    );
    await go("assigned", sales.userId, "Đã gọi, hẹn mai");
    await go("assigned", sales2.userId);
    await go("in_progress", sales2.userId);
    await go("closed", sales2.userId, "Khách đã ký");
    const h = await inquiryHistory(db.app, companyId, q.id, MAX_PAGE);
    assert.equal(h.page.items[0]!.to_status, "closed");
    assert.equal(h.page.items[0]!.note, "Khách đã ký");
    assert.ok(h.page.items.some((x) => x.note === "Đã gọi, hẹn mai" && x.to_status === "assigned"));
    const mine = await listInquiryRows(db.app, companyId, { assigneeUserId: sales2.userId }, MAX_PAGE);
    assert.ok(mine.items.some((i) => i.id === q.id && i.phone === "0123456781"));
    // Đóng rồi vẫn thêm được ghi chú, nhưng không mở lại hay đổi người.
    await go("closed", sales2.userId, "Bổ sung");
    await code(
      await update(sales, q.id, body(await version(q.id), "assigned", sales.userId)),
      409,
      "INVALID_STATE",
    );
    await code(
      await update(sales, q.id, body(await version(q.id), "closed", sales.userId)),
      409,
      "INVALID_STATE",
    );
    const { rows } = await db.admin.query(
      "SELECT before, after FROM audit_event WHERE object_type = 'inquiry' AND object_id = $1",
      [q.id],
    );
    assert.ok(rows.length >= 6);
    assert.doesNotMatch(JSON.stringify(rows), /Khách đã ký|Đã gọi/);
  });

  test("liên hệ: phiên bản cũ → 409; không đổi gì → 409; thiếu người phụ trách, người không có quyền → 422; ghi chú quá dài → 400", async () => {
    const q = await inquiry();
    const v = await version(q.id);
    await code(await update(sales, q.id, body(v, "new", null)), 409, "INVALID_STATE");
    await code(await update(sales, q.id, body(v, "assigned", null)), 422, "VALIDATION");
    await code(await update(sales, q.id, body(v, "assigned", hr.userId)), 422, "INVALID_REFERENCE");
    await code(
      await update(sales, q.id, body(v, "assigned", strangerSales.userId)),
      422,
      "INVALID_REFERENCE",
    );
    assert.equal(
      (await update(sales, q.id, body(v, "assigned", sales.userId, "a".repeat(2001)))).status,
      400,
    );
    assert.equal((await update(sales, q.id, body(v, "assigned", sales.userId))).status, 200);
    await code(await update(sales2, q.id, body(v, "closed", sales.userId)), 409, "VERSION_CONFLICT");
    assert.equal((await update(sales, randomUUID(), body(0, "closed", null))).status, 404);
    assert.equal((await update(sales, "la", body(0, "closed", null))).status, 404);
  });

  test("liên hệ: hai người cập nhật cùng lúc trên cùng phiên bản → đúng một người thắng", async () => {
    const q = await inquiry();
    const v = await version(q.id);
    const rs = await Promise.all([
      update(sales, q.id, body(v, "assigned", sales.userId)),
      update(sales2, q.id, body(v, "assigned", sales2.userId)),
    ]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
  });

  test("api5-bfla POST /api/app/inquiry-routes: nhân viên và nhân sự 403", async () => {
    const b = { service_slug: null, assignee_user_id: sales.userId, current_assignee_user_id: null };
    for (const s of [emp, hr]) assert.equal((await route(s, b)).status, 403);
  });

  test("api1-bola POST /api/app/inquiry-routes: không giao cho người công ty khác; quy tắc của mình không lộ sang công ty khác", async () => {
    const b = { service_slug: "bola", assignee_user_id: sales.userId, current_assignee_user_id: null };
    await code(await route(strangerSales, b), 422, "INVALID_REFERENCE");
    const r = await route(sales, b);
    assert.equal(r.status, 200);
    const { id } = (await r.json()) as { id: string };
    assert.ok((await listInquiryRoutes(db.app, companyId, MAX_PAGE)).items.some((x) => x.id === id));
  });

  test("api5-bfla POST /api/app/inquiry-routes/[id]/delete: nhân viên và nhân sự 403", async () => {
    for (const s of [emp, hr]) assert.equal((await unroute(s, randomUUID())).status, 403);
  });

  test("api1-bola POST /api/app/inquiry-routes/[id]/delete: công ty khác → 404, quy tắc còn nguyên", async () => {
    const r = await route(sales, {
      service_slug: "bola-xoa",
      assignee_user_id: sales.userId,
      current_assignee_user_id: null,
    });
    const { id } = (await r.json()) as { id: string };
    assert.equal((await unroute(strangerSales, id)).status, 404);
    assert.equal((await unroute(sales, id)).status, 200);
    assert.equal((await unroute(sales, id)).status, 404);
  });

  test("quy tắc: đổi người nhận có kiểm bản đang thấy; mã dịch vụ sai → 400; yêu cầu mới theo quy tắc", async () => {
    const set = (who: S, current: string | null, slug: string | null = "tu-van") =>
      route(sales, { service_slug: slug, assignee_user_id: who.userId, current_assignee_user_id: current });
    assert.equal((await set(sales, null)).status, 200);
    await code(await set(sales2, null), 409, "VERSION_CONFLICT");
    assert.equal((await set(sales2, sales.userId)).status, 200);
    assert.equal((await set(sales, null, "Có Dấu")).status, 400);
    const q = (await getInquiry(db.app, companyId, (await inquiry("tu-van")).id))!;
    assert.deepEqual([q.status, q.assignee_user_id], ["assigned", sales2.userId]);
  });

  test("không khớp quy tắc, hoặc quy tắc trỏ tới người mất quyền: yêu cầu chờ người nhận và mọi người có quyền được báo", async () => {
    const gone = await seedUser(companyId, { grants: [{ role: "sales", scopeType: "company" }] });
    assert.equal(
      (
        await route(sales, {
          service_slug: "nguoi-cu",
          assignee_user_id: gone.userId,
          current_assignee_user_id: null,
        })
      ).status,
      200,
    );
    await db.admin.query("UPDATE role_grant SET revoked_at = now() WHERE user_id = $1", [gone.userId]);
    assert.ok(!(await listInquiryHandlers(db.app, companyId)).some((h) => h.id === gone.userId));
    for (const service of ["nguoi-cu", undefined]) {
      const q = await inquiry(service);
      const row = (await getInquiry(db.app, companyId, q.id))!;
      assert.deepEqual([row.status, row.assignee_user_id], ["new", null]);
      const { rows } = await db.admin.query(
        "SELECT topic, payload FROM outbox_event WHERE payload->>'inquiryId' = $1",
        [q.id],
      );
      assert.deepEqual(rows, [{ topic: "inquiry.received", payload: { inquiryId: q.id, code: q.code } }]);
    }
  });

  test("api5-bfla POST /api/app/applications/[id]/status: nhân viên và kinh doanh 403", async () => {
    const a = await application();
    for (const s of [emp, sales]) assert.equal((await move(s, a.id, "new", "screening")).status, 403);
  });

  test("api1-bola POST /api/app/applications/[id]/status: nhân sự công ty khác → 404", async () => {
    const a = await application();
    assert.equal((await move(strangerHr, a.id, "new", "screening")).status, 404);
    assert.equal((await getApplication(db.app, companyId, a.id))!.status, "new");
  });

  test("hồ sơ: chuyển đúng luồng tới kết quả cuối; nhảy bước, trạng thái cũ, mở lại đều bị từ chối", async () => {
    const a = await application();
    const row = (await getApplication(db.app, companyId, a.id))!;
    assert.deepEqual([row.cover_letter, row.files.length, row.blocked], ["Thư ứng tuyển", 0, false]);
    await code(await move(hr, a.id, "new", "hired"), 409, "INVALID_STATE");
    assert.equal((await move(hr, a.id, "new", "screening")).status, 200);
    await code(await move(hr, a.id, "new", "rejected"), 409, "VERSION_CONFLICT");
    assert.equal((await move(hr, a.id, "screening", "interview")).status, 200);
    assert.equal((await move(hr, a.id, "interview", "rejected")).status, 200);
    assert.notEqual(
      (await getApplication(db.app, companyId, a.id))!.decided_at,
      null,
      "mốc chốt để tính hạn lưu",
    );
    await code(await move(hr, a.id, "rejected", "screening"), 409, "INVALID_STATE");
    assert.equal((await move(hr, a.id, "la", "screening")).status, 400);
    const list = await listApplicationRows(db.app, companyId, { status: "rejected" }, MAX_PAGE);
    assert.ok(list.items.some((x) => x.id === a.id));
  });

  test("hồ sơ bị hạn chế xử lý theo yêu cầu chủ thể: không chuyển trạng thái được", async () => {
    const a = await application();
    const actor = { userId: hr.userId, companyId };
    const r = await withTx((tx) =>
      createRequest(tx, actor, { subject_type: "job_application", subject_ref: a.code, kind: "restrict" }),
    );
    await withTx((tx) => completeRequest(tx, actor, r.id));
    assert.equal((await getApplication(db.app, companyId, a.id))!.blocked, true);
    await code(await move(hr, a.id, "new", "screening"), 409, "PROCESSING_RESTRICTED");
  });

  const withFile = async () => {
    const a = await application();
    const key = await getStorage().put(PDF);
    await withTx((tx) => registerSubjectFile(tx, companyId, "job_application", a.id, key));
    const f = (await getApplication(db.app, companyId, a.id))!.files[0]!;
    return { ...a, fileId: f.id, key };
  };

  test("api5-bfla GET /api/app/applications/[id]/files/[fileId]: nhân viên và kinh doanh 403", async () => {
    const a = await withFile();
    for (const s of [emp, sales]) assert.equal((await file(s, a.id, a.fileId)).status, 403);
  });

  test("api1-bola GET /api/app/applications/[id]/files/[fileId]: công ty khác, tệp của hồ sơ khác → 404", async () => {
    const a = await withFile();
    const b = await withFile();
    assert.equal((await file(strangerHr, a.id, a.fileId)).status, 404);
    assert.equal((await file(hr, a.id, b.fileId)).status, 404);
  });

  test("tải tệp hồ sơ: đúng nội dung, tải về với tên theo mã hồ sơ, không cache, ghi audit; mất tệp trong kho → 404", async () => {
    const a = await withFile();
    const r = await file(hr, a.id, a.fileId);
    assert.equal(r.status, 200);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), PDF);
    assert.equal(r.headers.get("content-type"), "application/pdf");
    assert.equal(r.headers.get("content-disposition"), `attachment; filename="${a.code}.pdf"`);
    assert.equal(r.headers.get("cache-control"), "private, no-store");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    const { rows } = await db.admin.query(
      "SELECT actor_user_id FROM audit_event WHERE action = 'application.file_download' AND object_id = $1",
      [a.id],
    );
    assert.deepEqual(rows, [{ actor_user_id: hr.userId }]);
    await getStorage().remove(a.key);
    assert.equal((await file(hr, a.id, a.fileId)).status, 404);
  });
});
