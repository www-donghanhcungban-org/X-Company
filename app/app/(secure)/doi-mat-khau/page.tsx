import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { OwnPasswordForm } from "@/app/components/account-forms";
import { LogoutButton } from "@/app/components/logout-button";
import { logoutText } from "@/app/server/logout-text";
import { getSession } from "@/app/server/session";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("account.mustChangeTitle") };

/**
 * Buộc đổi mật khẩu tạm: trang DUY NHẤT không gọi requireSession (hàm đó chuyển về đây). Đổi xong → hết cờ → về Hôm nay.
 * Đăng xuất xoá mọi dữ liệu trên thiết bị (Clear-Site-Data) kể cả lượt chấm công chưa gửi, mà còn mật khẩu tạm thì /api/app/sync
 * trả 403 nên không đồng bộ trước được như ở trang Cá nhân → luôn hỏi trước khi xoá; muốn gửi thì đổi mật khẩu trước.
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
      <LogoutButton
        text={{
          ...logoutText(),
          sync: undefined,
          discard: {
            title: t("account.logoutTitle"),
            consequence: t("account.logoutConsequence"),
            confirmLabel: t("account.logoutConfirm"),
            cancelLabel: t("account.logoutCancel"),
          },
        }}
      />
    </>
  );
}
