import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { ErrorReporting } from "@/app/server/errors";
import { RumIfEnabled } from "@/app/server/rum";
import { t } from "@/lib/i18n";
import { appOrigin } from "@/lib/nen/config";
import "./site.css";

/** Canonical và Open Graph tuyệt đối theo tên miền thật — đọc lúc chạy, không phải lúc build. */
export function generateMetadata(): Metadata {
  return { metadataBase: new URL(appOrigin()) };
}

const NAV = [
  { href: "/gioi-thieu", label: t("site.nav.about") },
  { href: "/dich-vu", label: t("site.nav.services") },
  { href: "/du-an", label: t("site.nav.projects") },
  { href: "/nang-luc", label: t("site.nav.capability") },
  { href: "/tin-tuc", label: t("site.nav.news") },
  { href: "/tuyen-dung", label: t("site.nav.jobs") },
  { href: "/lien-he", label: t("site.nav.contact") },
];

export default function PublicLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <a className="skip" href="#noi-dung">
        {t("site.skip")}
      </a>
      <header className="site-header">
        <div className="wrap">
          <Link href="/" className="brand">
            {t("brand.name")}
          </Link>
          <nav aria-label={t("site.navLabel")}>
            <ul>
              {NAV.map((n) => (
                <li key={n.href}>
                  <Link href={n.href}>{n.label}</Link>
                </li>
              ))}
            </ul>
          </nav>
        </div>
      </header>
      <main id="noi-dung" className="wrap">
        {children}
      </main>
      <footer className="site-footer">
        <div className="wrap">
          <p>{t("site.footer.copyright")}</p>
          <p>
            <Link href="/lien-he">{t("site.footer.sendRequest")}</Link> ·{" "}
            <Link href="/chinh-sach-du-lieu">{t("site.footer.privacy")}</Link>
          </p>
        </div>
      </footer>
      <RumIfEnabled />
      <ErrorReporting />
    </>
  );
}
