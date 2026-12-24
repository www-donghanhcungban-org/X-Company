// Ảnh của website (F-003): loại theo nội dung, bỏ metadata trước khi lưu, chỉ công khai khi trang đang hiện dùng ảnh.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { cmsMetadata } from "../../app/server/page-metadata.ts";
import { archivePage, getPublished } from "../../lib/cms/index.ts";
import { stripMetadata } from "../../lib/cms/image-metadata.pure.ts";
import { renderPreview } from "../../lib/cms/markdown.ts";
import { getPublicMedia } from "../../lib/cms/media.ts";
import { getCmsMedia, postCmsMedia, postCmsPage, postCmsRevisionAction } from "../../lib/cms/routes.ts";
import { getAdminRevision } from "../../lib/cms/admin.ts";
import { withTx } from "../../lib/db/index.ts";
import { diskStorage, setStorage } from "../../lib/files/storage.ts";
import { getSiteMedia } from "../../lib/site/routes.ts";
import { robotsRules } from "../../lib/site/index.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import {
  cookieFrom,
  loginThrough,
  req,
  seedCompany,
  seedUser,
  setTestEnv,
  TEST_ORIGIN,
} from "../helpers/fixtures.ts";

setTestEnv();

// ---- Ảnh dựng tay: đủ cấu trúc khối, dữ liệu điểm ảnh không quan trọng --------------------------------------------------
const SECRET = "GPS 21.0285N 105.8542E";
const segment = (marker: number, body: Buffer) => {
  const len = Buffer.alloc(2);
  len.writeUInt16BE(body.length + 2);
  return Buffer.concat([Buffer.from([0xff, marker]), len, body]);
};
/** TIFF "II" có một mục hướng xoay rồi tới dữ liệu vị trí. */
const exif = (orientation: number) => {
  const tiff = Buffer.alloc(26);
  tiff.write("II", 0, "latin1");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x0112, 10);
  tiff.writeUInt16LE(3, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt16LE(orientation, 18);
  return Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff, Buffer.from(SECRET)]);
};
const SCAN = Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]);
const jpeg = (orientation = 1) =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1")),
    segment(0xe1, exif(orientation)),
    segment(0xe1, Buffer.from(`http://ns.adobe.com/xap/1.0/\0${SECRET}`, "latin1")),
    segment(0xed, Buffer.from(SECRET)),
    segment(0xfe, Buffer.from(SECRET)),
    segment(0xc0, Buffer.from([8, 0, 1, 0, 1, 1, 1, 0x11, 0])),
    segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])),
    SCAN,
    Buffer.from([0xff, 0xd9]),
    Buffer.from(SECRET), // ảnh phụ, video gắn sau ảnh
  ]);
const chunk = (type: string, body: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  return Buffer.concat([len, Buffer.from(type, "latin1"), body, Buffer.alloc(4)]);
};
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = () =>
  Buffer.concat([
    PNG_SIG,
    chunk("IHDR", Buffer.alloc(13, 1)),
    chunk("eXIf", Buffer.from(SECRET)),
    chunk("tEXt", Buffer.from(SECRET)),
    chunk("iTXt", Buffer.from(SECRET)),
    chunk("tRNS", Buffer.from([7])),
    chunk("IDAT", Buffer.from("anh")),
    chunk("IEND", Buffer.alloc(0)),
    Buffer.from(SECRET),
  ]);
const riff = (type: string, body: Buffer) => {
  const head = Buffer.alloc(8);
  head.write(type, 0, "latin1");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body, Buffer.alloc(body.length % 2)]);
};
const webp = () => {
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x10 | 0x08 | 0x04; // trong suốt + có EXIF + có XMP
  return riff(
    "RIFF",
    Buffer.concat([
      Buffer.from("WEBP"),
      riff("VP8X", vp8x),
      riff("VP8L", Buffer.from("abc")),
      riff(
        "ANMF",
        Buffer.concat([
          Buffer.alloc(16),
          riff("VP8L", Buffer.from("x")),
          riff("LẠ ".slice(0, 4), Buffer.from(SECRET)),
        ]),
      ),
      riff("EXIF", Buffer.from(SECRET)),
      riff("XMP ", Buffer.from(SECRET)),
    ]),
  );
};
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

