import { ApiForm } from "@/app/components/api-form";
import { Field } from "@/app/components/ui";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDateTime } from "@/lib/i18n/format";
import { consentText, getGeoConsent, PURPOSE_GEO_ATTENDANCE } from "@/lib/privacy/consent";

/** Đồng ý ghi vị trí khi chấm công: chính chủ cấp (ô không tích sẵn) và rút; hiện đúng văn bản được ghi làm bằng chứng. */
export async function GeoConsentCard({ employeeId }: { employeeId: string }) {
  const s = await getGeoConsent(getPool(), employeeId);
  const canGrant = !s.granted && s.enabled;
  return (
    <section className="card" aria-labelledby="vi-tri">
      <h2 id="vi-tri">{t("geoConsent.heading")}</h2>
      <p>{consentText(PURPOSE_GEO_ATTENDANCE)}</p>
      <p className="muted">
        {s.granted && s.since
          ? t("geoConsent.granted", { time: formatDateTime(s.since) })
          : t("geoConsent.notGranted")}
      </p>
      {!s.enabled && <p className="muted">{t("geoConsent.disabled")}</p>}
      {s.restricted && <p className="warn">{t("geoConsent.restricted")}</p>}
      {/* Một form cho cả hai chiều: câu "đã lưu" còn nguyên sau khi trang làm mới. */}
      <ApiForm
        action="/api/app/me/geo-consent"
        labelledBy="vi-tri"
        submit={s.granted ? t("geoConsent.withdraw") : canGrant ? t("geoConsent.grant") : undefined}
        success={t("geoConsent.saved")}
        values={s.granted ? { consent: false } : undefined}
        version={String(s.granted)}
      >
        {canGrant && <Field name="consent" label={t("geoConsent.agree")} type="checkbox" required />}
      </ApiForm>
    </section>
  );
}
