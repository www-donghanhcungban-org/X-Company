import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { requireSession } from "@/app/server/session";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("install.title") };

const GUIDES = [
  {
    id: "android",
    heading: t("install.android.heading"),
    steps: [
      t("install.android.s1"),
      t("install.android.s2"),
      t("install.android.s3"),
      t("install.android.s4"),
    ],
  },
  {
    id: "ios",
    heading: t("install.ios.heading"),
    steps: [t("install.ios.s1"), t("install.ios.s2"), t("install.ios.s3"), t("install.ios.s4")],
  },
  {
    id: "desktop",
    heading: t("install.desktop.heading"),
    steps: [
      t("install.desktop.s1"),
      t("install.desktop.s2"),
      t("install.desktop.s3"),
      t("install.desktop.s4"),
    ],
  },
];

/** Chỉ để xếp hướng dẫn của thiết bị đang dùng lên đầu; đoán sai vẫn thấy đủ ba phần (iPad tự khai là máy Mac). */
function deviceOf(userAgent: string): string {
  if (/android/i.test(userAgent)) return "android";
  return /iphone|ipad|ipod/i.test(userAgent) ? "ios" : "desktop";
}

export default async function InstallPage() {
  const { shared } = await requireSession();
  const mine = deviceOf((await headers()).get("user-agent") ?? "");
  const guides = [...GUIDES].sort((a, b) => Number(b.id === mine) - Number(a.id === mine));
  return (
    <>
      <h1>{t("install.title")}</h1>
      <p>{t("install.intro")}</p>
      <p className={shared ? "warn" : "muted"}>{t("install.sharedNote")}</p>
      {guides.map((g) => (
        <section key={g.id} className="card" aria-labelledby={g.id}>
          <h2 id={g.id}>{g.heading}</h2>
          {g.id === mine && <p className="muted">{t("install.yours")}</p>}
          <ol>
            {g.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        </section>
      ))}
      <section className="card" aria-labelledby="ngoai-tuyen">
        <h2 id="ngoai-tuyen">{t("install.offlineHeading")}</h2>
        <ul>
          <li>{t("install.offlineClock")}</li>
          <li>{t("install.offlineTask")}</li>
          <li>{t("install.offlineOther")}</li>
        </ul>
      </section>
      <p>
        <Link href="/app/me">{t("install.back")}</Link>
      </p>
    </>
  );
}
