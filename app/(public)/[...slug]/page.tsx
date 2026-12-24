import type { Metadata } from "next";
import Link from "next/link";
import { notFound, permanentRedirect, redirect } from "next/navigation";
import { resolvePath, sectionPages } from "@/app/components/site-data";
import { PageCover } from "@/app/components/cover-image";
import { cmsMetadata, pageMetadata } from "@/app/server/page-metadata";
import { pathFor, type PageType } from "@/lib/cms";
import { PRIVACY_PATH, sectionTypeOf } from "@/lib/site";
import { DefaultPrivacy } from "@/app/components/default-privacy";
import { ApplicationForm } from "@/app/components/application-form";
import { ContactForm } from "@/app/components/contact-form";
import { ServiceField } from "@/app/components/service-field";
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

/** Hai biểu mẫu công khai và chân trang dẫn tới đây: chưa có bản CMS thì hiện bản mặc định, không để 404. */
const isPrivacy = (slug: string[]) => slug.length === 1 && `/${slug[0]}` === PRIVACY_PATH;

type Props = {
  params: Promise<{ slug: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ params }: Pick<Props, "params">): Promise<Metadata> {
  const { slug } = await params;
  const section = sectionOf(slug);
  if (section) return pageMetadata({ title: section.title, path: `/${slug[0]}` });
  const r = await resolvePath(slug);
  if (r.kind === "page") return cmsMetadata(r.page);
  // Trang Liên hệ luôn có biểu mẫu, kể cả khi CMS chưa xuất bản nội dung.
  if (slug.length === 1 && slug[0] === "lien-he")
    return pageMetadata({ title: t("contact.title"), path: "/lien-he" });
  if (isPrivacy(slug)) return pageMetadata({ title: t("privacyDefault.title"), path: PRIVACY_PATH });
  return {};
}

export default async function CmsPage({ params, searchParams }: Props) {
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
  if (r.kind === "redirect") {
    // Địa chỉ gắn cứng ở biểu mẫu và chân trang: chuyển hướng tạm, để trình duyệt không nhớ đích khi trang đó bị gỡ.
    if (isPrivacy(slug)) redirect(r.to);
    permanentRedirect(r.to);
  }
  const isContact = slug.length === 1 && slug[0] === "lien-he";
  if (r.kind === "not_found" && isPrivacy(slug)) return <DefaultPrivacy />;
  if (r.kind === "not_found" && !isContact) notFound();
  return (
    <>
      {r.kind === "page" ? (
        <article className="prose">
          <h1>{r.page.title}</h1>
          {r.page.summary && <p className="muted">{r.page.summary}</p>}
          <PageCover page={r.page} />
          {/* eslint-disable-next-line react/no-danger -- html chỉ do lib/web/safe-html.ts (markdown-it html:false + safeUrl) sinh từ bản đã duyệt qua lib/site */}
          <div dangerouslySetInnerHTML={{ __html: r.html }} />
        </article>
      ) : (
        <h1>{t("contact.title")}</h1>
      )}
      {r.kind === "page" && r.page.type === "job" && <ApplicationForm jobSlug={r.page.slug} />}
      {r.kind === "page" && r.page.type === "service" && (
        <p>
          <Link href={`/lien-he?dich-vu=${encodeURIComponent(r.page.slug)}`}>
            {t("site.contactService.ask")}
          </Link>
        </p>
      )}
      {isContact && (
        <ContactForm>
          <ServiceField services={await sectionPages("service")} selected={(await searchParams)["dich-vu"]} />
        </ContactForm>
      )}
    </>
  );
}
