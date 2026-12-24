import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { DataTable, Field, Pager } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { canManagePeriods } from "@/lib/attendance/period-view";
import { locationProofSchedule } from "@/lib/attendance/policy";
import { canShowQr, displayWorksites } from "@/lib/attendance/qr-display";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { EMPTY, formatDateTime } from "@/lib/i18n/format";
import { localDate } from "@/lib/nen/time";

export const metadata: Metadata = { title: t("qr.title") };
const BASE = "/app/quan-ly/diem-qr";
const state = (on: boolean) => (on ? t("qr.proofOn") : t("qr.proofOff"));

/** HR đặt yêu cầu bằng chứng vị trí (cờ chính sách có ngày hiệu lực, mặc định tắt). */
async function LocationProof({ companyId }: { companyId: string }) {
  const p = await locationProofSchedule(getPool(), companyId);
  const today = localDate(new Date());
  return (
    <section className="card" aria-labelledby="bang-chung">
      <h2 id="bang-chung">{t("qr.proofHeading")}</h2>
      <p>{t("qr.proofIntro")}</p>
      <ul>
        <li>{t("qr.proofNow", { state: state(p.current) })}</li>
        {p.upcoming.map((u) => (
          <li key={u.valid_from.toISOString()}>
            {t("qr.proofNext", { time: formatDateTime(u.valid_from), state: state(u.required) })}
          </li>
        ))}
      </ul>
      <ApiForm
        action="/api/app/attendance/location-proof"
        submit={t("qr.proofSave")}
        success={t("qr.proofSaved")}
        note="carried_note"
        labelledBy="bang-chung"
      >
        <Field
          name="require"
          label={t("qr.proofChange")}
          kind="bool"
          options={[
            { value: "true", label: t("qr.proofTurnOn") },
            { value: "false", label: t("qr.proofTurnOff") },
          ]}
          defaultValue={String(!p.current)}
        />
        <Field
          name="effective_on"
          label={t("qr.proofFrom")}
          hint={t("qr.proofFromHint")}
          type="date"
          min={today}
          required
        />
      </ApiForm>
    </section>
  );
}

export default async function QrListPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess(canShowQr);
  const params = await searchParams;
  const page = await displayWorksites(getPool(), actor, { limit: 20, offset: offsetOf(params.offset) });
  return (
    <>
      <h1>{t("qr.title")}</h1>
      <p className="muted">{t("qr.intro")}</p>
      <DataTable caption={t("qr.title")} head={[t("qr.worksite"), t("qr.branch")]} empty={t("qr.empty")}>
        {page.items.map((w) => (
          <tr key={w.id}>
            <td>
              <Link className="module-link" href={`${BASE}/${w.id}`} prefetch={false}>
                {t("qr.open", { name: w.name })}
              </Link>
            </td>
            <td>{w.branch_name ?? EMPTY}</td>
          </tr>
        ))}
      </DataTable>
      <Pager base={BASE} params={params} page={page} />
      {canManagePeriods(actor) && <LocationProof companyId={actor.companyId} />}
    </>
  );
}
