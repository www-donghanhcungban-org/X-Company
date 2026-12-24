// giao-dien-11 (SPEC-website-cms): tiêu đề, mô tả, canonical, Open Graph cùng một nguồn cho mọi trang công khai.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { cmsMetadata, pageMetadata } from "../../app/server/page-metadata.ts";
import type { PublishedPage } from "../../lib/cms/index.ts";

const page = (over: Partial<PublishedPage> = {}) =>
  ({
    type: "contact",
    slug: "",
    title: "Liên hệ",
    summary: "Tóm tắt",
    seoTitle: null,
    seoDescription: null,
    canonicalUrl: null,
    coverMediaId: null,
    coverAlt: null,
    ...over,
  }) as PublishedPage;

describe("metadata trang công khai", () => {
  test("SEO của CMS thắng tiêu đề/tóm tắt; canonical và og:url theo CMS", () => {
    const m = cmsMetadata(
      page({ seoTitle: "SEO", seoDescription: "Mô tả SEO", canonicalUrl: "https://xc.vn/lien-he" }),
    );
    assert.deepEqual(m, {
      title: "SEO",
      description: "Mô tả SEO",
      alternates: { canonical: "https://xc.vn/lien-he" },
      openGraph: {
        title: "SEO",
        description: "Mô tả SEO",
        url: "https://xc.vn/lien-he",
        type: "website",
        locale: "vi_VN",
      },
    });
  });

  test("CMS không có SEO → tiêu đề, tóm tắt, đường dẫn của trang; tin tức là article", () => {
    const m = cmsMetadata(page({ type: "news", slug: "khai-truong" }));
    assert.equal(m.title, "Liên hệ");
    assert.equal(m.description, "Tóm tắt");
    assert.deepEqual(m.alternates, { canonical: "/tin-tuc/khai-truong" });
    assert.equal((m.openGraph as { type?: string }).type, "article");
  });

  test("trang mục / trang không tóm tắt → mô tả chung của site, không bỏ trống", () => {
    const m = pageMetadata({ title: "Dịch vụ", path: "/dich-vu" });
    assert.ok(typeof m.description === "string" && m.description !== "");
    assert.equal((m.openGraph as { url?: string }).url, "/dich-vu");
    assert.equal(cmsMetadata(page({ summary: null })).description, m.description);
  });
});
