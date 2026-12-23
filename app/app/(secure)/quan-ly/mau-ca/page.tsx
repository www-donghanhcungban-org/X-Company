import type { Metadata } from "next";
import { ApiForm } from "@/app/components/api-form";
import { EmptyState, Field, Pager, StatusBadge } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { shiftHours } from "@/app/server/week";
import { listShiftTemplates, type ShiftTemplate } from "@/lib/attendance/shifts";
import { can } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatNumber } from "@/lib/i18n/format";

export const metadata: Metadata = { title: t("shiftTemplates.title") };

function Timing({ v }: { v?: ShiftTemplate }) {
  return (
    <>
      <Field
        name="start_time"
        label={t("shiftTemplates.start")}
        type="time"
        defaultValue={v?.startTime ?? "08:00"}
        required
      />
      <Field
        name="end_time"
        label={t("shiftTemplates.end")}
        hint={t("shiftTemplates.endHint")}
        type="time"
        defaultValue={v?.endTime ?? "17:00"}
        required
      />
      <Field
        name="break_minutes"
        label={t("shiftTemplates.break")}
        type="number"
        min={0}
        max={480}
        defaultValue={v?.breakMinutes ?? 60}
        required
      />
      <Field
        name="early_grace_minutes"
        label={t("shiftTemplates.early")}
        type="number"
        min={0}
        max={720}
        defaultValue={v?.earlyGraceMinutes ?? 60}
        required
      />
      <Field
        name="late_grace_minutes"
        label={t("shiftTemplates.late")}
        type="number"
        min={0}
        max={720}
        defaultValue={v?.lateGraceMinutes ?? 240}
        required
      />
    </>
  );
}

export default async function ShiftTemplatesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess((a) => can(a, "shift.manage", { companyId: a.companyId }));
  const params = await searchParams;
  const page = await listShiftTemplates(getPool(), actor, { limit: 20, offset: offsetOf(params.offset) });
  return (
    <>
      <h1>{t("shiftTemplates.title")}</h1>
      {page.items.length === 0 ? (
        <EmptyState>{t("shiftTemplates.empty")}</EmptyState>
      ) : (
        <ul className="list" aria-label={t("shiftTemplates.listLabel")}>
          {page.items.map((s) => (
            <li key={s.id}>
              <strong>{s.name}</strong> <span className="muted">{s.code}</span>{" "}
              <StatusBadge tone={s.active ? "ok" : "warn"}>
                {s.active ? t("shiftTemplates.active") : t("shiftTemplates.inactive")}
              </StatusBadge>
              <br />
              {t("shiftTemplates.summary", {
                hours: shiftHours(s.startTime, s.endTime),
                break: formatNumber(s.breakMinutes),
              })}
              <details>
                <summary>{t("shiftTemplates.edit", { name: s.name })}</summary>
                {s.inUse && <p className="muted">{t("shiftTemplates.inUseHint")}</p>}
                <ApiForm
                  action={["/api/app/attendance/shift-templates", s.id].join("/")}
                  submit={t("shiftTemplates.save")}
                  success={t("shiftTemplates.saved")}
                  values={{ version: s.version }}
                >
                  <Field
                    name="name"
                    label={t("shiftTemplates.name")}
                    defaultValue={s.name}
                    maxLength={100}
                    required
                  />
                  {!s.inUse && <Timing v={s} />}
                  <Field
                    name="active"
                    label={t("shiftTemplates.activeField")}
                    type="checkbox"
                    defaultChecked={s.active}
                  />
                </ApiForm>
              </details>
            </li>
          ))}
        </ul>
      )}
      <Pager base="/app/quan-ly/mau-ca" params={params} page={page} />
      <h2 id="tao">{t("shiftTemplates.create")}</h2>
      <ApiForm
        action="/api/app/attendance/shift-templates"
        submit={t("shiftTemplates.create")}
        success={t("shiftTemplates.created")}
        labelledBy="tao"
        reset
      >
        <Field
          name="code"
          label={t("shiftTemplates.code")}
          hint={t("shiftTemplates.codeHint")}
          maxLength={20}
          required
        />
        <Field name="name" label={t("shiftTemplates.name")} maxLength={100} required />
        <Timing />
      </ApiForm>
    </>
  );
}
