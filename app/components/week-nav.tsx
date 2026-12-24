// Đổi tuần bằng liên kết (server component, 0 KB JS) cho trang lịch ca.
import Link from "next/link";
import type { Week } from "@/app/server/week";
import { t } from "@/lib/i18n";
import { formatDate } from "@/lib/i18n/format";

/** `keep`: tham số giữ lại khi đổi tuần (bộ lọc); vị trí phân trang thì không. */
export function WeekNav({
  base,
  week,
  keep = {},
}: {
  base: string;
  week: Week;
  keep?: Record<string, string>;
}) {
  const href = (tuan?: string) => {
    const q = new URLSearchParams(tuan === undefined ? keep : { ...keep, tuan }).toString();
    return q === "" ? base : `${base}?${q}`;
  };
  return (
    <>
      <p>{t("shifts.week", { from: formatDate(week.from), to: formatDate(week.to) })}</p>
      <nav aria-label={t("shifts.weekNav")} className="row row-actions">
        <Link className="btn" href={href(week.prev)}>
          {t("shifts.prevWeek")}
        </Link>
        <Link className="btn" href={href()}>
          {t("shifts.thisWeek")}
        </Link>
        <Link className="btn" href={href(week.next)}>
          {t("shifts.nextWeek")}
        </Link>
      </nav>
    </>
  );
}
