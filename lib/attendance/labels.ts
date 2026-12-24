// Nhãn tiếng Việt cho mã của chấm công, dùng cả ở trang server lẫn câu dựng trong lib/ (hộp duyệt, dashboard, phản hồi đồng bộ).
import { t } from "../i18n/index.ts";

/** Loại lần chấm (`in`…) → chữ. */
export const CLOCK_KIND_LABEL: Record<string, string> = {
  in: t("attendance.kind.in"),
  out: t("attendance.kind.out"),
  break_start: t("attendance.kind.break_start"),
  break_end: t("attendance.kind.break_end"),
};

const LABEL: Record<string, string> = {
  NO_LOCATION_PROOF: t("attendance.reason.NO_LOCATION_PROOF"),
  CLOCK_SKEW: t("attendance.reason.CLOCK_SKEW"),
  FUTURE_TIME: t("attendance.reason.FUTURE_TIME"),
  OFFLINE_TOO_OLD: t("attendance.reason.OFFLINE_TOO_OLD"),
  DUPLICATE_OPEN: t("attendance.reason.DUPLICATE_OPEN"),
  LATE_FOR_LOCKED_PERIOD: t("attendance.reason.LATE_FOR_LOCKED_PERIOD"),
  WORKSITE_MISMATCH: t("attendance.reason.WORKSITE_MISMATCH"),
  QR_WORKSITE_MISMATCH: t("attendance.reason.QR_WORKSITE_MISMATCH"),
  QR_EXPIRED: t("attendance.reason.QR_EXPIRED"),
  QR_OFFLINE: t("attendance.reason.QR_OFFLINE"),
};

/** Mã lý do cần xác minh (`A,B`) → câu tiếng Việt; mã lạ giữ nguyên để không giấu thông tin. */
export const reviewReasonText = (codes: string): string =>
  codes
    .split(",")
    .map((c) => LABEL[c] ?? c)
    .join(", ");
