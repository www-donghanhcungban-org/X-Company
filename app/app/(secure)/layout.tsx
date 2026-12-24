import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { visibleModules } from "@/app/server/modules";
import { getSession } from "@/app/server/session";
import { SessionProvider } from "@/app/components/session-context";
import { AppNav } from "@/app/components/app-nav";
import { ErrorReporting } from "@/app/server/errors";
import { RumIfEnabled } from "@/app/server/rum";
import { ServiceWorkerRegister } from "@/app/components/sw-register";
import { getPool } from "@/lib/db";
import { unreadCount } from "@/lib/notify";
import { t } from "@/lib/i18n";
import "../app.css";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: { default: t("brand.internalTitle"), template: t("brand.titleTemplate") },
  robots: { index: false },
  appleWebApp: { capable: true, title: t("brand.name"), statusBarStyle: "default" },
  icons: { apple: "/icons/apple-touch-icon.png" },
};

export default async function SecureLayout({ children }: { children: ReactNode }) {
  // Layout chứa cả /app/doi-mat-khau nên không gọi requireSession; MỌI trang khác tự gọi (tests/unit/admin-ui.test.tsx kiểm).
  const s = await getSession();
  if (!s) redirect("/app/login");
  // Mục Duyệt và Quản lý cùng lấy từ sổ phân hệ (AUD-XFEAT-006), không danh sách vai trò viết cứng; phạm vi kiểm ở server.
  const modules = visibleModules(s.actor);
  const unread = await unreadCount(getPool(), s.actor.companyId, s.actor.userId);
  return (
    <SessionProvider
      csrf={s.csrf}
      userId={s.actor.userId}
      device={
        s.shared
          ? null
          : { who: s.displayName.trim().split(/\s+/).at(-1) ?? "", until: s.expiresAt.toISOString() }
      }
    >
      <div className="app-shell">
        <header className="app-top">
          <strong>{t("brand.name")}</strong>
          {!s.mustChangePassword && <Link href="/app/tim-kiem">{t("search.title")}</Link>}
          <span className="muted">{s.displayName}</span>
        </header>
        <main className="app-main" id="noi-dung">
          {children}
        </main>
        {!s.mustChangePassword && (
          <AppNav
            approver={modules.some((m) => m.href === "/app/approvals")}
            manage={modules.length > 0}
            unread={unread}
          />
        )}
        <ServiceWorkerRegister csrf={s.csrf} />
        <RumIfEnabled />
        <ErrorReporting />
      </div>
    </SessionProvider>
  );
}
