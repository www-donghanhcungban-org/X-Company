import type { Metadata } from "next";
import Link from "next/link";
import { visibleModules } from "@/app/server/modules";
import { requirePageAccess } from "@/app/server/session";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("manage.title") };

export default async function ManagePage() {
  const { actor } = await requirePageAccess((a) => visibleModules(a).length > 0);
  return (
    <>
      <h1>{t("manage.title")}</h1>
      <p className="muted">{t("manage.intro")}</p>
      <ul className="list" aria-label={t("manage.listLabel")}>
        {visibleModules(actor).map((m) => (
          <li key={m.href}>
            <Link className="module-link" href={m.href}>
              {m.title}
            </Link>
            <span className="muted">{m.description}</span>
          </li>
        ))}
      </ul>
    </>
  );
}
