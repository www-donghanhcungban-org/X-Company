// HTTP quản trị CMS (day-du-7): 401/403 (BFLA), BOLA giữa công ty, luồng soạn → duyệt → xuất bản → gỡ → khôi phục, chống ghi đè
// bằng `tag`, và trạng thái trang tính từ publish_at so với archived_at (mốc gỡ, không phải cờ ẩn).
// Tên test TĨNH, có tag api1-bola/api5-bfla và "METHOD /api/app/<mẫu>" để `npm run check:authz` đối chiếu.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import {
  getAdminPage,
  getAdminRevision,
  lastReturnReason,
  listAdminPages,
  listAdminRevisions,
  revisionState,
} from "../../lib/cms/admin.ts";
import { getPublished } from "../../lib/cms/index.ts";
import { getCmsPages, postCmsPage, postCmsPageAction, postCmsRevisionAction } from "../../lib/cms/routes.ts";
import { MAX_PAGE } from "../../lib/nen/pagination.ts";
import { SLUG_MAX } from "../../lib/nen/text.ts";
import { InquiryRouteBody } from "../../lib/inquiry/routes.ts";
import { ApplicationInput, InquiryInput } from "../../lib/inquiry/schema.pure.ts";
import { resolvePublicPath } from "../../lib/site/index.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { cookieFrom, loginThrough, req, seedCompany, seedUser, setTestEnv } from "../helpers/fixtures.ts";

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
const PAGES = "/api/app/cms/pages";
const REVS = "/api/app/cms/revisions";

