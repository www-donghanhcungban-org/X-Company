import type { Metadata } from "next";
import Link from "next/link";
import { AutoRefresh } from "@/app/components/qr-client";
import { orNotFound, requirePageAccess } from "@/app/server/session";
import { canShowQr, issueWorksiteQr, qrScanSvg } from "@/lib/attendance/qr-display";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatTime } from "@/lib/i18n/format";

export const metadata: Metadata = { title: t("qr.title") };

export default async function QrDisplayPage({ params }: { params: Promise<{ worksiteId: string }> }) {
  const { actor } = await requirePageAccess(canShowQr);
  const { worksiteId } = await params;
  const qr = await orNotFound(worksiteId, () => issueWorksiteQr(getPool(), actor, worksiteId));
  const img = qrScanSvg(qr.token);
  return (
    <>
      <h1>{t("qr.displayTitle", { name: qr.worksite })}</h1>
      {/* Đổi mã ở nửa thời hạn: mã đang hiện luôn còn ít nhất nửa thời hạn để mở trang và bấm. */}
      <AutoRefresh sec={Math.floor(qr.ttlSec / 2)} />
      <svg
        className="qr-code"
        viewBox={`0 0 ${img.size} ${img.size}`}
        role="img"
        aria-label={t("qr.alt", { name: qr.worksite })}
        shapeRendering="crispEdges"
      >
        <rect width={img.size} height={img.size} fill="white" />
        <path d={img.d} fill="black" />
      </svg>
      <p>{t("qr.how")}</p>
      <p className="muted">{t("qr.expires", { time: formatTime(qr.expiresAt) })}</p>
      <p className="muted">{t("qr.device")}</p>
      <p>
        <Link href="/app/quan-ly/diem-qr">{t("qr.back")}</Link>
      </p>
    </>
  );
}
