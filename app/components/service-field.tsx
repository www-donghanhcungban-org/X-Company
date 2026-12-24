// Ô "Dịch vụ quan tâm" của biểu mẫu liên hệ (SPEC-website-cms). Dựng ở máy chủ rồi truyền làm con của ContactForm: không thêm JS.
import { t } from "@/lib/i18n";

/** Chỉ dịch vụ đang công khai. `selected` lấy từ ?dich-vu=: mã lạ thì để trống, không hiện lại cho khách. */
export function ServiceField({
  services,
  selected,
}: {
  services: readonly { slug: string; title: string }[];
  selected?: string | string[];
}) {
  if (services.length === 0) return null;
  const known = services.find((s) => s.slug === selected)?.slug ?? "";
  return (
    <p>
      <label htmlFor="contact-service">{t("site.contactService.label")}</label>
      <br />
      <select id="contact-service" name="service" defaultValue={known}>
        <option value="">{t("site.contactService.none")}</option>
        {services.map((s) => (
          <option key={s.slug} value={s.slug}>
            {s.title}
          </option>
        ))}
      </select>
    </p>
  );
}