describe("API quản trị CMS", () => {
  let db: TestDb;
  let companyId: string;
  let author: S, reviewer: S, exec: S, stranger: S, emp: S;

  before(async () => {
    db = await freshDb();
    const org = await seedCompany();
    companyId = org.companyId;
    process.env.SITE_COMPANY_ID = companyId;
    const org2 = await seedCompany("Công ty Hai");
    const who = async (company: string, role: "editor" | "executive" | "employee") =>
      login(
        (
          await seedUser(company, {
            grants: [{ role, scopeType: role === "employee" ? "self" : "company" }],
          })
        ).email,
      );
    author = await who(companyId, "editor");
    reviewer = await who(companyId, "editor");
    exec = await who(companyId, "executive");
    emp = await who(companyId, "employee");
    stranger = await who(org2.companyId, "editor");
  });
  after(async () => {
    await db.close();
  });

  const create = (s: S, body: unknown) => postCmsPage(req("POST", PAGES, { ...s, body }));
  const onPage = (s: S, id: string, action: string, body: unknown) =>
    postCmsPageAction(req("POST", `${PAGES}/${id}/${action}`, { ...s, body }));
  const onRev = (s: S, id: string, action: string, body: unknown) =>
    postCmsRevisionAction(req("POST", `${REVS}/${id}/${action}`, { ...s, body }));
  const pageOf = async (id: string) => (await getAdminPage(db.app, companyId, id))!;
  const revOf = async (id: string) => (await getAdminRevision(db.app, companyId, id))!;
  const draft = async (slug: string, title = `Trang ${slug}`) => {
    const r = await create(author, { type: "page", slug, title, body_markdown: "Nội dung **đầu**" });
    assert.equal(r.status, 201);
    return (await r.json()) as { id: string; revision_id: string };
  };
  const ok = async (r: Response) => assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
  const code = async (r: Response, status: number, want: string) => {
    const b = (await r.json()) as { code: string };
    assert.deepEqual([r.status, b.code], [status, want]);
  };
  const step = async (s: S, rev: string, action: string, extra: object = {}) =>
    ok(await onRev(s, rev, action, { tag: (await revOf(rev)).tag, ...extra }));
  const live = async (slug: string) => {
    const p = await draft(slug);
    await step(author, p.revision_id, "submit");
    await step(reviewer, p.revision_id, "approve");
    await step(reviewer, p.revision_id, "publish");
    return p;
  };

  test("401 khi không có phiên ở cả bốn route", async () => {
    const id = randomUUID();
    assert.equal((await getCmsPages(req("GET", PAGES))).status, 401);
    assert.equal((await postCmsPage(req("POST", PAGES, { body: {} }))).status, 401);
    assert.equal((await postCmsPageAction(req("POST", `${PAGES}/${id}/draft`, { body: {} }))).status, 401);
    assert.equal((await postCmsRevisionAction(req("POST", `${REVS}/${id}/save`, { body: {} }))).status, 401);
  });

  test("api5-bfla GET /api/app/cms/pages: nhân viên thường 403, biên tập và giám đốc 200", async () => {
    assert.equal((await getCmsPages(req("GET", PAGES, emp))).status, 403);
    assert.equal((await getCmsPages(req("GET", PAGES, author))).status, 200);
    assert.equal((await getCmsPages(req("GET", PAGES, exec))).status, 200);
  });

  test("api5-bfla POST /api/app/cms/pages: nhân viên và giám đốc (chỉ duyệt) không tạo được", async () => {
    const body = { type: "page", slug: "cam", title: "Cấm" };
    assert.equal((await create(emp, body)).status, 403);
    assert.equal((await create(exec, body)).status, 403);
  });

  test("api5-bfla POST /api/app/cms/pages/[id]/[action]: nhân viên 403 ở mọi hành động", async () => {
    const p = await draft("bfla-trang");
    const { tag } = await pageOf(p.id);
    for (const [action, extra] of [
      ["draft", { version: 1 }],
      ["slug", { slug: "khac" }],
      ["archive", { reason: "x" }],
      ["restore", { version: 1 }],
    ] as const)
      assert.equal((await onPage(emp, p.id, action, { tag, ...extra })).status, 403, action);
    assert.equal((await onPage(exec, p.id, "draft", { tag, version: 1 })).status, 403, "duyệt ≠ soạn");
  });

  test("api5-bfla POST /api/app/cms/revisions/[id]/[action]: nhân viên 403 ở mọi hành động", async () => {
    const p = await draft("bfla-ban");
    const { tag } = await revOf(p.revision_id);
    for (const action of ["save", "submit", "approve", "return", "publish", "unschedule"])
      assert.equal((await onRev(emp, p.revision_id, action, { tag })).status, 403, action);
  });

  test("api1-bola GET /api/app/cms/pages: công ty khác không thấy trang của công ty này", async () => {
    await draft("bola-danh-sach");
    const mine = (await (await getCmsPages(req("GET", PAGES, author))).json()) as {
      items: { slug: string }[];
    };
    assert.ok(mine.items.some((p: { slug: string }) => p.slug === "bola-danh-sach"));
    const theirs = await (await getCmsPages(req("GET", PAGES, stranger))).json();
    assert.deepEqual(theirs.items, []);
  });

  test("api1-bola POST /api/app/cms/pages/[id]/[action]: biên tập viên công ty khác → 404", async () => {
    const p = await live("bola-trang");
    const { tag } = await pageOf(p.id);
    assert.equal((await onPage(stranger, p.id, "archive", { tag, reason: "phá" })).status, 404);
    assert.equal((await onPage(stranger, p.id, "draft", { tag, version: 1 })).status, 404);
    assert.equal((await pageOf(p.id)).state, "live");
  });

  test("api1-bola POST /api/app/cms/revisions/[id]/[action]: biên tập viên công ty khác → 404", async () => {
    const p = await draft("bola-ban");
    const { tag } = await revOf(p.revision_id);
    assert.equal((await onRev(stranger, p.revision_id, "save", { tag, title: "Chiếm" })).status, 404);
    assert.equal((await onRev(stranger, p.revision_id, "approve", { tag })).status, 404);
    assert.equal((await revOf(p.revision_id)).title, "Trang bola-ban");
  });

  test("tạo trang: thiếu tiêu đề, loại lạ, slug trùng, slug với trang cố định, thiếu slug đều bị từ chối bằng tiếng Việt", async () => {
    const bad = await create(author, { type: "page", slug: "thieu", title: " " });
    assert.equal(bad.status, 400);
    const text = JSON.stringify(await bad.json());
    assert.doesNotMatch(text, /Invalid|expected|Too small/, text);
    assert.equal((await create(author, { type: "blog", slug: "x", title: "x" })).status, 400);
    await draft("trung");
    assert.equal((await create(author, { type: "page", slug: "trung", title: "Trùng" })).status, 409);
    assert.equal((await create(author, { type: "home", slug: "trang-chu", title: "Trang chủ" })).status, 422);
    assert.equal((await create(author, { type: "page", slug: null, title: "Không slug" })).status, 422);
    assert.equal((await create(author, { type: "home", slug: null, title: "Trang chủ" })).status, 201);
  });

  test("luồng đầy đủ: sửa nháp → gửi duyệt → trả lại → sửa → duyệt bởi người khác → xuất bản → gỡ → khôi phục", async () => {
    const p = await draft("luong");
    const rev = p.revision_id;
    await step(author, rev, "save", { title: "Bản sửa", body_markdown: "Mới" });
    await code(await onRev(reviewer, rev, "submit", { tag: (await revOf(rev)).tag }), 403, "NOT_AUTHOR");
    await step(author, rev, "submit");
    await code(await onRev(author, rev, "approve", { tag: (await revOf(rev)).tag }), 409, "SELF_APPROVAL");
    assert.equal((await onRev(reviewer, rev, "return", { tag: (await revOf(rev)).tag })).status, 400);
    assert.equal(await lastReturnReason(db.app, companyId, rev), null);
    await step(reviewer, rev, "return", { reason: "Thiếu số liệu" });
    assert.equal(await lastReturnReason(db.app, companyId, rev), "Thiếu số liệu");
    await step(author, rev, "submit");
    await step(exec, rev, "approve");
    assert.equal(await getPublished(db.app, companyId, "page", "luong"), null);
    await step(exec, rev, "publish");
    assert.equal((await getPublished(db.app, companyId, "page", "luong"))?.title, "Bản sửa");
    assert.equal((await pageOf(p.id)).state, "live");

    assert.equal((await onPage(reviewer, p.id, "archive", { tag: (await pageOf(p.id)).tag })).status, 400);
    await ok(
      await onPage(reviewer, p.id, "archive", { tag: (await pageOf(p.id)).tag, reason: "Hết hiệu lực" }),
    );
    assert.equal((await pageOf(p.id)).state, "archived");
    assert.equal(await getPublished(db.app, companyId, "page", "luong"), null);

    // Khôi phục sau khi gỡ: trang lại hiện dù archived_at vẫn còn (mốc gỡ, không phải cờ ẩn).
    await ok(await onPage(reviewer, p.id, "restore", { tag: (await pageOf(p.id)).tag, version: 1 }));
    const back = await pageOf(p.id);
    assert.equal(back.state, "live");
    assert.notEqual(back.archived_at, null);
    assert.equal(back.live_version, 2);
    const history = await listAdminRevisions(db.app, companyId, p.id, MAX_PAGE);
    assert.deepEqual(
      history.items.map((r) => [r.version, r.restoredFrom]),
      [
        [2, 1],
        [1, null],
      ],
    );
    const { rows } = await db.admin.query(
      "SELECT action FROM audit_event WHERE company_id = $1 AND object_id IN ($2, $3) ORDER BY seq",
      [companyId, p.id, rev],
    );
    const actions = rows.map((r: { action: string }) => r.action);
    for (const a of [
      "cms.create",
      "cms.update_draft",
      "cms.submit",
      "cms.return",
      "cms.approve",
      "cms.publish",
    ])
      assert.ok(actions.includes(a), `thiếu audit ${a}`);
  });

  test("chống ghi đè: tag cũ → 409 VERSION_CONFLICT, nội dung không đổi; người duyệt chỉ duyệt đúng bản đã đọc", async () => {
    const p = await draft("ghi-de");
    const old = (await revOf(p.revision_id)).tag;
    await step(author, p.revision_id, "save", { title: "Thẻ một" });
    await code(
      await onRev(author, p.revision_id, "save", { tag: old, title: "Thẻ hai" }),
      409,
      "VERSION_CONFLICT",
    );
    assert.equal((await revOf(p.revision_id)).title, "Thẻ một");
    await step(author, p.revision_id, "submit");
    await code(await onRev(reviewer, p.revision_id, "approve", { tag: old }), 409, "VERSION_CONFLICT");
    const pageTag = (await pageOf(p.id)).tag;
    await ok(await onPage(author, p.id, "draft", { tag: pageTag, version: 1 }));
    await code(await onPage(author, p.id, "draft", { tag: pageTag, version: 1 }), 409, "VERSION_CONFLICT");
  });

  test("chỉ tác giả sửa nháp; hành động lạ, id sai dạng, phiên bản không có → 404", async () => {
    const p = await draft("ca-bien");
    const { tag } = await revOf(p.revision_id);
    await code(await onRev(reviewer, p.revision_id, "save", { tag, title: "Hộ" }), 403, "NOT_AUTHOR");
    assert.equal((await onRev(author, p.revision_id, "xoa", { tag })).status, 404);
    assert.equal((await onRev(author, "khong-phai-uuid", "save", { tag })).status, 404);
    assert.equal(
      (await onPage(author, p.id, "draft", { tag: (await pageOf(p.id)).tag, version: 99 })).status,
      404,
    );
    assert.equal((await onRev(author, p.revision_id, "save", { tag: "x", title: "y" })).status, 400);
  });

  test("hẹn giờ: quá khứ → 422; tương lai → scheduled, chưa hiện; huỷ lịch rồi xuất bản ngay được", async () => {
    const p = await draft("hen-gio");
    const rev = p.revision_id;
    await step(author, rev, "submit");
    await step(reviewer, rev, "approve");
    const tag = (await revOf(rev)).tag;
    assert.equal(
      (await onRev(reviewer, rev, "publish", { tag, publish_at: "2020-01-01T00:00:00Z" })).status,
      422,
    );
    assert.equal((await onRev(reviewer, rev, "publish", { tag, publish_at: "mai" })).status, 400);
    const at = new Date(Date.now() + 3_600_000);
    await step(reviewer, rev, "publish", { publish_at: at.toISOString() });
    const s = await pageOf(p.id);
    assert.deepEqual([s.state, s.next_publish_at?.getTime()], ["scheduled", at.getTime()]);
    assert.equal(await getPublished(db.app, companyId, "page", "hen-gio"), null);
    // Tới giờ thì hiện mà không cần thao tác nào: trạng thái tính theo thời điểm xét.
    assert.equal((await getAdminPage(db.app, companyId, p.id, new Date(at.getTime() + 1)))!.state, "live");
    await step(reviewer, rev, "unschedule");
    assert.equal((await revOf(rev)).status, "approved");
    await step(reviewer, rev, "publish");
    assert.equal((await pageOf(p.id)).state, "live");
    await code(
      await onRev(reviewer, rev, "unschedule", { tag: (await revOf(rev)).tag }),
      409,
      "INVALID_STATE",
    );
  });

  test("gỡ rồi hẹn giờ bản mới: trạng thái scheduled (chưa hiện), tới giờ thì live", async () => {
    const p = await live("go-roi-hen");
    await ok(await onPage(reviewer, p.id, "archive", { tag: (await pageOf(p.id)).tag, reason: "Cũ" }));
    await ok(await onPage(author, p.id, "draft", { tag: (await pageOf(p.id)).tag, version: 1 }));
    const v2 = (await listAdminRevisions(db.app, companyId, p.id, MAX_PAGE)).items[0]!;
    assert.equal(v2.bodyMarkdown, "Nội dung **đầu**", "bản nháp mới sao nội dung của phiên bản chọn");
    await step(author, v2.id, "submit");
    await step(reviewer, v2.id, "approve");
    const at = new Date(Date.now() + 3_600_000);
    await step(reviewer, v2.id, "publish", { publish_at: at.toISOString() });
    assert.equal((await pageOf(p.id)).state, "scheduled");
    assert.equal((await getAdminPage(db.app, companyId, p.id, new Date(at.getTime() + 1)))!.state, "live");
  });

  test("đổi đường dẫn: địa chỉ mới có hiệu lực, slug rỗng hoặc trùng bị từ chối", async () => {
    const p = await live("duong-cu");
    await live("duong-co-nguoi");
    const tag = (await pageOf(p.id)).tag;
    assert.equal((await onPage(reviewer, p.id, "slug", { tag, slug: "" })).status, 422);
    assert.equal((await onPage(reviewer, p.id, "slug", { tag, slug: "duong-co-nguoi" })).status, 409);
    await ok(await onPage(reviewer, p.id, "slug", { tag, slug: "duong-moi" }));
    assert.equal((await getPublished(db.app, companyId, "page", "duong-moi"))?.title, "Trang duong-cu");
    assert.equal(await getPublished(db.app, companyId, "page", "duong-cu"), null);
  });

  test("đổi đường dẫn trang chính sách: còn nháp, hẹn giờ hoặc gỡ sau khi đổi thì không chuyển hướng tới 404", async () => {
    const from = ["chinh-sach-du-lieu"];
    const to = ["chinh-sach-bao-mat"];
    const p = await draft(from[0]!);
    await ok(await onPage(reviewer, p.id, "slug", { tag: (await pageOf(p.id)).tag, slug: to[0] }));
    assert.deepEqual(await resolvePublicPath(db.app, from), { kind: "not_found" }, "nháp");

    await step(author, p.revision_id, "submit");
    await step(reviewer, p.revision_id, "approve");
    const at = new Date(Date.now() + 3_600_000);
    await step(reviewer, p.revision_id, "publish", { publish_at: at.toISOString() });
    assert.deepEqual(await resolvePublicPath(db.app, from), { kind: "not_found" }, "hẹn giờ");
    const redirect = { kind: "redirect", to: `/${to[0]}` };
    assert.deepEqual(await resolvePublicPath(db.app, from, new Date(at.getTime() + 1)), redirect, "tới giờ");

    await step(reviewer, p.revision_id, "unschedule");
    await step(reviewer, p.revision_id, "publish");
    assert.deepEqual(await resolvePublicPath(db.app, from), redirect, "đang hiện");
    await ok(await onPage(reviewer, p.id, "archive", { tag: (await pageOf(p.id)).tag, reason: "Gỡ" }));
    assert.deepEqual(await resolvePublicPath(db.app, from), { kind: "not_found" }, "đã gỡ");
  });

  test("slug dài nhất CMS nhận thì biểu mẫu ứng tuyển, liên hệ và quy tắc phân công cũng nhận; dài hơn thì đều từ chối", async () => {
    const slug = "a".repeat(SLUG_MAX);
    const page = { type: "job", title: "Tin dài" };
    assert.equal((await create(author, { ...page, slug })).status, 201);
    assert.equal((await create(author, { ...page, slug: `${slug}a` })).status, 400);
    for (const [s, valid] of [
      [slug, true],
      [`${slug}a`, false],
      ["", false],
    ] as const) {
      const results = [
        ApplicationInput.shape.job_slug.safeParse(s),
        InquiryInput.shape.service.safeParse(s),
        InquiryRouteBody.shape.service_slug.safeParse(s),
      ];
      assert.deepEqual(
        results.map((r) => r.success),
        [valid, valid, valid],
        `dài ${s.length}`,
      );
    }
  });

  test("trạng thái phiên bản: bản cũ đã được thay, gỡ thì mọi bản đã gỡ, khôi phục thì chỉ bản mới đang hiện", async () => {
    const p = await live("trang-thai-ban");
    const states = async () => {
      const now = new Date();
      const row = (await getAdminPage(db.app, companyId, p.id, now))!;
      const { items } = await listAdminRevisions(db.app, companyId, p.id, MAX_PAGE);
      return items.map((r) => revisionState(r, row, now));
    };
    assert.deepEqual(await states(), ["live"]);
    await ok(await onPage(author, p.id, "draft", { tag: (await pageOf(p.id)).tag, version: 1 }));
    assert.deepEqual(await states(), ["draft", "live"]);
    const v2 = (await listAdminRevisions(db.app, companyId, p.id, MAX_PAGE)).items[0]!.id;
    await step(author, v2, "submit");
    await step(reviewer, v2, "approve");
    await step(reviewer, v2, "publish", { publish_at: new Date(Date.now() + 3_600_000).toISOString() });
    assert.deepEqual(await states(), ["scheduled", "live"]);
    await step(reviewer, v2, "unschedule");
    await step(reviewer, v2, "publish");
    assert.deepEqual(await states(), ["live", "replaced"]);
    await ok(await onPage(reviewer, p.id, "archive", { tag: (await pageOf(p.id)).tag, reason: "Gỡ" }));
    assert.deepEqual(await states(), ["archived", "archived"]);
    await ok(await onPage(reviewer, p.id, "restore", { tag: (await pageOf(p.id)).tag, version: 1 }));
    assert.deepEqual(await states(), ["live", "archived", "archived"]);
  });

  test("danh sách: lọc theo trạng thái, có bản chờ duyệt, tham số lạ → 400, phân trang", async () => {
    const waiting = await draft("cho-duyet");
    await step(author, waiting.revision_id, "submit");
    const list = async (q: string) => {
      const r = await getCmsPages(req("GET", `${PAGES}${q}`, author));
      assert.equal(r.status, 200);
      return (await r.json()) as {
        items: { id: string; state: string; in_review: boolean }[];
        next_offset: number | null;
      };
    };
    const review = await list("?state=in_review");
    assert.ok(review.items.some((p) => p.id === waiting.id));
    assert.ok(review.items.every((p) => p.in_review));
    assert.ok((await list("?state=live")).items.every((p) => p.state === "live"));
    assert.equal((await getCmsPages(req("GET", `${PAGES}?state=la`, author))).status, 400);
    const first = await list("?limit=1");
    assert.equal(first.items.length, 1);
    assert.equal(first.next_offset, 1);
    assert.notEqual((await list("?limit=1&offset=1")).items[0]!.id, first.items[0]!.id);
    const all = await listAdminPages(db.app, companyId, null, MAX_PAGE);
    assert.equal(new Set(all.items.map((p) => p.id)).size, all.items.length);
  });
});