describe("bỏ metadata của ảnh", () => {
  test("S-WEB-41 JPEG, PNG, WebP: không còn vị trí chụp, giữ phần cần để hiển thị", () => {
    for (const [data, mime] of [
      [jpeg(), "image/jpeg"],
      [png(), "image/png"],
      [webp(), "image/webp"],
    ] as const) {
      const out = stripMetadata(data, mime);
      assert.ok(out, mime);
      assert.equal(out.includes(SECRET), false, mime);
      assert.deepEqual(stripMetadata(out, mime), out, `${mime}: bỏ lần hai không đổi gì`);
    }
    const j = stripMetadata(jpeg(), "image/jpeg")!;
    assert.ok(j.includes("JFIF") && j.includes(SCAN) && !j.includes("Exif"));
    const p = stripMetadata(png(), "image/png")!;
    assert.ok(p.includes("tRNS") && p.includes("IDAT") && p.toString("latin1").endsWith("IEND\0\0\0\0"));
    const w = stripMetadata(webp(), "image/webp")!;
    assert.equal(w[20], 0x10, "cờ EXIF, XMP đã tắt, cờ trong suốt còn");
    assert.equal(w.readUInt32LE(4), w.length - 8);
  });

  test("S-WEB-41 khối JFIF, Adobe: chỉ giữ phần đầu cố định, bỏ ảnh thu nhỏ và byte thừa", () => {
    const thumb = Buffer.alloc(30, 0x5a);
    const jfif = Buffer.from("JFIF\0\x01\x02\x01\0\x48\0\x48\x0a\x01", "latin1"); // 72 dpi, ảnh thu nhỏ 10 × 1
    const adobe = Buffer.from("Adobe\0\x64\0\0\0\0\x01", "latin1");
    const rest = jpeg().subarray(20); // sau SOI và khối JFIF
    const with_ = (...segments: Buffer[]) =>
      stripMetadata(Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments, rest]), "image/jpeg")!;
    const out = with_(
      segment(0xe0, Buffer.concat([jfif, thumb, Buffer.from(SECRET)])),
      segment(0xee, Buffer.concat([adobe, Buffer.from(SECRET)])),
    );
    assert.equal(out.includes(thumb), false);
    assert.equal(out.includes(SECRET), false);
    const clean = Buffer.concat([jfif.subarray(0, 12), Buffer.from([0, 0])]);
    assert.deepEqual(out.subarray(2, 36), Buffer.concat([segment(0xe0, clean), segment(0xee, adobe)]));
    assert.deepEqual(stripMetadata(out, "image/jpeg"), out);
    // Khối cụt không đọc được: bỏ cả khối, ảnh vẫn dùng được.
    assert.equal(with_(segment(0xe0, Buffer.from("JFIF\0abc"))).includes("JFIF"), false);
  });

  test("S-WEB-41 ảnh chụp dọc giữ hướng xoay, chỉ hướng xoay", () => {
    const out = stripMetadata(jpeg(6), "image/jpeg")!;
    const at = out.indexOf("Exif");
    assert.ok(at > 0);
    assert.equal(out.readUInt16BE(at + 6 + 18), 6);
    assert.equal(out.includes(SECRET), false);
  });

  test("S-WEB-42 cấu trúc hỏng → null ở mọi điểm cắt, không treo và không ném lỗi", () => {
    // Phần sau điểm kết thúc ảnh không thuộc ảnh: cắt ở đó vẫn đọc được.
    const whole = { "image/jpeg": jpeg(6), "image/png": png(), "image/webp": webp() } as const;
    for (const [mime, data] of Object.entries(whole) as [keyof typeof whole, Buffer][]) {
      const end = mime === "image/webp" ? data.length : data.length - SECRET.length;
      for (let n = 0; n < end; n++)
        assert.equal(stripMetadata(data.subarray(0, n), mime), null, `${mime} ${n}`);
    }
    assert.equal(
      stripMetadata(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), "image/jpeg"),
      null,
      "không có khung ảnh",
    );
  });

  test("S-WEB-43 bản xem trước lấy ảnh qua địa chỉ có xác thực; chữ trong nội dung giữ nguyên", () => {
    const html = renderPreview('![a](/api/public/media/x)\n\n`src="/api/public/media/x`');
    assert.match(html, /<img src="\/api\/app\/cms\/media\/x"/);
    assert.match(html, /src=&quot;\/api\/public\/media\/x/);
  });
});

interface S {
  cookie: string;
  csrf: string;
}
const MEDIA = "/api/app/cms/media";

