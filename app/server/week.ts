// Tuần đang xem của các trang lịch ca: `?tuan=YYYY-MM-DD` (một ngày bất kỳ trong tuần); tham số hỏng → tuần này.
import { addDays } from "@/lib/attendance/compute";
import { t } from "@/lib/i18n";
import { formatDate } from "@/lib/i18n/format";
import { localDate } from "@/lib/nen/time";

const WEEKDAY = [
  t("shifts.weekday.7"),
  t("shifts.weekday.1"),
  t("shifts.weekday.2"),
  t("shifts.weekday.3"),
  t("shifts.weekday.4"),
  t("shifts.weekday.5"),
  t("shifts.weekday.6"),
];

/** Lựa chọn thứ trong tuần cho form (giá trị ISO: 1 = Thứ Hai … 7 = Chủ nhật). */
export const WEEKDAY_OPTIONS = [1, 2, 3, 4, 5, 6, 7].map((n) => ({
  value: String(n),
  label: WEEKDAY[n % 7]!,
}));

/** Thứ (0 = Chủ nhật) của ngày lịch YYYY-MM-DD. */
const dayOf = (date: string): number => new Date(Date.parse(date)).getUTCDay();

/** Ngày thật dạng YYYY-MM-DD (2026-02-31 không phải), trong khoảng năm có nghĩa. */
export function dateParam(raw: string | string[] | undefined): string | null {
  const s = Array.isArray(raw) ? raw[0] : raw;
  if (!s || !/^20\d{2}-\d{2}-\d{2}$/.test(s)) return null;
  const ms = Date.parse(s);
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== s ? null : s;
}

export interface Week {
  from: string;
  to: string;
  prev: string;
  next: string;
}

export function weekOf(raw: string | string[] | undefined, now: Date = new Date()): Week {
  const d = dateParam(raw) ?? localDate(now);
  const from = addDays(d, -((dayOf(d) + 6) % 7));
  return { from, to: addDays(from, 6), prev: addDays(from, -7), next: addDays(from, 7) };
}

export interface CalendarSpan {
  kind: "tuan" | "thang";
  /** Đủ các tuần Thứ Hai → Chủ nhật; lịch tháng gồm cả vài ngày của tháng liền kề. */
  from: string;
  to: string;
  prev: string;
  next: string;
  /** Tháng đang xem (YYYY-MM); null khi xem theo tuần. */
  month: string | null;
  /** Ngày dùng khi đổi kiểu tuần ↔ tháng: hôm nay nếu nằm trong khoảng đang xem, không thì ngày đầu khoảng. */
  at: string;
}

/** Khoảng của lịch công việc: `?kieu=tuan|thang&ngay=YYYY-MM-DD`; tham số hỏng → tháng này. */
export function calendarOf(
  kind: string | string[] | undefined,
  day: string | string[] | undefined,
  now: Date = new Date(),
): CalendarSpan {
  const today = localDate(now);
  if (kind === "tuan") {
    const week = weekOf(day, now);
    return { kind, ...week, month: null, at: week.from <= today && today <= week.to ? today : week.from };
  }
  const month = (dateParam(day) ?? today).slice(0, 7);
  const first = `${month}-01`;
  const next = `${addDays(first, 31).slice(0, 7)}-01`;
  return {
    kind: "thang",
    from: weekOf(first).from,
    to: weekOf(addDays(next, -1)).to,
    prev: `${addDays(first, -1).slice(0, 7)}-01`,
    next,
    month,
    at: today.startsWith(month) ? today : first,
  };
}

/** Mọi ngày trong [from, to]. */
export function daysOf(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

export const dayLabel = (date: string): string =>
  t("shifts.dayLabel", { weekday: WEEKDAY[dayOf(date)]!, date: formatDate(date) });

export const shiftHours = (start: string, end: string): string =>
  end <= start ? t("shifts.overnight", { start, end }) : t("shifts.sameDay", { start, end });
