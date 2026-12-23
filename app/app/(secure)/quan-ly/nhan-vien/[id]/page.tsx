import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CreateUserForm } from "@/app/components/account-forms";
import { ApiForm, KeepRevealed } from "@/app/components/api-form";
import { DataTable, Field, StatusBadge } from "@/app/components/ui";
import { isUuid } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { EMPTY, formatDate } from "@/lib/i18n/format";
import { departmentOptions, getEmployee } from "@/lib/org/directory";
import { PlacementFields } from "../placement-fields";

export const metadata: Metadata = { title: t("employee.detail") };

export default async function EmployeePage({ params }: { params: Promise<{ id: string }> }) {
  const { actor } = await requirePageAccess("employee.manage");
  const { id } = await params;
  const db = getPool();
  const e = isUuid(id) ? await getEmployee(db, actor, id) : null;
  if (!e) notFound();
  const departments = await departmentOptions(db, actor, "employee.manage");
  const open = e.history.find((h) => h.valid_to === null);
  return (
    <>
      <p>
        <Link href="/app/quan-ly/nhan-vien">{t("employee.back")}</Link>
      </p>
      <h1>{e.fullName}</h1>
      <section className="card">
        <p>{t("employee.codeLine", { code: e.code })}</p>
        <p>{t("employee.emailLine", { email: e.workEmail ?? EMPTY })}</p>
        <p>{t("employee.phoneLine", { phone: e.phone ?? EMPTY })}</p>
        <p>{t("employee.hiredLine", { date: formatDate(e.hiredOn) })}</p>
        {e.terminatedOn !== null && (
          <p>
            <StatusBadge tone="warn">
              {t("employee.terminatedLine", { date: formatDate(e.terminatedOn) })}
            </StatusBadge>
          </p>
        )}
        {e.user && (
          <p>
            <Link href={`/app/quan-ly/tai-khoan/${e.user.id}`}>{t("employee.openAccount")}</Link>{" "}
            {e.user.disabled && <StatusBadge tone="err">{t("account.status.disabled")}</StatusBadge>}
          </p>
        )}
      </section>
      {!e.anonymized && (
        <section className="card">
          <h2 id="sua-ho-so">{t("employee.edit")}</h2>
          <p className="muted">{t("employee.editIntro")}</p>
          <ApiForm
            action={`/api/app/org/employees/${e.id}/update`}
            submit={t("employee.save")}
            success={t("employee.saved")}
            values={{ version: e.version }}
            version={e.version}
            labelledBy="sua-ho-so"
          >
            <Field
              name="full_name"
              label={t("employee.fullName")}
              required
              maxLength={200}
              defaultValue={e.fullName}
              autoComplete="off"
            />
            <Field
              name="work_email"
              label={t("employee.workEmail")}
              type="email"
              maxLength={254}
              defaultValue={e.workEmail ?? ""}
              autoComplete="off"
            />
            <Field
              name="phone"
              label={t("employee.phone")}
              type="tel"
              maxLength={30}
              defaultValue={e.phone ?? ""}
              autoComplete="off"
            />
            <Field
              name="hired_on"
              label={t("employee.hiredOn")}
              type="date"
              required={e.hiredOn !== null}
              defaultValue={e.hiredOn ?? ""}
            />
          </ApiForm>
        </section>
      )}
      <h2>{t("employee.history")}</h2>
      <DataTable
        caption={t("employee.history")}
        head={[
          t("employee.from"),
          t("employee.to"),
          t("employee.department"),
          t("employee.jobTitle"),
          t("employee.manager"),
        ]}
        empty={t("employee.noHistory")}
      >
        {e.history.map((h) => (
          <tr key={h.id}>
            <td>{formatDate(h.valid_from)}</td>
            <td>{h.valid_to === null ? t("employee.now") : formatDate(h.valid_to)}</td>
            <td>{h.department_name}</td>
            <td>{h.title ?? EMPTY}</td>
            <td>{h.manager_name ?? EMPTY}</td>
          </tr>
        ))}
      </DataTable>
      {departments.length > 0 && (
        <section className="card">
          <h2 id="phan-cong">{t("employee.assign")}</h2>
          <p className="muted">{t("employee.assignIntro")}</p>
          <ApiForm
            action={`/api/app/org/employees/${e.id}/assignments`}
            submit={t("employee.assign")}
            success={t("employee.assigned")}
            values={{ current_id: open?.id ?? null }}
            labelledBy="phan-cong"
          >
            <Field name="valid_from" label={t("employee.effectiveFrom")} type="date" required />
            <PlacementFields departments={departments} />
          </ApiForm>
        </section>
      )}
      <KeepRevealed key={e.id}>
        {!e.user && e.terminatedOn === null && (
          <CreateUserForm employee={{ code: e.code, name: e.fullName, email: e.workEmail }} />
        )}
      </KeepRevealed>
    </>
  );
}
