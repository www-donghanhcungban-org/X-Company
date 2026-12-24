import type { Metadata } from "next";
import { ROLE_LABEL } from "@/app/server/admin-labels";
import Link from "next/link";
import { requireSession } from "@/app/server/session";
import { t } from "@/lib/i18n";
import { EMPTY } from "@/lib/i18n/format";
import { OwnPasswordForm } from "@/app/components/account-forms";
import { DeleteAccountForm } from "@/app/components/delete-account-form";
import { LogoutButton } from "@/app/components/logout-button";
import { SyncStatus } from "@/app/components/sync-status";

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
      <SyncStatus />
      <LogoutButton />
      <OwnPasswordForm />
      {/* Xoá tài khoản tự phục vụ (T-121): chỉ tài khoản gắn nhân viên — server kiểm lại bằng account.delete_own. */}
      {s.actor.employeeId !== null && <DeleteAccountForm />}
    </>
  );
}
