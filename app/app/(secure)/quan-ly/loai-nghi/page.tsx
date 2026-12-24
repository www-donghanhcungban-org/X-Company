import type { Metadata } from "next";
import { ApiForm } from "@/app/components/api-form";
import { EmptyState, Field, Pager, StatusBadge } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { listLeaveTypes, type LeaveType } from "@/lib/attendance/leave-admin";
import { can } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("leaveTypes.title") };

function Common({ v }: { v?: LeaveType }) {
  return (
    <>
      <Field name="name" label={t("leaveTypes.name")} defaultValue={v?.name} maxLength={100} required />
      <Field name="paid" label={t("leaveTypes.paid")} type="checkbox" defaultChecked={v?.paid ?? true} />
      <Field
        name="requires_balance"
        label={t("leaveTypes.requiresBalance")}
        type="checkbox"
        defaultChecked={v?.requiresBalance ?? true}
      />
    </>
  );
}

export default async function LeaveTypesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess((a) => can(a, "leave.type_manage", { companyId: a.companyId }));
  const params = await searchParams;
  const page = await listLeaveTypes(getPool(), actor.companyId, {
    limit: 20,
    offset: offsetOf(params.offset),
  });
  return (
    <>
      <h1>{t("leaveTypes.title")}</h1>
      {page.items.length === 0 ? (
        <EmptyState>{t("leaveTypes.empty")}</EmptyState>
      ) : (
        <ul className="list" aria-label={t("leaveTypes.listLabel")}>
          {page.items.map((x) => (
            <li key={x.id}>
              <strong>{x.name}</strong> <span className="muted">{x.code}</span>{" "}
              <StatusBadge tone={x.active ? "ok" : "warn"}>
                {x.active ? t("leaveTypes.active") : t("leaveTypes.inactive")}
              </StatusBadge>
              <br />
              {x.paid ? t("leaveTypes.paid") : t("leaveTypes.unpaid")},{" "}
              {x.requiresBalance ? t("leaveTypes.tracked") : t("leaveTypes.untracked")}
              <details>
                <summary>{t("leaveTypes.edit", { name: x.name })}</summary>
                <ApiForm
                  action={["/api/app/leave-types", x.id].join("/")}
                  submit={t("leaveTypes.save")}
                  success={t("leaveTypes.saved")}
                  values={{ version: x.version }}
                >
                  <Common v={x} />
                  <Field
                    name="active"
                    label={t("leaveTypes.activeField")}
                    type="checkbox"
                    defaultChecked={x.active}
                  />
                </ApiForm>
              </details>
            </li>
          ))}
        </ul>
      )}
      <Pager base="/app/quan-ly/loai-nghi" params={params} page={page} />
      <h2 id="tao">{t("leaveTypes.create")}</h2>
      <ApiForm
        action="/api/app/leave-types"
        submit={t("leaveTypes.create")}
        success={t("leaveTypes.created")}
        labelledBy="tao"
        reset
      >
        <Field
          name="code"
          label={t("leaveTypes.code")}
          hint={t("leaveTypes.codeHint")}
          maxLength={20}
          required
        />
        <Common />
      </ApiForm>
    </>
  );
}
