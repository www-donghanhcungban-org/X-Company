// Metadata của trang công khai (SPEC-website-cms): một nguồn cho tiêu đề, mô tả, canonical, Open Graph. URL tương đối được
// Next ghép với `metadataBase` khai ở app/(public)/layout.tsx.
import type { Metadata } from "next";
import { pathFor, type PublishedPage } from "@/lib/cms";
import { PUBLIC_MEDIA_PATH } from "@/lib/cms/markdown";
import { t } from "@/lib/i18n";

export function pageMetadata(p: {
  title: string;
  path: string;
  description?: string | null;
  type?: "website" | "article";
  image?: { url: string; alt: string };
}): Metadata {
  const description = p.description ?? t("brand.siteDescription");
  return {
    title: p.title,
    description,
    alternates: { canonical: p.path },
    openGraph: {
      title: p.title,
      description,
      url: p.path,
      type: p.type ?? "website",
      locale: "vi_VN",
      ...(p.image && { images: [p.image] }),
    },
  };
}

/** Trang CMS: trường SEO thắng tiêu đề/tóm tắt. */
export function cmsMetadata(page: PublishedPage): Metadata {
  return pageMetadata({
    title: page.seoTitle ?? page.title,
    description: page.seoDescription ?? page.summary,
    path: page.canonicalUrl ?? pathFor(page.type, page.slug),
    type: page.type === "news" ? "article" : "website",
    image:
      page.coverMediaId === null
        ? undefined
        : { url: `${PUBLIC_MEDIA_PATH}${page.coverMediaId}`, alt: page.coverAlt ?? "" },
  });
}
