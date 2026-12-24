// Kỳ công qua HTTP (F-006, day-du-3) và QR chấm công + bằng chứng vị trí (R-002, day-du-6): quyền theo vai trò và công ty, luồng
// mở kỳ → giải trình → khoá → tải CSV, chống ghi đè, chống chèn công thức, sự kiện quét QR lấy giờ máy chủ.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { POST as postLocationProof } from "../../app/api/app/attendance/location-proof/route.ts";
import { POST as postAdvance } from "../../app/api/app/periods/[id]/advance/route.ts";
import { GET as getExceptions } from "../../app/api/app/periods/[id]/exceptions/route.ts";
import { POST as postExplain } from "../../app/api/app/periods/[id]/explain/route.ts";
import { GET as getExport } from "../../app/api/app/periods/[id]/export/route.ts";
import { POST as postLock } from "../../app/api/app/periods/[id]/lock/route.ts";
import { GET as getPeriods, POST as postPeriod } from "../../app/api/app/periods/route.ts";
import { policyAt, setLocationProof } from "../../lib/attendance/policy.ts";
import { issueQr } from "../../lib/attendance/qr.ts";
import { canShowQr, displayWorksites, issueWorksiteQr, qrScanUrl } from "../../lib/attendance/qr-display.ts";
import { postAdjustment } from "../../lib/attendance/request-routes.ts";
import { postEvent } from "../../lib/attendance/routes.ts";
import { loadActor } from "../../lib/authz/load.ts";
import type { Role, ScopeType } from "../../lib/authz/index.ts";
import { withTx } from "../../lib/db/index.ts";
import { AppError } from "../../lib/nen/app-error.ts";
import { addDays } from "../../lib/attendance/compute.ts";
import { localDate } from "../../lib/nen/time.ts";
import { postSync } from "../../lib/offline/sync-route.ts";
import { createBranch, createWorksite } from "../../lib/org/index.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { cookieFrom, loginThrough, req, seedCompany, seedUser, setTestEnv } from "../helpers/fixtures.ts";
import { confirmRequired } from "../helpers/period.ts";

setTestEnv();
process.env.QR_SIGNING_KEYS = "k1:old-key-0123456789abcdef0123456789abcdef";

type Handler = (r: Request) => Promise<Response>;
interface S {
  cookie: string;
  csrf: string;
  userId: string;
  employeeId: string;
}

