import type { Metadata } from "next";
import Link from "next/link";
import { CreateUserForm } from "@/app/components/account-forms";
import { DataTable, Pager, StatusBadge } from "@/app/components/ui";
import { ROLE_LABEL } from "@/app/server/admin-labels";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { EMPTY } from "@/lib/i18n/format";
import { listUsers } from "@/lib/identity/users";

export const metadata: Metadata = { title: t("account.title") };

export default async function AccountsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess("account.manage");
  const params = await searchParams;
  const page = await listUsers(getPool(), actor, { limit: 50, offset: offsetOf(params.offset) });
  return (
    <>
      <h1>{t("account.title")}</h1>
      <DataTable
        caption={t("account.title")}
        head={[t("account.displayName"), t("account.email"), t("account.roles"), t("account.statusHead")]}
        empty={t("account.empty")}
      >
        {page.items.map((u) => (
          <tr key={u.id}>
            <td>
              <Link href={`/app/quan-ly/tai-khoan/${u.id}`}>{u.display_name}</Link>
            </td>
            <td>{u.email}</td>
            <td>{u.roles.length === 0 ? EMPTY : u.roles.map((r) => ROLE_LABEL[r]).join(", ")}</td>
            <td>
              {u.disabled ? (
                <StatusBadge tone="err">{t("account.status.disabled")}</StatusBadge>
              ) : u.must_change_password ? (
                <StatusBadge tone="warn">{t("account.status.pending")}</StatusBadge>
              ) : (
                <StatusBadge tone="ok">{t("account.status.active")}</StatusBadge>
              )}
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager base="/app/quan-ly/tai-khoan" params={params} page={page} />
      <CreateUserForm />
    </>
  );
}
