// Website công khai (F-003): phân giải đường dẫn → trang đã xuất bản | chuyển hướng 301 | không có; sitemap; robots.
// Công ty sở hữu website: SITE_COMPANY_ID. Chỉ đọc bản published tới hạn (lib/cms) — bản nháp không bao giờ lộ.
import type { Queryable } from "../db/index.ts";
import {
  findRedirect,
  getPublished,
  listPublished,
  pathFor,
  type PageType,
  type PublishedPage,
} from "../cms/index.ts";
import { renderMarkdown } from "../cms/markdown.ts";
import { appOrigin } from "../nen/config.ts";
import { env } from "../nen/env.ts";
import { containsNul } from "../nen/text.ts";

export function siteCompanyId(): string {
  const id = env("SITE_COMPANY_ID");
  if (!id) throw new Error("Thiếu SITE_COMPANY_ID");
  return id;
}

/** Trang chính sách dữ liệu mà biểu mẫu công khai và chân trang dẫn tới (CMS: loại `page`, slug cùng tên). */
export const PRIVACY_SLUG = "chinh-sach-du-lieu";
export const PRIVACY_PATH = `/${PRIVACY_SLUG}`;

// Map, không phải object literal: "/constructor", "/toString"… không được khớp thuộc tính của Object.prototype.
const SECTION_BY_PREFIX: ReadonlyMap<string, PageType> = new Map([
  ["dich-vu", "service"],
  ["du-an", "project"],
  ["nang-luc", "capability"],
  ["tin-tuc", "news"],
  ["tuyen-dung", "job"],
]);

/** Loại trang của mục lục ("dich-vu" → "service"); không phải mục → undefined. */
export const sectionTypeOf = (prefix: string): PageType | undefined => SECTION_BY_PREFIX.get(prefix);

export type Resolved =
  | { kind: "page"; page: PublishedPage; html: string }
  | { kind: "redirect"; to: string }
  | { kind: "not_found" };

/** `segments`: đường dẫn sau tên miền, vd ["dich-vu", "tu-van"]. */
export async function resolvePublicPath(
  db: Queryable,
  segments: string[],
  now: Date = new Date(),
): Promise<Resolved> {
  const companyId = siteCompanyId();
  const path = "/" + segments.join("/");
  if (containsNul(path)) return { kind: "not_found" }; // PostgreSQL từ chối U+0000 trong tham số text → 500
  const section = segments.length === 2 ? sectionTypeOf(segments[0]!) : undefined;
  let type: PageType | null = null;
  let slug = "";
  if (segments.length === 0) type = "home";
  else if (segments.length === 1 && segments[0] === "gioi-thieu") type = "about";
  else if (segments.length === 1 && segments[0] === "lien-he") type = "contact";
  else if (section !== undefined) {
    type = section;
    slug = segments[1]!;
  } else if (segments.length === 1) {
    type = "page";
    slug = segments[0]!;
  }
  if (type !== null) {
    const page = await getPublished(db, companyId, type, slug, { now });
    if (page) return { kind: "page", page, html: renderMarkdown(page.bodyMarkdown) };
  }
  const to = await findRedirect(db, companyId, path);
  return to ? { kind: "redirect", to } : { kind: "not_found" };
}

export async function listSection(
  db: Queryable,
  type: PageType,
  now: Date = new Date(),
): Promise<PublishedPage[]> {
  return listPublished(db, siteCompanyId(), { type, now });
}

export interface SitemapEntry {
  url: string;
  lastModified: Date;
}

/** Sitemap: chỉ trang đã xuất bản tới hạn + trang mục lục cố định. */
export async function sitemapEntries(db: Queryable, now: Date = new Date()): Promise<SitemapEntry[]> {
  const origin = appOrigin();
  const pages = await listPublished(db, siteCompanyId(), { now });
  const seen = new Set<string>();
  const out: SitemapEntry[] = [];
  for (const p of pages) {
    const url = origin + pathFor(p.type, p.slug);
    if (seen.has(url)) continue;
    seen.add(url);
    out.push({ url, lastModified: p.publishAt ?? now });
  }
  for (const section of [
    "/dich-vu",
    "/du-an",
    "/nang-luc",
    "/tin-tuc",
    "/tuyen-dung",
    "/lien-he",
    PRIVACY_PATH,
  ]) {
    const url = origin + section;
    if (!seen.has(url)) out.push({ url, lastModified: now });
  }
  return out;
}

export function robotsRules() {
  return {
    rules: [{ userAgent: "*", allow: "/", disallow: ["/app", "/api"] }],
    sitemap: `${appOrigin()}/sitemap.xml`,
  };
}
