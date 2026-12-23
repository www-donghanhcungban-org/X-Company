import { t } from "@/lib/i18n";

/** 404 trong khu nội bộ: giữ khung và menu; dùng cả khi không có quyền xem trang (requirePageAccess). */
export default function SecureNotFound() {
  return (
    <section>
      <h1>{t("manage.noAccess.title")}</h1>
      <p>{t("manage.noAccess.body")}</p>
      {/* <a> thường, không next/link: điều hướng đầy đủ, không thêm chunk client (như app/not-found.tsx). */}
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- lý do ở dòng trên */}
      <a className="btn" href="/app/today">
        {t("manage.noAccess.home")}
      </a>
    </section>
  );
}
