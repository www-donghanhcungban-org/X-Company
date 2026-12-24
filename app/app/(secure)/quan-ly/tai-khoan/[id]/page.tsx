import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ReauthFields } from "@/app/components/account-forms";
import { ApiForm, KeepRevealed } from "@/app/components/api-form";
import { DataTable, Field, StatusBadge } from "@/app/components/ui";
import { ROLE_LABEL, SCOPE_LABEL, scopeText } from "@/app/server/admin-labels";
import { isUuid } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { can, ROLES } from "@/lib/authz";
import { outdatedGrants } from "@/lib/authz/grants";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { EMPTY, formatDate, formatDateTime } from "@/lib/i18n/format";
import { getUser, grantScopeOptions } from "@/lib/identity/users";

export const metadata: Metadata = { title: t("account.detail") };

export default async function AccountPage({ params }: { params: Promise<{ id: string }> }) {
  const { actor } = await requirePageAccess("account.manage");
  const { id } = await params;
  const db = getPool();
  const u = isUuid(id) ? await getUser(db, actor, id) : null;
  if (!u) notFound();
  const access = can(actor, "access.manage", { companyId: actor.companyId });
  const scopes = await grantScopeOptions(db, actor);
  // Vai trò còn gắn nơi làm việc trước (điều chuyển): chỉ người cấp vai trò mới xử lý được nên chỉ họ thấy.
  const outdated = new Map(
    access && u.employee
      ? (await outdatedGrants(db, actor.companyId, u.employee.id)).map((g) => [g.id, g.since] as const)
      : [],
  );
  const now = new Date();
  return (
    <>
      <p>
        <Link href="/app/quan-ly/tai-khoan">{t("account.back")}</Link>
      </p>
      <h1>{u.displayName}</h1>
      <section className="card">
        <p>{t("account.emailLine", { email: u.email })}</p>
        <p>{t("account.employeeLine", { code: u.employee?.code ?? EMPTY })}</p>
        <p>
          {u.disabled ? (
            <StatusBadge tone="err">{t("account.status.disabled")}</StatusBadge>
          ) : u.mustChangePassword ? (
            <StatusBadge tone="warn">{t("account.status.pending")}</StatusBadge>
          ) : (
            <StatusBadge tone="ok">{t("account.status.active")}</StatusBadge>
          )}
        </p>
      </section>

      <h2>{t("account.roles")}</h2>
      <DataTable
        caption={t("account.roles")}
        head={[
          t("account.role"),
          t("account.scopeHead"),
          t("account.validTo"),
          ...(access ? [t("account.actions")] : []),
        ]}
        empty={t("account.noRoles")}
      >
        {u.grants.map((g) => {
          const since = outdated.get(g.id);
          return (
            <tr key={g.id}>
              <td>{ROLE_LABEL[g.role]}</td>
              <td>
                {scopeText(g.scope_type, g.scope_name)}
                {since && (
                  <>
                    <br />
                    <StatusBadge tone="warn">
                      {t("account.outdated", { date: formatDate(since) })}
                    </StatusBadge>
                  </>
                )}
              </td>
              <td>{formatDateTime(g.valid_to)}</td>
              {access && (
                <td>
                  {since && since > now && since > g.valid_from && (
                    <ApiForm
                      action={`/api/app/grants/${g.id}/end`}
                      submit={t("account.endGrant", { date: formatDate(since) })}
                      success={t("account.endGrantDone")}
                      values={{ valid_to: since.toISOString() }}
                      plain
                      confirm={{
                        title: t("account.endGrantTitle"),
                        object: t("account.revokeObject", { role: ROLE_LABEL[g.role], name: u.displayName }),
                        consequence: t("account.endGrantConsequence", { date: formatDate(since) }),
                        confirmLabel: t("account.endGrant", { date: formatDate(since) }),
                        cancelLabel: t("account.keep"),
                        reasonLabel: t("account.reason"),
                        reasonField: "reason",
                      }}
                    />
                  )}
                  <ApiForm
                    action={`/api/app/grants/${g.id}/revoke`}
                    submit={t("account.revoke")}
                    success={t("account.revoked")}
                    plain
                    confirm={{
                      title: t("account.revokeTitle"),
                      object: t("account.revokeObject", { role: ROLE_LABEL[g.role], name: u.displayName }),
                      consequence: t("account.revokeConsequence"),
                      confirmLabel: t("account.revokeConfirm"),
                      cancelLabel: t("account.keep"),
                      reasonLabel: t("account.reason"),
                      reasonField: "reason",
                    }}
                  />
                </td>
              )}
            </tr>
          );
        })}
      </DataTable>

      {access && !u.disabled && (
        <section className="card">
          <h2 id="cap-vai-tro">{t("account.grant")}</h2>
          {u.mustChangePassword && <p className="muted">{t("account.grantPending")}</p>}
          <ApiForm
            action="/api/app/grants"
            submit={t("account.grant")}
            success={t("account.granted")}
            values={{ user_id: u.id }}
            labelledBy="cap-vai-tro"
            reset
          >
            <Field
              name="role"
              label={t("account.role")}
              required
              options={[
                { value: "", label: t("org.choose") },
                ...ROLES.map((r) => ({ value: r, label: ROLE_LABEL[r] })),
              ]}
            />
            <Field
              name="scope"
              label={t("account.scopeHead")}
              hint={t("account.scopeHint")}
              required
              options={[
                { value: "", label: t("org.choose") },
                { value: "self", label: SCOPE_LABEL.self },
                { value: "company", label: SCOPE_LABEL.company },
                ...scopes.map((s) => ({ value: s.value, label: scopeText(s.kind, s.name) })),
              ]}
            />
            <Field
              name="valid_to"
              label={t("account.validTo")}
              hint={t("account.validToHint")}
              type="datetime-local"
            />
          </ApiForm>
        </section>
      )}

      <KeepRevealed key={u.id}>
        {u.canReset && (
          <section className="card">
            <h2 id="dat-lai">{t("account.resetPassword")}</h2>
            <p className="muted">{t("account.resetIntro")}</p>
            <ApiForm
              action={`/api/app/users/${u.id}/reset-password`}
              submit={t("account.resetPassword")}
              success={t("account.resetDone")}
              reveal="temporary_password"
              labelledBy="dat-lai"
              reset
            >
              <ReauthFields />
            </ApiForm>
          </section>
        )}
      </KeepRevealed>

      {u.canDisable && (
        <section className="card">
          <h2>{t("account.disable")}</h2>
          <p className="muted">{t("account.disableIntro")}</p>
          <ApiForm
            action={`/api/app/users/${u.id}/disable`}
            submit={t("account.disable")}
            success={t("account.disabled")}
            plain
            confirm={{
              title: t("account.disableTitle"),
              object: u.displayName,
              consequence: t("account.disableConsequence"),
              confirmLabel: t("account.disable"),
              cancelLabel: t("account.keep"),
              reasonLabel: t("account.reason"),
              reasonField: "reason",
            }}
          />
        </section>
      )}
    </>
  );
}
