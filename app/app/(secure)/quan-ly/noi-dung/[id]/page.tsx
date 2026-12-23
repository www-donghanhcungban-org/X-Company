import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { isUuid } from "@/app/components/admin-parts";
import { ApiForm } from "@/app/components/api-form";
import { STATE_LABEL, STATE_TONE, STATUS_LABEL, TYPE_LABEL } from "@/app/components/cms-parts";
import { DataTable, Field, Pager, StatusBadge } from "@/app/components/ui";
import { canCompany } from "@/app/server/modules";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { pathFor, SINGLETON_TYPES } from "@/lib/cms";
import { getAdminPage, listAdminRevisions } from "@/lib/cms/admin";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDateTime } from "@/lib/i18n/format";

export const metadata: Metadata = { title: t("content.title") };
const BASE = "/app/quan-ly/noi-dung";

export default async function ContentDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { actor } = await requirePageAccess((a) => canCompany(a, "cms.edit") || canCompany(a, "cms.approve"));
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const db = getPool();
  const now = new Date();
  const page = await getAdminPage(db, actor.companyId, id, now);
  if (!page) notFound();
  const revisions = await listAdminRevisions(db, actor.companyId, id, {
    limit: 20,
    offset: offsetOf((await searchParams).offset),
  });
  const canEdit = canCompany(actor, "cms.edit");
  const canApprove = canCompany(actor, "cms.approve");
  const path = pathFor(page.type, page.slug);
  const api = `/api/app/cms/pages/${id}`;
  return (
    <>
      <p>
        <Link href={BASE}>{t("content.back")}</Link>
      </p>
      <h1>{page.title}</h1>
      <p>
        <StatusBadge tone={STATE_TONE[page.state]}>{STATE_LABEL[page.state]}</StatusBadge>{" "}
        {TYPE_LABEL[page.type]}
      </p>
      <p className="muted">{t("content.address", { path })}</p>
      {page.state === "live" && (
        <p>
          <Link href={path}>{t("content.view")}</Link>
        </p>
      )}
      {page.next_publish_at && (
        <p className="muted">{t("content.nextAt", { time: formatDateTime(page.next_publish_at) })}</p>
      )}
      {page.archived_at && (
        <p className="muted">{t("content.archivedAt", { time: formatDateTime(page.archived_at) })}</p>
      )}

      <h2>{t("content.history")}</h2>
      <DataTable
        caption={t("content.history")}
        head={[
          t("content.hist.version"),
          t("content.hist.status"),
          t("content.hist.people"),
          t("content.hist.actions"),
        ]}
        empty={t("content.historyEmpty")}
      >
        {revisions.items.map((r) => {
          const live = r.version === page.live_version;
          const waiting = r.publishAt !== null && r.publishAt > now;
          return (
            <tr key={r.id}>
              <td>
                <Link className="module-link" href={`${BASE}/phien-ban/${r.id}`}>
                  {t("content.open", { n: r.version })}
                </Link>
                {r.restoredFrom !== null && (
                  <span className="muted">{t("content.hist.restoredFrom", { n: r.restoredFrom })}</span>
                )}
              </td>
              <td>
                <StatusBadge tone={live ? "ok" : waiting ? "warn" : undefined}>
                  {live
                    ? t("content.hist.live")
                    : waiting
                      ? t("content.hist.scheduled")
                      : STATUS_LABEL[r.status]}
                </StatusBadge>
                {r.publishAt && (
                  <p className="muted">
                    {t("content.hist.publishedAt", { time: formatDateTime(r.publishAt) })}
                  </p>
                )}
              </td>
              <td>
                {r.authorName}
                {r.reviewerName && (
                  <p className="muted">{t("content.hist.reviewer", { name: r.reviewerName })}</p>
                )}
              </td>
              <td>
                {canEdit && (
                  <ApiForm
                    action={`${api}/draft`}
                    submit={t("content.draftFrom", { n: r.version })}
                    success={t("content.draftDone")}
                    values={{ tag: page.tag, version: r.version }}
                    plain
                  />
                )}
                {/* Khôi phục = xuất bản lại nội dung đã duyệt; người viết nội dung gốc không tự làm được (R5). */}
                {canApprove &&
                  r.status === "published" &&
                  !live &&
                  !waiting &&
                  r.authorUserId !== actor.userId && (
                    <ApiForm
                      action={`${api}/restore`}
                      submit={t("content.restore", { n: r.version })}
                      success={t("content.restoreDone")}
                      values={{ tag: page.tag, version: r.version }}
                      plain
                      confirm={{
                        title: t("content.restoreTitle"),
                        object: t("content.rev.heading", { title: r.title, n: r.version }),
                        consequence: t("content.restoreConsequence"),
                        confirmLabel: t("content.restore", { n: r.version }),
                      }}
                    />
                  )}
              </td>
            </tr>
          );
        })}
      </DataTable>
      <Pager base={`${BASE}/${id}`} page={revisions} />

      {canApprove && !SINGLETON_TYPES.has(page.type) && (
        <section className="card row-actions">
          <h2 id="duong-dan">{t("content.slugHeading")}</h2>
          <ApiForm
            key={page.tag}
            action={`${api}/slug`}
            submit={t("content.slugHeading")}
            success={t("content.slugDone")}
            labelledBy="duong-dan"
            values={{ tag: page.tag }}
            plain
          >
            <Field
              name="slug"
              label={t("content.field.slug")}
              hint={t("content.slugHint")}
              required
              maxLength={120}
              defaultValue={page.slug}
              autoCapitalize="none"
              spellCheck={false}
            />
          </ApiForm>
        </section>
      )}
      {canApprove && (page.live_version !== null || page.next_publish_at !== null) && (
        <ApiForm
          action={`${api}/archive`}
          submit={t("content.archive")}
          success={t("content.archiveDone")}
          values={{ tag: page.tag }}
          plain
          confirm={{
            title: t("content.archiveTitle"),
            object: page.title,
            consequence: t("content.archiveConsequence"),
            confirmLabel: t("content.archive"),
            reasonLabel: t("content.archiveReason"),
            reasonField: "reason",
          }}
        />
      )}
    </>
  );
}
