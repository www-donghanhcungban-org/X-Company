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