describe("kỳ công, QR và bằng chứng vị trí qua HTTP", () => {
  let db: TestDb;
  let org: Awaited<ReturnType<typeof seedCompany>>;
  let hr: S, acc: S, accNoExport: S, emp: S, emp2: S, foreignHr: S;
  let worksiteId: string, otherBranchSite: string, otherBranch: string;

  async function user(companyId: string, grants: { role: Role; scopeType: ScopeType; scopeId?: string }[]) {
    const u = await seedUser(companyId, { grants });
    const r = await loginThrough(u.email);
    assert.equal(r.status, 200);
    return {
      cookie: cookieFrom(r),
      csrf: ((await r.json()) as { csrf_token: string }).csrf_token,
      userId: u.userId,
      employeeId: u.employeeId!,
    };
  }
  const send = (h: Handler, path: string, s: S, body: unknown = {}, key?: string) =>
    h(req("POST", `/api/app${path}`, { ...s, body, idempotencyKey: key }));
  const get = (h: Handler, path: string, s: S) => h(req("GET", `/api/app${path}`, { cookie: s.cookie }));
  const code = async (r: Response) => ((await r.json()) as { code: string }).code;

  async function openPeriod(codeText: string, start: string, end: string): Promise<string> {
    const r = await send(postPeriod, "/periods", hr, { code: codeText, start_date: start, end_date: end });
    assert.equal(r.status, 201);
    return ((await r.json()) as { id: string }).id;
  }
  async function toHrClosed(id: string) {
    for (const to of ["employee_review", "manager_confirmed", "hr_closed"]) {
      assert.equal((await send(postAdvance, `/periods/${id}/advance`, hr, step(to))).status, 200);
      if (to === "employee_review") await confirmRequired((await loadActor(db.app, hr.userId))!, id);
    }
  }
  /** Thân yêu cầu chuyển bước; mở đối chiếu kèm hạn là hôm nay. */
  const step = (to: string) =>
    to === "employee_review" ? { to, review_deadline: localDate(new Date()) } : { to };
  /** Một sự kiện đã lưu của nhân viên, chèn thẳng (giờ quá khứ). */
  async function event(employeeId: string, at: string, status: "accepted" | "needs_review" = "accepted") {
    const { rows } = await db.admin.query<{ id: string }>(
      `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, status, review_reason)
       VALUES ($1, $2, $3, 'x', 'in', $4, 'gps', $5, $6) RETURNING id`,
      [org.companyId, employeeId, randomUUID(), at, status, status === "accepted" ? null : "OFFLINE_TOO_OLD"],
    );
    return rows[0]!.id;
  }

  before(async () => {
    db = await freshDb();
    org = await seedCompany();
    const other = await seedCompany("Công ty khác");
    hr = await user(org.companyId, [{ role: "hr", scopeType: "company" }]);
    acc = await user(org.companyId, [
      { role: "accountant", scopeType: "company" },
      { role: "sensitive_exporter", scopeType: "company" },
    ]);
    accNoExport = await user(org.companyId, [{ role: "accountant", scopeType: "company" }]);
    emp = await user(org.companyId, [{ role: "employee", scopeType: "self" }]);
    emp2 = await user(org.companyId, [{ role: "employee", scopeType: "self" }]);
    foreignHr = await user(other.companyId, [{ role: "hr", scopeType: "company" }]);
    await withTx(async (tx) => {
      const sys = { userId: null };
      otherBranch = await createBranch(tx, sys, org.companyId, { code: "SG", name: "Sài Gòn" });
      worksiteId = await createWorksite(tx, sys, org.companyId, {
        code: "CT1",
        name: "Công trường 1",
        branchId: org.branchId,
      });
      otherBranchSite = await createWorksite(tx, sys, org.companyId, {
        code: "CT2",
        name: "Công trường 2",
        branchId: otherBranch,
      });
    });
    // Tên nhân viên mở đầu bằng "=": ô CSV phải bị vô hiệu công thức.
    await db.admin.query("UPDATE employee SET full_name = '=HYPERLINK(\"http://x\")' WHERE id = $1", [
      emp.employeeId,
    ]);
    const tpl = await db.admin.query<{ id: string }>(
      "INSERT INTO shift_template (company_id, code, name, start_time, end_time) VALUES ($1, 'HC', 'Hành chính', '08:00', '17:00') RETURNING id",
      [org.companyId],
    );
    await db.admin.query(
      "INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id) VALUES ($1, $2, '2026-03-02', $3)",
      [org.companyId, emp.employeeId, tpl.rows[0]!.id],
    );
    await event(emp.employeeId, "2026-03-02T01:00:00Z"); // vào 08:00, quên ra
    await event(emp2.employeeId, "2026-03-03T01:00:00Z", "needs_review");
  });
  after(async () => {
    await db.close();
  });

  test("S-AT-40: mở kỳ → ngoại lệ phân trang → giải trình (chống ghi đè) → khoá → tải CSV theo phiên bản", async () => {
    const id = await openPeriod("2026-03", "2026-03-01", "2026-03-31");
    const page = async (qs: string) =>
      (await (await get(getExceptions, `/periods/${id}/exceptions${qs}`, hr)).json()) as {
        items: {
          ref: string;
          kind: string;
          date: string;
          note: string | null;
          event: { reason: string } | null;
        }[];
        total: number;
        open: number;
        next_offset: number | null;
      };
    const p1 = await page("?limit=1");
    const p2 = await page("?limit=1&offset=1");
    assert.deepEqual([p1.total, p1.open, p1.next_offset, p2.next_offset], [2, 2, 1, null]);
    const all = [...p1.items, ...p2.items];
    assert.deepEqual(all.map((e) => [e.kind, e.date]).sort(), [
      ["MISSING_CHECKOUT", "2026-03-02"],
      ["NEEDS_REVIEW", "2026-03-03"],
    ]);
    assert.equal(all.find((e) => e.kind === "NEEDS_REVIEW")!.event!.reason, "OFFLINE_TOO_OLD");

    await toHrClosed(id);
    const blocked = await send(postLock, `/periods/${id}/lock`, hr);
    assert.equal(blocked.status, 409);
    assert.equal(await code(blocked), "PERIOD_HAS_EXCEPTIONS");

    const explain = (ref: string, note: string, previous_note: string | null) =>
      send(postExplain, `/periods/${id}/explain`, hr, { ref, note, previous_note });
    for (const e of all) assert.equal((await explain(e.ref, "Đã đối chiếu camera", null)).status, 200);
    const stale = await explain(all[0]!.ref, "Bản của người mở trang cũ", null);
    assert.equal(stale.status, 409);
    assert.equal(await code(stale), "VERSION_CONFLICT");
    assert.equal((await explain(all[0]!.ref, "Đã đối chiếu sổ trực", "Đã đối chiếu camera")).status, 200);
    assert.equal((await explain(`event:${randomUUID()}`, "x", null)).status, 404, "ngoại lệ không có");
    assert.equal((await explain(all[0]!.ref, "   ", null)).status, 400, "chỉ khoảng trắng");
    assert.equal((await page("")).open, 0);

    const lock = await send(postLock, `/periods/${id}/lock`, hr);
    assert.equal(lock.status, 200);
    const { version, checksum } = (await lock.json()) as { version: number; checksum: string };
    assert.equal(version, 1);
    assert.equal((await explain(all[0]!.ref, "sau khoá", null)).status, 409);
    assert.equal((await page("")).total, 0, "kỳ khoá không còn ngoại lệ sống");

    const res = await get(getExport, `/periods/${id}/export?version=1`, acc);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
    assert.match(res.headers.get("cache-control") ?? "", /no-store/);
    assert.match(res.headers.get("content-disposition") ?? "", /^attachment; .*bang-cong-2026-03-v1\.csv$/);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(createHash("sha256").update(bytes).digest("hex"), checksum);
    const text = bytes.toString("utf8");
    assert.ok(text.startsWith("\ufeffma_nv,ho_ten,ngay,"));
    assert.ok(text.includes(`"'=HYPERLINK(""http://x"")"`), "ô công thức có nháy đơn đứng trước");
    const audit = await db.admin.query(
      "SELECT actor_user_id, after FROM audit_event WHERE action = 'period.export' AND object_id = $1",
      [id],
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].actor_user_id, acc.userId);

    assert.equal((await get(getExport, `/periods/${id}/export`, acc)).status, 200, "mặc định bản mới nhất");
    assert.equal((await get(getExport, `/periods/${id}/export?version=2`, acc)).status, 404);
    for (const bad of ["0", "-1", "1.5", "abc", ""])
      assert.equal((await get(getExport, `/periods/${id}/export?version=${bad}`, acc)).status, 400, bad);
  });

  test("mở kỳ: chồng ngày → 409; ngày sai, ngược, quá dài, thiếu mã → 400 có lỗi tiếng Việt đúng ô; đúng 62 ngày thì được", async () => {
    await openPeriod("2025-01", "2025-01-01", "2025-01-31");
    const body = (code: unknown, start_date: unknown, end_date: unknown) => ({ code, start_date, end_date });
    const dup = await send(postPeriod, "/periods", hr, body("khac", "2025-01-31", "2025-02-20"));
    assert.equal(dup.status, 409);
    const bad: [unknown, string][] = [
      [body("", "2025-04-01", "2025-04-30"), "code"],
      [body(null, "2025-04-01", "2025-04-30"), "code"],
      [body("a", "2025-04-31", "2025-05-30"), "start_date"],
      [body("a", "2025-04-02", "2025-04-01"), "end_date"],
      [body("a", "2025-05-01", "2025-07-02"), "end_date"], // 63 ngày
    ];
    for (const [b, field] of bad) {
      const r = await send(postPeriod, "/periods", hr, b);
      assert.equal(r.status, 400, JSON.stringify(b));
      const { fields } = (await r.json()) as { fields: { path: string; message: string }[] };
      assert.deepEqual(
        fields.map((f) => f.path),
        [field],
      );
      assert.match(fields[0]!.message, /[ăâđêôơưàáảãạấầậắặếềệịọốộớợúụứựýỳ]/i);
    }
    await openPeriod("hai-thang", "2025-05-01", "2025-07-01");
    await openPeriod("mot-ngay", "2025-08-01", "2025-08-01");
  });

  test("hai người cùng chuyển bước: người sau nhận 409; nhảy bước hay khoá sớm cũng 409", async () => {
    const id = await openPeriod("2025-09", "2025-09-01", "2025-09-30");
    const adv = (to: string) => send(postAdvance, `/periods/${id}/advance`, hr, step(to));
    const both = await Promise.all([adv("employee_review"), adv("employee_review")]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    assert.equal((await adv("hr_closed")).status, 409);
    assert.equal((await adv("locked")).status, 400);
    assert.equal((await send(postLock, `/periods/${id}/lock`, hr)).status, 409);
  });

  test("api5-bfla GET /api/app/periods, POST /api/app/periods, POST /api/app/attendance/location-proof — nhân viên 403; kế toán chỉ thấy kỳ đã khoá và không mở được kỳ", async () => {
    await openPeriod("2025-11", "2025-11-01", "2025-11-30");
    const create = { code: "2025-12", start_date: "2025-12-01", end_date: "2025-12-31" };
    assert.equal((await get(getPeriods, "/periods", emp)).status, 403);
    for (const s of [emp, acc]) assert.equal((await send(postPeriod, "/periods", s, create)).status, 403);
    const list = async (s: S) => {
      const r = await get(getPeriods, "/periods?limit=200", s);
      assert.equal(r.status, 200);
      return ((await r.json()) as { items: { code: string; status: string }[] }).items;
    };
    const seen = await list(acc);
    assert.deepEqual(
      seen.map((p) => [p.code, p.status]),
      [["2026-03", "locked"]],
    );
    assert.ok((await list(hr)).some((p) => p.code === "2025-11" && p.status === "open"));
    const proof = { require: true, effective_on: addDays(localDate(new Date()), 30) };
    for (const s of [emp, acc])
      assert.equal((await send(postLocationProof, "/attendance/location-proof", s, proof)).status, 403);
  });

  test("api5-bfla GET /api/app/periods/[id]/exceptions, GET /api/app/periods/[id]/export, POST /api/app/periods/[id]/advance, POST /api/app/periods/[id]/explain, POST /api/app/periods/[id]/lock — vai không đủ quyền → 403, không đổi gì", async () => {
    const id = await openPeriod("2025-10", "2025-10-01", "2025-10-31");
    const explain = { ref: "line:x", note: "y", previous_note: null };
    for (const s of [emp, acc]) {
      assert.equal((await get(getExceptions, `/periods/${id}/exceptions`, s)).status, 403);
      assert.equal(
        (await send(postAdvance, `/periods/${id}/advance`, s, step("employee_review"))).status,
        403,
      );
      assert.equal((await send(postExplain, `/periods/${id}/explain`, s, explain)).status, 403);
      assert.equal((await send(postLock, `/periods/${id}/lock`, s)).status, 403);
    }
    assert.equal((await get(getExport, `/periods/${id}/export`, emp)).status, 403);
    assert.equal((await get(getExport, `/periods/${id}/export`, acc)).status, 404, "kỳ chưa khoá: không lộ");
    const st = await db.admin.query("SELECT status FROM attendance_period WHERE id = $1", [id]);
    assert.equal(st.rows[0].status, "open");
    // R6: đọc được bảng đã khoá nhưng chưa được cấp quyền xuất dữ liệu nhạy cảm (kể cả HR) → 403 kèm audit denied.
    const locked = await db.admin.query<{ id: string }>(
      "SELECT id FROM attendance_period WHERE code = '2026-03'",
    );
    for (const s of [accNoExport, hr])
      assert.equal((await get(getExport, `/periods/${locked.rows[0]!.id}/export`, s)).status, 403);
    const denied = await db.admin.query(
      "SELECT count(*)::int AS n FROM audit_event WHERE action = 'export.sensitive' AND result = 'denied'",
    );
    assert.equal(denied.rows[0].n, 2);
  });

  test("api1-bola GET /api/app/periods, GET /api/app/periods/[id]/exceptions, GET /api/app/periods/[id]/export, POST /api/app/periods/[id]/advance, POST /api/app/periods/[id]/explain, POST /api/app/periods/[id]/lock — HR công ty khác không thấy, không đụng được kỳ → 404", async () => {
    const locked = await db.admin.query<{ id: string }>(
      "SELECT id FROM attendance_period WHERE code = '2026-03'",
    );
    const id = locked.rows[0]!.id;
    const mine = (await (await get(getPeriods, "/periods", foreignHr)).json()) as { items: unknown[] };
    assert.deepEqual(mine.items, []);
    assert.equal((await get(getExceptions, `/periods/${id}/exceptions`, foreignHr)).status, 404);
    assert.equal((await get(getExport, `/periods/${id}/export`, foreignHr)).status, 404);
    const to = step("employee_review");
    assert.equal((await send(postAdvance, `/periods/${id}/advance`, foreignHr, to)).status, 404);
    const explain = { ref: "line:x", note: "y", previous_note: null };
    assert.equal((await send(postExplain, `/periods/${id}/explain`, foreignHr, explain)).status, 404);
    assert.equal((await send(postLock, `/periods/${id}/lock`, foreignHr)).status, 404);
    assert.equal((await send(postLock, "/periods/khong-phai-uuid/lock", hr)).status, 404);
  });

  test("S-AT-41: đề nghị huỷ hiệu lực: gửi đồng thời chỉ một đơn chờ; sự kiện của người khác → 404", async () => {
    const target = await event(emp.employeeId, "2026-06-01T01:00:00Z", "needs_review");
    const body = { action: "void_event", target_event_id: target, reason: "Bấm nhầm" };
    const both = await Promise.all([
      send(postAdjustment, "/adjustments", emp, body),
      send(postAdjustment, "/adjustments", emp, body),
    ]);
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
    assert.equal((await send(postAdjustment, "/adjustments", emp2, body)).status, 404);
  });

  test("S-AT-43: quét QR không gửi giờ → lấy giờ máy chủ; gửi lại cùng khoá là một; hàng chờ thiếu giờ → 400", async () => {
    const qr = issueQr(org.companyId, worksiteId, 60);
    const body = { kind: "in", source: "qr", qr };
    const key = randomUUID();
    const first = await send(postEvent, "/attendance/events", emp, body, key);
    assert.equal(first.status, 201);
    const a = (await first.json()) as { event_id: string; status: string };
    assert.equal(a.status, "accepted");
    await new Promise((ok) => setTimeout(ok, 5)); // giờ máy chủ đã khác lần đầu
    const again = await send(postEvent, "/attendance/events", emp, body, key);
    assert.equal(again.status, 200);
    assert.equal(((await again.json()) as { event_id: string }).event_id, a.event_id);
    const row = await db.admin.query(
      "SELECT worksite_id, source, device_time = server_received_at AS same FROM attendance_event WHERE id = $1",
      [a.event_id],
    );
    assert.equal(row.rows[0].worksite_id, worksiteId);
    assert.equal(row.rows[0].source, "qr");

    const old = issueQr(org.companyId, worksiteId, 60, new Date(Date.now() - 75_000));
    const expired = await send(postEvent, "/attendance/events", emp, { ...body, qr: old });
    assert.equal(expired.status, 422);
    assert.equal(await code(expired), "QR_EXPIRED");
    const none = await send(postEvent, "/attendance/events", emp, { ...body, qr: null });
    assert.equal(await code(none), "QR_REQUIRED");
    assert.equal((await send(postEvent, "/attendance/events", emp, { ...body, queued: true })).status, 400);
    const sync = await send(postSync, "/sync", emp, {
      items: [{ id: randomUUID(), kind: "attendance", payload: body, created_at: new Date().toISOString() }],
    });
    const { results } = (await sync.json()) as { results: { ok: boolean; code: string }[] };
    assert.deepEqual([results[0]!.ok, results[0]!.code], [false, "VALIDATION"]);
  });

  test("màn hình QR: chỉ địa điểm đang dùng trong phạm vi; URL để token ở fragment; ngoài phạm vi 403, đã ngừng 404", async () => {
    const lead = await user(org.companyId, [
      { role: "team_lead", scopeType: "branch", scopeId: org.branchId },
    ]);
    const deptLead = await user(org.companyId, [
      { role: "team_lead", scopeType: "department", scopeId: org.deptId },
    ]);
    const actorOf = async (s: S) => (await loadActor(db.app, s.userId))!;
    const a = await actorOf(lead);
    const sites = async (x: S, limit = 50) =>
      displayWorksites(db.app, await actorOf(x), { limit, offset: 0 });
    assert.deepEqual(
      (await sites(lead)).items.map((w) => w.name),
      ["Công trường 1"],
    );
    assert.equal((await sites(hr)).items.length, 2);
    assert.equal((await sites(hr, 1)).next_offset, 1);
    assert.deepEqual((await sites(deptLead)).items, []);
    assert.deepEqual(
      [canShowQr(a), canShowQr(await actorOf(deptLead)), canShowQr(await actorOf(emp))],
      [true, false, false],
    );
    const qr = await issueWorksiteQr(db.app, a, worksiteId);
    const u = new URL(qrScanUrl(qr.token));
    assert.equal(u.pathname + u.search, "/app/cham-qr");
    assert.equal(u.hash, `#qr=${qr.token}`);
    const is = (status: number) => (e: unknown) => e instanceof AppError && e.status === status;
    await assert.rejects(issueWorksiteQr(db.app, a, otherBranchSite), is(403));
    await assert.rejects(issueWorksiteQr(db.app, await actorOf(foreignHr), worksiteId), is(404));
    await db.admin.query("UPDATE worksite SET active = false WHERE id = $1", [otherBranchSite]);
    await assert.rejects(issueWorksiteQr(db.app, await actorOf(hr), otherBranchSite), is(404));
    assert.equal((await sites(hr)).items.length, 1);
  });

  test("S-AT-44: cờ bằng chứng vị trí mặc định tắt; bật từ ngày hiệu lực thì chỉ QR hợp lệ được nhận ngay, nguồn tự khai không tính", async () => {
    const ev = async (body: object) => {
      const r = await send(postEvent, "/attendance/events", emp2, {
        kind: "out",
        device_time: new Date().toISOString(),
        ...body,
      });
      assert.equal(r.status, 201);
      const j = (await r.json()) as { status: string; review_reason: string | null };
      return [j.status, j.review_reason];
    };
    const geo = { lat: 21, lng: 105, accuracy_m: 5, captured_at: new Date().toISOString() };
    assert.deepEqual(await ev({ source: "gps" }), ["accepted", null]);

    const today = localDate(new Date());
    const set = (require: boolean, effective_on: string) =>
      send(postLocationProof, "/attendance/location-proof", hr, { require, effective_on });
    assert.equal((await set(true, addDays(today, -1))).status, 422, "không đặt lùi ngày");
    assert.equal((await set(true, addDays(today, 1))).status, 200);
    assert.deepEqual(await ev({ source: "gps" }), ["accepted", null], "chưa tới ngày hiệu lực");
    const tomorrow = new Date(`${addDays(today, 1)}T00:00:00+07:00`);
    const at = async (ms: number) =>
      (await policyAt(db.app, org.companyId, new Date(tomorrow.getTime() + ms))).requireLocationProof;
    assert.deepEqual([await at(-1), await at(0)], [false, true], "đúng 00:00 giờ Việt Nam");
    assert.equal(
      (await set(false, addDays(today, 1))).status,
      200,
      "huỷ lịch bằng cách đặt lại đúng ngày đó",
    );
    assert.equal(await at(0), false);

    assert.equal((await set(true, today)).status, 200);
    assert.deepEqual(await ev({ source: "gps" }), ["needs_review", "NO_LOCATION_PROOF"]);
    assert.deepEqual(await ev({ source: "kiosk" }), ["needs_review", "NO_LOCATION_PROOF"]);
    assert.deepEqual(
      await ev({ source: "gps", geo }),
      ["needs_review", "NO_LOCATION_PROOF"],
      "thu GPS đang tắt (D-032): toạ độ bị bỏ nên không phải bằng chứng",
    );
    assert.deepEqual(await ev({ source: "qr", qr: issueQr(org.companyId, worksiteId, 60) }), [
      "accepted",
      null,
    ]);
    assert.equal((await set(false, today)).status, 200);
    assert.deepEqual(await ev({ source: "gps" }), ["accepted", null]);
  });

  test("bật cờ chép nguyên các ngưỡng đang áp dụng và không sửa phiên bản đã có hiệu lực", async () => {
    const other = await seedCompany("Công ty chính sách");
    const u = await seedUser(other.companyId, { grants: [{ role: "hr", scopeType: "company" }] });
    const actor = (await loadActor(db.app, u.userId))!;
    const from = new Date("2026-01-01T00:00:00Z");
    await db.admin.query(
      "INSERT INTO attendance_policy (company_id, valid_from, qr_ttl_sec, clock_skew_max_sec, qr_offline_review_sec) VALUES ($1, $2, 45, 77, 99)",
      [other.companyId, from],
    );
    const now = new Date("2026-06-01T03:00:00Z");
    await withTx((tx) => setLocationProof(tx, actor, true, "2026-06-01", now));
    const p = await policyAt(db.app, other.companyId, now);
    assert.deepEqual(
      [p.requireLocationProof, p.qrTtlSec, p.clockSkewMaxSec, p.qrOfflineReviewSec],
      [true, 45, 77, 99],
    );
    const old = await policyAt(db.app, other.companyId, new Date(now.getTime() - 1));
    assert.equal(old.requireLocationProof, false);
  });
});
