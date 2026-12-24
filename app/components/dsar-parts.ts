// Câu hậu quả trong hộp thoại "Hoàn tất" của yêu cầu quyền dữ liệu: theo cả loại yêu cầu và chủ thể, vì cùng một loại có tác dụng
// khác nhau. Nhân viên: `processing_restriction` chỉ chặn thu vị trí (lib/attendance/events.ts); liên hệ, ứng viên: khoá cả hồ sơ.
import { t } from "@/lib/i18n";
import type { RequestKind, RequestRow } from "@/lib/privacy";

export function completeConsequence(kind: RequestKind, subject: RequestRow["subject_type"]): string {
  switch (kind) {
    case "access":
    case "export":
      return t("dsar.effect.access");
    case "rectify":
      return subject === "employee" ? t("dsar.effect.rectify") : t("dsar.effect.rectifyPublic");
    case "restrict":
    case "object":
      return subject === "employee" ? t("dsar.effect.restrictEmployee") : t("dsar.effect.restrict");
    case "withdraw_consent":
      return t("dsar.effect.withdraw_consent");
    case "delete":
      return t("dsar.effect.delete");
  }
}

const FIELD_LABEL: Readonly<Record<string, string>> = {
  name: t("dsar.rectify.field.name"),
  full_name: t("dsar.rectify.field.name"),
  email: t("dsar.rectify.field.email"),
  work_email: t("dsar.rectify.field.work_email"),
  phone: t("dsar.rectify.field.phone"),
  message: t("dsar.rectify.field.message"),
  cover_letter: t("dsar.rectify.field.cover_letter"),
  hired_on: t("dsar.rectify.field.hired_on"),
};

/** Kết quả yêu cầu chỉnh sửa: tên các trường đã sửa (không giá trị), hoặc nói rõ chưa ghi nhận trường nào. */
export function correctedLabel(result: unknown): string {
  const list = (result as { corrected_fields?: unknown } | null)?.corrected_fields;
  const names = Array.isArray(list) ? list.map((f) => FIELD_LABEL[String(f)] ?? String(f)) : [];
  return names.length === 0 ? t("dsar.rectify.none") : t("dsar.rectify.done", { fields: names.join(", ") });
}
