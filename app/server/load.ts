import "server-only";
import { notFound } from "next/navigation";
import { AppError } from "@/lib/nen/app-error";
import { parseUuid } from "@/lib/nen/uuid";

/** Id trên đường dẫn trang; không phải UUID → trang 404 của khu nội bộ. */
export function idParam(id: string): string {
  return parseUuid(id) ?? notFound();
}

/** Đọc một đối tượng cho trang: lib trả 404 (không tồn tại hoặc không có quyền đọc) → trang 404, lỗi khác giữ nguyên. */
export async function orNotFound<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (err) {
    if (err instanceof AppError && err.status === 404) notFound();
    throw err;
  }
}
