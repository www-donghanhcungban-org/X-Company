import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ERROR_SOURCE_LABEL, Facts } from "@/app/components/admin-parts";
import { EmptyState } from "@/app/components/ui";
import { canCompany } from "@/app/server/modules";
import { pageHref } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { getErrorGroup } from "@/lib/errors";
import { t } from "@/lib/i18n";
import { formatDateTime, formatNumber } from "@/lib/i18n/format";

export const metadata: Metadata = { title: t("errorsAdmin.title") };
const BASE = "/app/quan-ly/loi";

export default async function ErrorGroupPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePageAccess((a) => canCompany(a, "errors.read"));
  const g = await getErrorGroup(getPool(), (await params).id);
  if (!g) notFound();
  return (
    <>
      <p>
        <Link href={BASE}>{t("errorsAdmin.back")}</Link>
      </p>
      <h1 className="prewrap">{g.error_type}</h1>
      <Facts
        items={[
          [t("errorsAdmin.message"), g.message === "" ? null : g.message],
          [t("errorsAdmin.col.source"), ERROR_SOURCE_LABEL[g.source]],
          [
            t("errorsAdmin.col.release"),
            <span key="r">
              {g.release}{" "}
              <Link href={pageHref(BASE, { release: g.release }, 0)}>{t("errorsAdmin.onlyRelease")}</Link>
            </span>,
          ],
          [t("errorsAdmin.page"), g.page],
          [t("errorsAdmin.context"), g.context],
          [t("errorsAdmin.col.count"), formatNumber(g.occurrence_count)],
          [t("errorsAdmin.first"), formatDateTime(g.first_seen_at)],
          [t("errorsAdmin.col.last"), formatDateTime(g.last_seen_at)],
        ]}
      />
      <h2 id="stack">{t("errorsAdmin.stack")}</h2>
      {g.stack ? (
        <div className="table-scroll" role="region" aria-labelledby="stack" tabIndex={0}>
          <pre>{g.stack}</pre>
        </div>
      ) : (
        <EmptyState>{t("errorsAdmin.noStack")}</EmptyState>
      )}
    </>
  );
}
