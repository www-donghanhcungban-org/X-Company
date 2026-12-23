// Đọc tham số phân trang của trang server-render. Khác API (parsePage trả 400): tham số hỏng không làm sập trang.
import { z } from "zod";
import { PAGE_MAX_OFFSET } from "@/lib/nen/pagination";

export type SearchParams = Record<string, string | string[] | undefined>;

/** `?offset=` hợp lệ (số nguyên không âm, chặn ở trần) hoặc 0. */
export function offsetOf(raw: string | string[] | undefined): number {
  const s = Array.isArray(raw) ? raw[0] : raw;
  if (!s || !/^[0-9]{1,9}$/.test(s)) return 0;
  return Math.min(Number(s), PAGE_MAX_OFFSET);
}

/** Id trên đường dẫn trang; sai dạng → trang 404, không để PostgreSQL báo lỗi ép kiểu. */
export const isUuid = (v: string): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** Đường dẫn trang ở `offset`, giữ bộ lọc hiện có; offset ≤ 0 → bỏ tham số. `name`: trang có nhiều danh sách, mỗi danh sách một tham số. */
export function pageHref(base: string, params: SearchParams, offset: number, name = "offset"): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (k !== name) for (const x of Array.isArray(v) ? v : [v]) if (x !== undefined) q.append(k, x);
  if (offset > 0) q.set(name, String(offset));
  const s = q.toString();
  return s === "" ? base : `${base}?${s}`;
}

/** `YYYY-MM-DD` có thật trên lịch, từ năm 2000 (tính lùi ngày không ra năm PostgreSQL không nhận); khác → null. */
export function dateParam(raw: string | string[] | undefined): string | null {
  const s = textParam(raw);
  return z.iso.date().safeParse(s).success && s >= "2000-01-01" ? s : null;
}

/** Giá trị đầu của một tham số chuỗi, đã bỏ khoảng trắng và cắt độ dài; thiếu → "". */
export const textParam = (raw: string | string[] | undefined): string =>
  ((Array.isArray(raw) ? raw[0] : raw) ?? "").trim().slice(0, 100);
