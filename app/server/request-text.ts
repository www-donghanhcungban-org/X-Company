import type { RequestText } from "@/app/components/request-forms";
import { t } from "@/lib/i18n";

/** Chữ của ba biểu mẫu đơn, dịch ở server (FE-PERF-004). Chỗ `{label}` giữ nguyên để client điền. */
export function requestText(): RequestText {
  return {
    required: t("requests.required", { label: "{label}" }),
    sent: t("requests.sent"),
    maybeSent: t("requests.maybeSent"),
    date: t("requests.date"),
    reason: t("requests.reason"),
    leave: {
      heading: t("requests.leave.heading"),
      submit: t("requests.leave.submit"),
      type: t("requests.leave.type"),
      endDate: t("requests.leave.endDate"),
      from: t("requests.leave.from"),
      to: t("requests.leave.to"),
      minutes: t("requests.leave.minutes"),
    },
    ot: {
      heading: t("requests.ot.heading"),
      submit: t("requests.ot.submit"),
      minutes: t("requests.ot.minutes"),
      consent: t("requests.ot.consent"),
    },
    adj: {
      heading: t("requests.adjustment.heading"),
      submit: t("requests.adjustment.submit"),
      kind: t("requests.adjustment.kind"),
      time: t("requests.adjustment.time"),
    },
  };
}
