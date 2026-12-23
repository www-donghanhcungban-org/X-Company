import type { Metadata } from "next";
import Link from "next/link";
import { notFound, permanentRedirect } from "next/navigation";
import { resolvePath, sectionPages } from "@/app/components/site-data";
import { pathFor, type PageType } from "@/lib/cms";
import { sectionTypeOf } from "@/lib/site";
import { ApplicationForm } from "@/app/components/application-form";
import { ContactForm } from "@/app/components/contact-form";
import { t } from "@/lib/i18n";

export const dynamic = "force-dynamic";

const SECTION_TITLES: Partial<Record<PageType, string>> = {
  service: t("site.section.services"),
  project: t("site.section.projects"),
  capability: t("site.section.capability"),
  news: t("site.section.news"),
  job: t("site.section.jobs"),
};

/** Trang mục lục (/dich-vu, /tin-tuc…) hoặc undefined. */
function sectionOf(slug: string[]): { type: PageType; title: string } | undefined {
  const type = slug.length === 1 ? sectionTypeOf(slug[0]!) : undefined;
  return type === undefined ? undefined : { type, title: SECTION_TITLES[type] ?? "" };
}

type Props = { params: Promise<{ slug: string[] }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const section = sectionOf(slug);
  if (section) return { title: section.title, alternates: { canonical: `/${slug[0]}` } };
  if (slug.length === 1 && slug[0] === "lien-he") {
    const r = await resolvePath(slug);
    return {
      title: r.kind === "page" ? r.page.title : t("contact.title"),
      alternates: { canonical: "/lien-he" },
    };
  }
  const r = await resolvePath(slug);
  if (r.kind !== "page") return {};
  return {
    title: r.page.seoTitle ?? r.page.title,
    description: r.page.seoDescription ?? r.page.summary ?? undefined,
    alternates: { canonical: r.page.canonicalUrl ?? pathFor(r.page.type, r.page.slug) },
    openGraph: { title: r.page.seoTitle ?? r.page.title, description: r.page.seoDescription ?? undefined },
  };
}

export default async function CmsPage({ params }: Props) {
  const { slug } = await params;
  const section = sectionOf(slug);
  if (section) {
    const items = await sectionPages(section.type);
    return (
      <>
        <h1>{section.title}</h1>
        {items.length === 0 ? (
          <p className="muted">{t("site.section.empty")}</p>
        ) : (
          <ul className="card-list">
            {items.map((p) => (
              <li key={p.pageId}>
                <h2>
                  <Link href={pathFor(p.type, p.slug)}>{p.title}</Link>
                </h2>
                {p.summary && <p className="muted">{p.summary}</p>}
              </li>
            ))}
          </ul>
        )}
        {section.type === "job" && <ApplicationForm jobSlug={null} />}
      </>
    );
  }
  const r = await resolvePath(slug);
  if (r.kind === "redirect") permanentRedirect(r.to);
  const isContact = slug.length === 1 && slug[0] === "lien-he";
  if (r.kind === "not_found" && !isContact) notFound();
  return (
    <>
      {r.kind === "page" ? (
        <article className="prose">
          <h1>{r.page.title}</h1>
          {r.page.summary && <p className="muted">{r.page.summary}</p>}
          {/* eslint-disable-next-line react/no-danger -- html chỉ do lib/web/safe-html.ts (markdown-it html:false + safeUrl) sinh từ bản đã duyệt qua lib/site */}
          <div dangerouslySetInnerHTML={{ __html: r.html }} />
        </article>
      ) : (
        <h1>{t("contact.title")}</h1>
      )}
      {r.kind === "page" && r.page.type === "job" && <ApplicationForm jobSlug={r.page.slug} />}
      {isContact && <ContactForm />}
    </>
  );
}
