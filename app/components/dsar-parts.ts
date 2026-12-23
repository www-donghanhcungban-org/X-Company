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
