import type { Metadata } from "next";
import { ROLE_LABEL } from "@/app/server/admin-labels";
import { GeoConsentCard } from "@/app/server/geo-consent-card";
import Link from "next/link";
import { logoutText } from "@/app/server/logout-text";
import { requireSession } from "@/app/server/session";
import { t } from "@/lib/i18n";
import { EMPTY } from "@/lib/i18n/format";
import { OwnPasswordForm } from "@/app/components/account-forms";
import { DeleteAccountForm } from "@/app/components/delete-account-form";
import { LogoutButton } from "@/app/components/logout-button";
import { SyncStatus } from "@/app/components/sync-status";
import { SELF_DELETE_CONFIRM } from "@/lib/privacy/self-delete.pure";

export const metadata: Metadata = { title: t("me.title") };

export default async function MePage() {
  const s = await requireSession();
  const roles = s.actor.grants.map((g) => ROLE_LABEL[g.role]).join(", ");
  return (
    <>
      <h1>{t("me.title")}</h1>
      <section className="card">
        <p>
          <strong>{s.displayName}</strong>
        </p>
        <p>{t("me.roles", { roles: roles === "" ? EMPTY : roles })}</p>
        {s.actor.employeeId !== null && (
          <p>
            <Link href="/app/bang-cong">{t("sheet.title")}</Link>
          </p>
        )}
        <p>
          <Link href="/app/cai-dat">{t("me.installLink")}</Link>
        </p>
      </section>
      {s.actor.employeeId !== null && <GeoConsentCard employeeId={s.actor.employeeId} />}
      <SyncStatus />
      <LogoutButton text={logoutText()} />
      <OwnPasswordForm />
      {/* Xoá tài khoản tự phục vụ (T-121): chỉ tài khoản gắn nhân viên — server kiểm lại bằng account.delete_own. */}
      {s.actor.employeeId !== null && (
        <DeleteAccountForm
          text={{
            heading: t("accountDelete.heading"),
            intro: t("accountDelete.intro"),
            password: t("accountDelete.password"),
            totp: t("accountDelete.totp"),
            confirmLabel: t("accountDelete.confirmLabel", { phrase: SELF_DELETE_CONFIRM }),
            submit: t("accountDelete.submit"),
            busy: t("accountDelete.busy"),
            passwordRequired: t("accountDelete.passwordRequired"),
            confirmMismatch: t("accountDelete.confirmMismatch"),
            cancelled: t("accountDelete.cancelled"),
          }}
          confirmText={{
            title: t("accountDelete.dialogTitle"),
            object: t("accountDelete.dialogObject"),
            consequence: t("accountDelete.dialogConsequence"),
            confirmLabel: t("accountDelete.dialogConfirm"),
            cancelLabel: t("accountDelete.dialogCancel"),
          }}
        />
      )}
    </>
  );
}
