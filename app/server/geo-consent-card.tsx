import { ApiForm } from "@/app/components/api-form";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDateTime } from "@/lib/i18n/format";
import { consentText, getGeoConsent, PURPOSE_GEO_ATTENDANCE } from "@/lib/privacy/consent";

/** Đồng ý ghi vị trí khi chấm công: chính chủ cấp và rút (tự nguyện, không ô bắt buộc); hiện đúng văn bản được ghi làm bằng chứng. */
export async function GeoConsentCard({ employeeId }: { employeeId: string }) {
  const s = await getGeoConsent(getPool(), employeeId);
  const canGrant = !s.granted && s.enabled;
  // Cấp đi qua hộp hỏi: nút cấp hiện đúng chỗ nút rút, bấm hai lần không được tự cấp lại.
  const confirmGrant = {
    title: t("geoConsent.confirmTitle"),
    consequence: t("geoConsent.confirmConsequence"),
    confirmLabel: t("geoConsent.grant"),
  };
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
      {s.outdated && <p className="warn">{t("geoConsent.outdated")}</p>}
      {/* Một form cho cả hai chiều: câu "đã lưu" còn nguyên sau khi trang làm mới. */}
      <ApiForm
        action="/api/app/me/geo-consent"
        labelledBy="vi-tri"
        submit={s.granted ? t("geoConsent.withdraw") : canGrant ? t("geoConsent.grant") : undefined}
        success={t("geoConsent.saved")}
        values={{ consent: !s.granted, seen: s.revision }}
        version={s.revision}
        confirm={canGrant ? confirmGrant : undefined}
      />
      {/* Giữ form cả sau khi đồng ý lại, để câu "đã lưu" không mất theo nút. */}
      {s.granted && s.enabled && (
        <ApiForm
          action="/api/app/me/geo-consent"
          labelledBy="vi-tri"
          submit={s.outdated ? t("geoConsent.grant") : undefined}
          success={t("geoConsent.saved")}
          values={{ consent: true, seen: s.revision }}
          version={s.revision}
          confirm={confirmGrant}
        />
      )}
    </section>
  );
}
