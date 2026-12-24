import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CreateUserForm } from "@/app/components/account-forms";
import { ApiForm, KeepRevealed } from "@/app/components/api-form";
import { DataTable, EmptyState, Field, StatusBadge } from "@/app/components/ui";
import { isUuid } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { addDays } from "@/lib/attendance/compute";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { EMPTY, formatDate, formatNumber } from "@/lib/i18n/format";
import { handoverOf, TERMINATE_BACKDATE_DAYS, type HandoverKind } from "@/lib/identity/offboarding";
import { localDate } from "@/lib/nen/time";
import { departmentOptions, getEmployee } from "@/lib/org/directory";
import { PlacementFields } from "../placement-fields";

export const metadata: Metadata = { title: t("employee.detail") };

/** Loại việc → tên nhóm và cách xử lý (docs/specs/SPEC-identity-org.md, mục Nghỉ việc). */
const HANDOVER: Record<HandoverKind, { title: string; rule: string }> = {
  tasks: { title: t("employee.handoverKind.tasks"), rule: t("employee.handoverRule.tasks") },
  reviews: { title: t("employee.handoverKind.reviews"), rule: t("employee.handoverRule.reviews") },
  projects: { title: t("employee.handoverKind.projects"), rule: t("employee.handoverRule.projects") },
  reports: { title: t("employee.handoverKind.reports"), rule: t("employee.handoverRule.reports") },
  requests: { title: t("employee.handoverKind.requests"), rule: t("employee.handoverRule.requests") },
  leaves: { title: t("employee.handoverKind.leaves"), rule: t("employee.handoverRule.leaves") },
  overtime: { title: t("employee.handoverKind.overtime"), rule: t("employee.handoverRule.overtime") },
  shifts: { title: t("employee.handoverKind.shifts"), rule: t("employee.handoverRule.shifts") },
  inquiries: { title: t("employee.handoverKind.inquiries"), rule: t("employee.handoverRule.inquiries") },
  routes: { title: t("employee.handoverKind.routes"), rule: t("employee.handoverRule.routes") },
  collaborations: {
    title: t("employee.handoverKind.collaborations"),
    rule: t("employee.handoverRule.collaborations"),
  },
};

export default async function EmployeePage({ params }: { params: Promise<{ id: string }> }) {
  const { actor } = await requirePageAccess("employee.manage");
  const { id } = await params;
  const db = getPool();
  const e = isUuid(id) ? await getEmployee(db, actor, id) : null;
  if (!e) notFound();
  const departments = await departmentOptions(db, actor, "employee.manage");
  const open = e.history.find((h) => h.valid_to === null);
  const previous = e.history.find((h) => open !== undefined && h.valid_to === open.valid_from);
  const cancellable = open !== undefined && previous !== undefined && open.valid_from > localDate(new Date());
  const handover = await handoverOf(db, actor, e);
  const earliest = addDays(localDate(new Date()), -TERMINATE_BACKDATE_DAYS);
  const planned = e.terminatedOn !== null && !e.offboarded && e.terminatedOn > localDate(new Date());
  const self = e.id === actor.employeeId;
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
              {planned
                ? t("employee.terminatePlanned", { date: formatDate(e.terminatedOn) })
                : t("employee.terminatedLine", { date: formatDate(e.terminatedOn) })}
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
      {cancellable && (
        <section className="card">
          <p>{t("employee.cancelAssignmentIntro", { date: formatDate(open.valid_from) })}</p>
          <ApiForm
            action={`/api/app/org/employees/${e.id}/assignments/cancel`}
            submit={t("employee.cancelAssignment")}
            success={t("employee.cancelAssignmentDone")}
            values={{ current_id: open.id }}
            plain
            confirm={{
              title: t("employee.cancelAssignment"),
              object: t("employee.cancelAssignmentObject", {
                department: open.department_name,
                date: formatDate(open.valid_from),
              }),
              consequence: t("employee.cancelAssignmentConsequence"),
              confirmLabel: t("employee.cancelAssignment"),
              cancelLabel: t("employee.cancelAssignmentKeep"),
              reasonLabel: t("employee.reason"),
              reasonField: "reason",
            }}
          />
        </section>
      )}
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
      <section className="card row-actions">
        <h2 id="nghi-viec">{t("employee.terminate")}</h2>
        {e.terminatedOn === null && !self && !e.anonymized && (
          <>
            <p className="muted">{t("employee.terminateIntro")}</p>
            <ApiForm
              action={`/api/app/org/employees/${e.id}/terminate`}
              submit={t("employee.terminate")}
              success={t("employee.terminateDone")}
              values={{ version: e.version }}
              version={e.version}
              labelledBy="nghi-viec"
              plain
              confirm={{
                title: t("employee.terminateTitle"),
                object: t("employee.terminateObject", { code: e.code, name: e.fullName }),
                dateField: "terminated_on",
                consequence: t("employee.terminateConsequence"),
                confirmLabel: t("employee.terminate"),
              }}
            >
              <Field
                name="terminated_on"
                label={t("employee.terminateDate")}
                hint={t("employee.terminateDateHint", { days: TERMINATE_BACKDATE_DAYS })}
                type="date"
                min={e.hiredOn !== null && e.hiredOn > earliest ? e.hiredOn : earliest}
                required
              />
              <Field
                name="reason"
                label={t("employee.reason")}
                hint={t("employee.reasonHint")}
                rows={2}
                maxLength={500}
                required
              />
            </ApiForm>
          </>
        )}
        {planned && !self && (
          <ApiForm
            action={`/api/app/org/employees/${e.id}/cancel-termination`}
            submit={t("employee.cancelTermination")}
            success={t("employee.cancelTerminationDone")}
            values={{ version: e.version }}
            plain
            confirm={{
              title: t("employee.cancelTermination"),
              object: `${e.code} · ${e.fullName}`,
              consequence: t("employee.cancelTerminationConsequence"),
              confirmLabel: t("employee.cancelTermination"),
              reasonLabel: t("employee.reason"),
              reasonField: "reason",
            }}
          />
        )}
        <h3>{t("employee.handover")}</h3>
        {handover.length === 0 ? (
          <EmptyState>{t("employee.handoverEmpty")}</EmptyState>
        ) : (
          <ul className="list">
            {handover.map((g) => (
              <li key={g.kind}>
                <details>
                  <summary>
                    {t("employee.handoverGroup", {
                      title: HANDOVER[g.kind].title,
                      count: formatNumber(g.total),
                    })}
                  </summary>
                  <ul>
                    {g.items.map((label, i) => (
                      <li key={i}>{label}</li>
                    ))}
                  </ul>
                  {g.total - g.hidden > g.items.length && (
                    <p>
                      {t("employee.handoverMore", {
                        count: formatNumber(g.total - g.hidden - g.items.length),
                      })}
                    </p>
                  )}
                  {g.hidden > 0 && <p>{t("employee.handoverHidden", { count: formatNumber(g.hidden) })}</p>}
                </details>
                <p className="muted">{HANDOVER[g.kind].rule}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
      <KeepRevealed key={e.id}>
        {!e.user && e.terminatedOn === null && (
          <CreateUserForm employee={{ code: e.code, name: e.fullName, email: e.workEmail }} />
        )}
      </KeepRevealed>
    </>
  );
}
