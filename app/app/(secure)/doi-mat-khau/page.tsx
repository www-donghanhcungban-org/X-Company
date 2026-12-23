import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { OwnPasswordForm } from "@/app/components/account-forms";
import { ApiForm } from "@/app/components/api-form";
import { getSession } from "@/app/server/session";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("account.mustChangeTitle") };

/**
 * Buộc đổi mật khẩu tạm: trang DUY NHẤT không gọi requireSession (hàm đó chuyển về đây). Đổi xong → hết cờ → về Hôm nay.
 * Đăng xuất ở đây không dùng LogoutButton: còn mật khẩu tạm thì /api/app/sync trả 403, hàng chờ trên thiết bị (nếu có) phải ở lại
 * tới khi người dùng đổi xong mật khẩu, không hỏi "đồng bộ hay xoá".
 */
export default async function MustChangePasswordPage() {
  const s = await getSession();
  if (!s) redirect("/app/login");
  if (!s.mustChangePassword) redirect("/app/today");
  return (
    <>
      <h1>{t("account.mustChangeTitle")}</h1>
      <p>{t("account.mustChangeIntro")}</p>
      <OwnPasswordForm />
      <ApiForm
        action="/api/app/auth/logout"
        submit={t("account.logout")}
        success={t("account.loggedOut")}
        plain
      />
    </>
  );
}
