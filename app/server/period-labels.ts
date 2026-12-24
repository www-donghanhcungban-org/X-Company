import type { MarkState } from "@/lib/attendance/confirmations";
import type { PeriodException, PeriodStatus } from "@/lib/attendance/period";
import { t } from "@/lib/i18n";

export const PERIOD_STATUS: Record<PeriodStatus, string> = {
  open: t("period.status.open"),
  employee_review: t("period.status.employee_review"),
  manager_confirmed: t("period.status.manager_confirmed"),
  hr_closed: t("period.status.hr_closed"),
  locked: t("period.status.locked"),
};
export const EXCEPTION_KIND: Record<PeriodException["kind"], string> = {
  MISSING_CHECKOUT: t("period.kind.MISSING_CHECKOUT"),
  MISSING_CHECKIN: t("period.kind.MISSING_CHECKIN"),
  NEEDS_REVIEW: t("period.kind.NEEDS_REVIEW"),
  PENDING_REQUEST: t("period.kind.PENDING_REQUEST"),
};
/** Tình trạng đối chiếu của nhân viên trong kỳ; màu luôn đi kèm chữ. */
export const REVIEW_STATE: Record<MarkState, { label: string; tone?: "ok" | "warn" | "err" }> = {
  none: { label: t("sheet.state.none") },
  confirmed: { label: t("sheet.state.confirmed"), tone: "ok" },
  disputed: { label: t("sheet.state.disputed"), tone: "err" },
  stale: { label: t("sheet.state.stale"), tone: "warn" },
};
