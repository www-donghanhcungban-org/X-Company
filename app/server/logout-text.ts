import type { LogoutText } from "@/app/components/logout-button";
import { t } from "@/lib/i18n";

/** Chữ của nút Đăng xuất, dịch ở server (FE-PERF-004). Chỗ `{count}`, `{reason}` giữ nguyên để client điền. */
export function logoutText(): LogoutText {
  return {
    button: t("logout.button"),
    cancelled: t("logout.cancelled"),
    failed: t("logout.failed", { reason: "{reason}" }),
    discard: {
      title: t("logout.discardTitle"),
      consequence: t("logout.discardConsequence"),
      confirmLabel: t("logout.discardConfirm"),
      cancelLabel: t("logout.discardCancel"),
    },
    sync: {
      title: t("logout.syncTitle"),
      consequence: t("logout.syncConsequence"),
      confirmLabel: t("logout.syncConfirm"),
      cancelLabel: t("logout.syncCancel"),
      pending: t("logout.pendingObject", { count: "{count}" }),
      draft: t("logout.draftObject"),
    },
  };
}