describe("API ảnh website", () => {
  let db: TestDb;
  let dir: string;
  let companyId: string;
  let author: S, reviewer: S, exec: S, emp: S, stranger: S;

  before(async () => {
    db = await freshDb();
    dir = mkdtempSync(path.join(tmpdir(), "xc-cms-media-"));
    setStorage(diskStorage(dir));
    companyId = (await seedCompany()).companyId;
    process.env.SITE_COMPANY_ID = companyId;
    const other = (await seedCompany("Công ty Hai")).companyId;
    const who = async (company: string, role: "editor" | "executive" | "employee") => {
      const u = await seedUser(company, {
        grants: [{ role, scopeType: role === "employee" ? "self" : "company" }],
      });
      const r = await loginThrough(u.email);
      return { cookie: cookieFrom(r), csrf: ((await r.json()) as { csrf_token: string }).csrf_token };
    };
    author = await who(companyId, "editor");
    reviewer = await who(companyId, "editor");
    exec = await who(companyId, "executive");
    emp = await who(companyId, "employee");
    stranger = await who(other, "editor");
  });
  after(async () => {
    setStorage(undefined);
    await db.close();
  });

  const upload = (s: S, data: Buffer, alt: string | null = "Kỹ sư kiểm tra tủ điện") => {
    const fd = new FormData();
    if (alt !== null) fd.set("alt", alt);
    // Tên và kiểu do trình duyệt khai: máy chủ không được tin.
    fd.set("file", new File([new Uint8Array(data)], "anh.png", { type: "image/png" }));
    return postCmsMedia(
      new Request(`${TEST_ORIGIN}${MEDIA}`, {
        method: "POST",
        headers: {
          origin: TEST_ORIGIN,
          cookie: s.cookie,
          "x-csrf-token": s.csrf,
          "idempotency-key": randomUUID(),
        },
        body: fd,
      }),
    );
  };
  const uploaded = async (data: Buffer) => {
    const r = await upload(author, data);
    assert.equal(r.status, 201, await r.clone().text());
    return ((await r.json()) as { id: string }).id;
  };
  const view = (s: S, id: string) => getCmsMedia(req("GET", `${MEDIA}/${id}`, { cookie: s.cookie }));
  const site = (id: string, headers: Record<string, string> = {}) =>
    getSiteMedia(new Request(`${TEST_ORIGIN}/api/public/media/${id}`, { headers }));
  const count = async () =>
    (await db.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM cms_media")).rows[0]!.n;

  const step = async (s: S, revision: string, action: string, extra: object = {}) => {
    const { tag } = (await getAdminRevision(db.app, companyId, revision))!;
    const r = await postCmsRevisionAction(
      req("POST", `/api/app/cms/revisions/${revision}/${action}`, { ...s, body: { tag, ...extra } }),
    );
    assert.equal(r.status, 200, await r.clone().text());
  };
  const draft = async (body: object) => {
    const r = await postCmsPage(
      req("POST", "/api/app/cms/pages", {
        ...author,
        body: { type: "news", slug: `anh-${randomUUID().slice(0, 8)}`, title: "Tin có ảnh", ...body },
      }),
    );
    assert.equal(r.status, 201, await r.clone().text());
    return (await r.json()) as { id: string; revision_id: string };
  };

  test("S-WEB-41 POST /api/app/cms/media: ảnh có GPS lưu lại không còn GPS; xem trước đúng kiểu, nosniff; có audit", async () => {
    const id = await uploaded(jpeg());
    const r = await view(author, id);
    assert.equal(r.status, 200);
    assert.equal(
      r.headers.get("content-type"),
      "image/jpeg",
      "theo nội dung, không theo tên và kiểu client khai",
    );
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("cache-control"), "private, no-store");
    const saved = Buffer.from(await r.arrayBuffer());
    assert.equal(saved.includes(SECRET), false);
    assert.ok(saved.includes(SCAN));
    const { rows } = await db.admin.query<{ after: { mime: string } }>(
      "SELECT after FROM audit_event WHERE action = 'cms.media_upload' AND object_id = $1",
      [id],
    );
    assert.equal(rows[0]!.after.mime, "image/jpeg");
  });

  test("S-WEB-42 SVG, PDF, ảnh hỏng, thiếu mô tả → 422; quá 5 MB → 413; không lưu gì", async () => {
    const [rowsBefore, blobs] = [await count(), readdirSync(dir, { recursive: true }).length];
    for (const data of [SVG, Buffer.from("%PDF-1.7\n"), Buffer.alloc(0), PNG_SIG]) {
      const r = await upload(author, data);
      assert.equal(r.status, 422, await r.clone().text());
    }
    assert.equal((await upload(author, png(), null)).status, 422);
    assert.equal((await upload(author, png(), "   ")).status, 422);
    assert.equal((await upload(author, png(), "a".repeat(301))).status, 422);
    const big = Buffer.concat([PNG_SIG, Buffer.alloc(5 * 1024 * 1024)]);
    assert.equal((await upload(author, big)).status, 413);
    assert.deepEqual([await count(), readdirSync(dir, { recursive: true }).length], [rowsBefore, blobs]);
  });

  test("api5-bfla POST /api/app/cms/media GET /api/app/cms/media/[id]: nhân viên 403; giám đốc xem được, không tải lên được", async () => {
    const id = await uploaded(png());
    assert.equal((await upload(emp, png())).status, 403);
    assert.equal((await upload(exec, png())).status, 403);
    assert.equal((await view(emp, id)).status, 403);
    assert.equal((await view(exec, id)).status, 200);
    assert.equal((await getCmsMedia(req("GET", `${MEDIA}/${id}`))).status, 401);
  });

  test("api1-bola GET /api/app/cms/media/[id]: công ty khác 404, không dùng làm ảnh đại diện được", async () => {
    const id = await uploaded(png());
    assert.equal((await view(stranger, id)).status, 404);
    assert.equal((await view(author, "khong-phai-uuid")).status, 404);
    const r = await postCmsPage(
      req("POST", "/api/app/cms/pages", {
        ...stranger,
        body: { type: "news", slug: "muon-anh", title: "x", cover_media_id: id },
      }),
    );
    assert.equal(r.status, 422);
  });

  test("S-WEB-43 id không tồn tại: chỉ tra một lần theo khoá, không đọc nội dung các trang", async () => {
    const seen: string[] = [];
    const spy = {
      query: (sql: string, params: unknown[]) => {
        seen.push(sql);
        return db.app.query(sql, params);
      },
    } as unknown as Parameters<typeof getPublicMedia>[0];
    assert.equal(await getPublicMedia(spy, companyId, randomUUID()), null);
    assert.equal(seen.length, 1);
    assert.equal(/body_markdown|cms_page/.test(seen[0]!), false, seen[0]);
  });

  for (const how of ["ảnh đại diện", "trong nội dung"] as const) {
    test(`S-WEB-43 ${how}: nháp 404, xuất bản 200, bản mới bỏ ảnh thì 404, gỡ trang thì 404`, async () => {
      const id = await uploaded(webp());
      const body =
        how === "ảnh đại diện"
          ? { cover_media_id: id }
          : { body_markdown: `![Tủ điện](/api/public/media/${id.toUpperCase()})` };
      const p = await draft(body);
      const status = async () => (await site(id)).status;
      assert.equal(await status(), 404, "nháp");
      await step(author, p.revision_id, "submit");
      await step(reviewer, p.revision_id, "approve");
      assert.equal(await status(), 404, "đã duyệt, chưa xuất bản");
      await step(reviewer, p.revision_id, "publish");
      const r = await site(id);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("content-type"), "image/webp");
      assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      assert.equal(r.headers.get("cache-control"), "public, no-cache");
      const again = await site(id, { "if-none-match": r.headers.get("etag")! });
      assert.equal(again.status, 304);
      await withTx((tx) => archivePage(tx, { userId: null as unknown as string, companyId }, p.id, "thử"));
      assert.equal(await status(), 404, "đã gỡ");
      assert.equal((await site(id, { "if-none-match": r.headers.get("etag")! })).status, 404);
    });
  }

  test("S-WEB-43 lưu nháp giữ được ảnh; trang công khai có og:image và mô tả ảnh; robots cho lấy ảnh", async () => {
    const id = await uploaded(png());
    const slug = `og-${randomUUID().slice(0, 8)}`;
    const p = await draft({ slug });
    await step(author, p.revision_id, "save", { title: "Tin có ảnh", cover_media_id: id });
    await step(author, p.revision_id, "submit");
    await step(reviewer, p.revision_id, "approve");
    await step(reviewer, p.revision_id, "publish");
    const page = (await getPublished(db.app, companyId, "news", slug))!;
    assert.deepEqual([page.coverMediaId, page.coverAlt], [id, "Kỹ sư kiểm tra tủ điện"]);
    assert.deepEqual(cmsMetadata(page).openGraph?.images, [
      { url: `/api/public/media/${id}`, alt: "Kỹ sư kiểm tra tủ điện" },
    ]);
    assert.deepEqual(robotsRules().rules[0]!.allow, ["/", "/api/public/media/"]);
    assert.equal((await site(randomUUID())).status, 404);
    assert.equal((await site("..%2F..")).status, 404);
  });
});
