import type { Metadata } from "next";
import Link from "next/link";
import { QrScreen } from "@/app/components/qr-client";
import { idParam } from "@/app/server/load";
import { orNotFound, requirePageAccess } from "@/app/server/session";
import { canShowQr, issueWorksiteQr, qrScanSvg } from "@/lib/attendance/qr-display";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("qr.title") };

export default async function QrDisplayPage({ params }: { params: Promise<{ worksiteId: string }> }) {
  const { actor } = await requirePageAccess(canShowQr);
  const worksiteId = idParam((await params).worksiteId);
  const qr = await orNotFound(worksiteId, () => issueWorksiteQr(getPool(), actor, worksiteId));
  return (
    <>
      <h1>{t("qr.displayTitle", { name: qr.worksite })}</h1>
      <QrScreen
        action={`/api/app/attendance/qr/${worksiteId}`}
        ttlSec={qr.ttlSec}
        first={qrScanSvg(qr.token)}
        alt={t("qr.alt", { name: qr.worksite })}
        retrying={t("qr.retrying")}
      />
      <p>{t("qr.how")}</p>
      <p className="muted">{t("qr.rotates")}</p>
      <p className="muted">{t("qr.device")}</p>
      <p>
        <Link href="/app/quan-ly/diem-qr">{t("qr.back")}</Link>
      </p>
    </>
  );
}
