// Trang chính sách dữ liệu MẶC ĐỊNH (day-du-7): hiện khi công ty chưa xuất bản bản riêng trong CMS. Chỉ mô tả việc phần mềm thật sự làm
// (biểu mẫu nào nhận gì, ai xem, thời hạn lấy từ cấu hình retention) và nói rõ là bản mặc định — không nêu pháp nhân chưa có.
import Link from "next/link";
import { t } from "@/lib/i18n";
import { formatNumber } from "@/lib/i18n/format";
import { CONSENT_NOTICE_VERSION } from "@/lib/inquiry";
import { retentionConfig } from "@/lib/worker/retention";

export function DefaultPrivacy() {
  const keep = retentionConfig();
  return (
    <article className="prose">
      <h1>{t("privacyDefault.title")}</h1>
      <p>{t("privacyDefault.notice")}</p>
      <h2>{t("privacyDefault.collect")}</h2>
      <ul>
        <li>{t("privacyDefault.collectInquiry")}</li>
        <li>{t("privacyDefault.collectApplication")}</li>
        <li>{t("privacyDefault.collectTech")}</li>
      </ul>
      <h2>{t("privacyDefault.purpose")}</h2>
      <p>{t("privacyDefault.purposeBody")}</p>
      <h2>{t("privacyDefault.access")}</h2>
      <p>{t("privacyDefault.accessBody")}</p>
      {keep.enabled && (
        <>
          <h2>{t("privacyDefault.keep")}</h2>
          <ul>
            <li>{t("privacyDefault.keepInquiry", { days: formatNumber(keep.inquiryDays) })}</li>
            <li>
              {t("privacyDefault.keepApplication", {
                decided: formatNumber(keep.applicationDecidedDays),
                pool: formatNumber(keep.talentPoolDays),
              })}
            </li>
          </ul>
        </>
      )}
      <h2>{t("privacyDefault.rights")}</h2>
      <p>{t("privacyDefault.rightsBody")}</p>
      <p>
        {t("privacyDefault.howTo")} <Link href="/lien-he">{t("site.nav.contact")}</Link>
      </p>
      <p className="muted">{t("privacyDefault.version", { version: CONSENT_NOTICE_VERSION })}</p>
    </article>
  );
}
