// Đọc tham số phân trang của trang server-render. Khác API (parsePage trả 400): tham số hỏng không làm sập trang.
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

/** Đường dẫn trang ở `offset`, giữ bộ lọc hiện có; offset ≤ 0 → bỏ tham số. */
export function pageHref(base: string, params: SearchParams, offset: number): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params))
    if (k !== "offset") for (const x of Array.isArray(v) ? v : [v]) if (x !== undefined) q.append(k, x);
  if (offset > 0) q.set("offset", String(offset));
  const s = q.toString();
  return s === "" ? base : `${base}?${s}`;
}
