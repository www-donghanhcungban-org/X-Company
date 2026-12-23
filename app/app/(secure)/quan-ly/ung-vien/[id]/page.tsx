import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { APPLICATION_LABEL, Facts, isUuid } from "@/app/components/admin-parts";
import { ApiForm } from "@/app/components/api-form";
import { EmptyState, StatusBadge } from "@/app/components/ui";
import { canCompany } from "@/app/server/modules";
import { requirePageAccess } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDateTime } from "@/lib/i18n/format";
import { APPLICATION_TRANSITIONS, getApplication } from "@/lib/inquiry/inbox";

export const metadata: Metadata = { title: t("candidates.title") };

export default async function CandidatePage({ params }: { params: Promise<{ id: string }> }) {
  const { actor } = await requirePageAccess((a) => canCompany(a, "application.read"));
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const c = await getApplication(getPool(), actor.companyId, id);
  if (!c) notFound();
  const next = APPLICATION_TRANSITIONS[c.status];
  return (
    <>
      <p>
        <Link href="/app/quan-ly/ung-vien">{t("candidates.back")}</Link>
      </p>
      <h1>{c.code}</h1>
      <p>
        <StatusBadge>{APPLICATION_LABEL[c.status]}</StatusBadge>{" "}
        {c.suspected_spam && <StatusBadge tone="warn">{t("inbox.spam")}</StatusBadge>}
      </p>
      {c.anonymized_at ? (
        <p className="warn">{t("candidates.anonymized")}</p>
      ) : (
        c.blocked && <p className="warn">{t("candidates.blocked")}</p>
      )}
      <Facts
        items={[
          [t("candidates.who"), c.name],
          [t("inbox.email"), c.email],
          [t("inbox.phone"), c.phone],
          [t("candidates.job"), c.job_slug ?? t("candidates.noJob")],
          [t("candidates.receivedAt"), formatDateTime(c.created_at)],
        ]}
      />
      <h2>{t("candidates.letter")}</h2>
      {c.cover_letter ? (
        <p className="prewrap">{c.cover_letter}</p>
      ) : (
        <EmptyState>{t("candidates.noLetter")}</EmptyState>
      )}
      <h2>{t("candidates.files")}</h2>
      {c.files.length === 0 ? (
        <EmptyState>{t("candidates.noFiles")}</EmptyState>
      ) : (
        <ul className="list">
          {c.files.map((f, i) => (
            <li key={f.id}>
              <a className="btn" href={`/api/app/applications/${id}/files/${f.id}`} download>
                {t("candidates.download", { n: i + 1 })}
              </a>{" "}
              <span className="muted">{formatDateTime(f.created_at)}</span>
            </li>
          ))}
        </ul>
      )}
      {canCompany(actor, "application.manage") && !c.anonymized_at && !c.blocked && (
        <section className="card row-actions">
          <h2>{t("candidates.move")}</h2>
          {next.length === 0 && <EmptyState>{t("candidates.final")}</EmptyState>}
          {next.map((to) => (
            <ApiForm
              key={`${c.status}-${to}`}
              action={`/api/app/applications/${id}/status`}
              submit={t("candidates.moveTo", { status: APPLICATION_LABEL[to] })}
              success={t("candidates.moved")}
              values={{ from: c.status, to }}
              plain
              confirm={
                APPLICATION_TRANSITIONS[to].length > 0
                  ? undefined
                  : {
                      title: t("candidates.finalTitle"),
                      object: `${c.code}: ${APPLICATION_LABEL[to]}`,
                      consequence: t("candidates.finalConsequence"),
                      confirmLabel: t("candidates.moveTo", { status: APPLICATION_LABEL[to] }),
                    }
              }
            />
          ))}
        </section>
      )}
    </>
  );
}
