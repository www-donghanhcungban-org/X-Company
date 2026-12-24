import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ApiForm } from "@/app/components/api-form";
import { Field } from "@/app/components/ui";
import { canCompany } from "@/app/server/modules";
import { isUuid } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { getRectify } from "@/lib/privacy/rectify";

export const metadata: Metadata = { title: t("dsar.rectify.title") };

/** Sửa dữ liệu khách liên hệ/ứng viên của một yêu cầu chỉnh sửa đang mở; yêu cầu khác loại hoặc đã đóng → 404. */
export default async function RectifyPage({ params }: { params: Promise<{ id: string }> }) {
  const { actor } = await requirePageAccess((a) => canCompany(a, "privacy.manage"));
  const { id } = await params;
  const s = isUuid(id) ? await getRectify(getPool(), actor.companyId, id) : null;
  if (!s) notFound();
  const candidate = s.subjectType === "job_application";
  return (
    <>
      <p>
        <Link href="/app/quan-ly/quyen-du-lieu">{t("dsar.rectify.back")}</Link>
      </p>
      <h1 id="sua">{t("dsar.rectify.title")}</h1>
      <p>
        {candidate ? t("dsar.subject.job_application") : t("dsar.subject.inquiry")} {s.subjectRef}
      </p>
      {s.note && <p className="prewrap">{t("dsar.note", { note: s.note })}</p>}
      {s.anonymized ? (
        <p className="warn">{t("dsar.rectify.anonymized")}</p>
      ) : (
        <section className="card">
          <p className="muted">{t("dsar.rectify.intro")}</p>
          <ApiForm
            action={`/api/app/privacy/requests/${id}/rectify`}
            submit={t("dsar.rectify.save")}
            success={t("dsar.rectify.saved")}
            values={{ version: s.version }}
            labelledBy="sua"
          >
            <Field
              name="name"
              label={t("dsar.rectify.field.name")}
              required
              maxLength={120}
              defaultValue={s.name}
              autoComplete="off"
            />
            <Field
              name="email"
              label={t("dsar.rectify.field.email")}
              hint={candidate ? undefined : t("dsar.rectify.contactHint")}
              type="email"
              required={candidate}
              maxLength={254}
              defaultValue={s.email ?? ""}
              autoComplete="off"
            />
            <Field
              name="phone"
              label={t("dsar.rectify.field.phone")}
              type="tel"
              maxLength={20}
              defaultValue={s.phone ?? ""}
              autoComplete="off"
            />
            <Field
              name="text"
              label={candidate ? t("dsar.rectify.field.cover_letter") : t("dsar.rectify.field.message")}
              rows={8}
              required={!candidate}
              maxLength={s.textMax}
              defaultValue={s.text ?? ""}
            />
          </ApiForm>
        </section>
      )}
    </>
  );
}
