// Đổi tuần bằng liên kết (server component, 0 KB JS) cho trang lịch ca.
import Link from "next/link";
import type { Week } from "@/app/server/week";
import { t } from "@/lib/i18n";
import { formatDate } from "@/lib/i18n/format";

export function WeekNav({ base, week }: { base: string; week: Week }) {
  return (
    <>
      <p>{t("shifts.week", { from: formatDate(week.from), to: formatDate(week.to) })}</p>
      <nav aria-label={t("shifts.weekNav")} className="row row-actions">
        <Link className="btn" href={`${base}?tuan=${week.prev}`}>
          {t("shifts.prevWeek")}
        </Link>
        <Link className="btn" href={base}>
          {t("shifts.thisWeek")}
        </Link>
        <Link className="btn" href={`${base}?tuan=${week.next}`}>
          {t("shifts.nextWeek")}
        </Link>
      </nav>
    </>
  );
}
