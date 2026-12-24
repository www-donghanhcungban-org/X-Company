import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { isUuid } from "@/app/components/admin-parts";
import { ApiForm } from "@/app/components/api-form";
import { ContentFields, COVER_CHOICES, REVISION_LABEL, REVISION_TONE } from "@/app/components/cms-parts";
import { CoverImage } from "@/app/components/cover-image";
import { EmptyState, Field, StatusBadge } from "@/app/components/ui";
import { canCompany } from "@/app/server/modules";
import { requirePageAccess } from "@/app/server/session";
import { getAdminPage, getAdminRevision, lastReturnReason, revisionState } from "@/lib/cms/admin";
import { lintMarkdown, PREVIEW_MEDIA_PATH, renderPreview } from "@/lib/cms/markdown";
import { listMedia } from "@/lib/cms/media";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDateTime } from "@/lib/i18n/format";

export const metadata: Metadata = { title: t("content.title") };

export default async function RevisionPage({ params }: { params: Promise<{ id: string }> }) {
  const { actor } = await requirePageAccess((a) => canCompany(a, "cms.edit") || canCompany(a, "cms.approve"));
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const db = getPool();
  const rev = await getAdminRevision(db, actor.companyId, id);
  if (!rev) notFound();
  const mine = rev.authorUserId === actor.userId;
  const canApprove = canCompany(actor, "cms.approve");
  const now = new Date();
  const page = await getAdminPage(db, actor.companyId, rev.pageId, now);
  if (!page) notFound();
  const state = revisionState(rev, page, now);
  const scheduled = state === "scheduled";
  const returned = rev.status === "draft" ? await lastReturnReason(db, actor.companyId, id) : null;
  const media = await listMedia(db, actor.companyId, { limit: COVER_CHOICES, offset: 0 });
  const warnings = lintMarkdown(rev.bodyMarkdown);
  const heading = t("content.rev.heading", { title: rev.title, n: rev.version });
  const api = `/api/app/cms/revisions/${id}`;
  const values = { tag: rev.tag };
  return (
    <>
      <p>
        <Link href={`/app/quan-ly/noi-dung/${rev.pageId}`}>{t("content.rev.backToPage")}</Link>
      </p>
      <h1>{heading}</h1>
      <p>
        <StatusBadge tone={REVISION_TONE[state]}>{REVISION_LABEL[state]}</StatusBadge>{" "}
        {t("content.rev.author", { name: rev.authorName })}
      </p>
      {scheduled && <p>{t("content.rev.scheduledAt", { time: formatDateTime(rev.publishAt) })}</p>}
      {returned && <p className="warn">{t("content.rev.returnedNote", { reason: returned })}</p>}
      {warnings.length > 0 && (
        <>
          <h2>{t("content.rev.warnings")}</h2>
          <ul>
            {warnings.map((w, i) => (
              <li key={i} className="prewrap">
                {w.message}
              </li>
            ))}
          </ul>
        </>
      )}

      {rev.status === "draft" && !(mine && canCompany(actor, "cms.edit")) && (
        <p className="muted">{t("content.rev.notAuthor")}</p>
      )}
      {rev.status === "draft" && mine && canCompany(actor, "cms.edit") && (
        <section className="card row-actions">
          <h2 id="soan">{t("content.rev.edit")}</h2>
          <ApiForm
            action={`${api}/save`}
            submit={t("content.rev.save")}
            success={t("content.rev.saved")}
            labelledBy="soan"
            values={values}
          >
            <ContentFields value={rev} media={media.items} />
          </ApiForm>
          <ApiForm
            action={`${api}/submit`}
            submit={t("content.rev.submit")}
            success={t("content.rev.submitted")}
            values={values}
            plain
            confirm={{
              title: t("content.rev.submitTitle"),
              object: heading,
              consequence: t("content.rev.submitConsequence"),
              confirmLabel: t("content.rev.submit"),
            }}
          />
        </section>
      )}

      {canApprove && rev.status === "in_review" && mine && (
        <p className="muted">{t("content.rev.selfReview")}</p>
      )}
      {canApprove && rev.status === "in_review" && !mine && (
        <section className="card row-actions">
          <h2>{t("content.rev.review")}</h2>
          <ApiForm
            action={`${api}/approve`}
            submit={t("content.rev.approve")}
            success={t("content.rev.approved")}
            values={values}
          />
          <ApiForm
            action={`${api}/return`}
            submit={t("content.rev.return")}
            success={t("content.rev.returned")}
            values={values}
            plain
            confirm={{
              title: t("content.rev.returnTitle"),
              object: heading,
              consequence: t("content.rev.returnConsequence"),
              confirmLabel: t("content.rev.return"),
              reasonLabel: t("content.rev.returnReason"),
              reasonField: "reason",
            }}
          />
        </section>
      )}
      {canApprove && rev.status === "approved" && (
        <section className="card row-actions">
          <h2 id="xuat-ban">{t("content.rev.publish")}</h2>
          <ApiForm
            action={`${api}/publish`}
            submit={t("content.rev.publish")}
            success={t("content.rev.published")}
            labelledBy="xuat-ban"
            values={values}
            confirm={{
              title: t("content.rev.publishTitle"),
              object: heading,
              consequence: t("content.rev.publishConsequence"),
              confirmLabel: t("content.rev.publish"),
            }}
          >
            <Field
              name="publish_at"
              type="datetime-local"
              label={t("content.rev.publishAt")}
              hint={t("content.rev.publishAtHint")}
            />
          </ApiForm>
        </section>
      )}
      {canApprove && scheduled && (
        <ApiForm
          action={`${api}/unschedule`}
          submit={t("content.rev.unschedule")}
          success={t("content.rev.unscheduled")}
          values={values}
          plain
        />
      )}

      <section aria-labelledby="xem-truoc">
        <h2 id="xem-truoc">{t("content.rev.preview")}</h2>
        {rev.coverMediaId !== null && (
          <CoverImage src={`${PREVIEW_MEDIA_PATH}${rev.coverMediaId}`} alt={t("content.field.cover")} />
        )}
        {rev.bodyMarkdown.trim() === "" ? (
          <EmptyState>{t("content.rev.previewEmpty")}</EmptyState>
        ) : (
          <div className="card preview">
            {/* eslint-disable-next-line react/no-danger -- html chỉ do lib/web/safe-html.ts sinh (markdown-it html:false + safeUrl), cùng renderer với trang công khai */}
            <div dangerouslySetInnerHTML={{ __html: renderPreview(rev.bodyMarkdown) }} />
          </div>
        )}
      </section>
    </>
  );
}
