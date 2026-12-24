import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { EmptyState, Field } from "@/app/components/ui";
import { requireSession } from "@/app/server/session";
import { otPolicyAt } from "@/lib/attendance/ot-policy";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatNumber } from "@/lib/i18n/format";
import { localDate } from "@/lib/nen/time";

export const metadata: Metadata = { title: t("otException.title") };

/** Đơn làm thêm vượt hạn mức kèm căn cứ (S-AT-57). Server component: ô căn cứ không vào JS của biểu mẫu làm thêm thường. */
export default async function OtExceptionPage() {
  const { actor } = await requireSession();
  const limits = await otPolicyAt(getPool(), actor.companyId, localDate(new Date()));
  return (
    <>
      <h1 id="vuot">{t("otException.title")}</h1>
      <p>{t("otException.intro")}</p>
      <p>
        {t("otException.limits", {
          day: formatNumber(limits.maxOtDay),
          total: formatNumber(limits.maxTotalDay),
          month: formatNumber(limits.maxMonth),
          year: formatNumber(limits.maxYear),
        })}
      </p>
      {actor.employeeId ? (
        <ApiForm
          action="/api/app/ot-requests"
          submit={t("otException.submit")}
          success={t("otException.sent")}
          labelledBy="vuot"
          reset
        >
          <Field name="business_date" label={t("otException.date")} type="date" required />
          <Field name="minutes" label={t("otException.minutes")} type="number" min={1} max={720} required />
          <Field name="reason" label={t("otException.reason")} rows={2} maxLength={1000} required />
          <Field
            name="exception_basis"
            label={t("otException.basis")}
            hint={t("otException.basisHint")}
            rows={3}
            maxLength={1000}
            required
          />
          <Field name="consent" label={t("otException.consent")} type="checkbox" required />
        </ApiForm>
      ) : (
        <EmptyState>{t("otException.noEmployee")}</EmptyState>
      )}
      <p>
        <Link href="/app/don-cua-toi">{t("otException.back")}</Link>
      </p>
    </>
  );
}
