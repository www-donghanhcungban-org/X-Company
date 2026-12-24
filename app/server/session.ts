// Phiên cho server component (chỉ chạy phía server): đọc cookie qua next/headers rồi dùng đúng lớp lib như route.
import "server-only";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { loadActor } from "@/lib/authz/load";
import { canSomewhere, type Action, type ActorContext } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { cookieName, csrfTokenFor, resolveSession } from "@/lib/identity/session";
import { mfaSatisfied } from "@/lib/identity/mfa";
import { AppError } from "@/lib/nen/app-error";

export interface PageSession {
  actor: ActorContext;
  csrf: string;
  displayName: string;
  /** Còn mật khẩu tạm: chỉ được mở /app/doi-mat-khau (cùng điều kiện với withActor). */
  mustChangePassword: boolean;
  /** Hết hạn tuyệt đối của phiên. */
  expiresAt: Date;
  /** Đăng nhập với tuỳ chọn thiết bị dùng chung. */
  shared: boolean;
}

export async function getSession(): Promise<PageSession | null> {
  const token = (await cookies()).get(cookieName())?.value;
  if (!token) return null;
  const pool = getPool();
  const s = await resolveSession(pool, token);
  const actor = s ? await loadActor(pool, s.userId) : null;
  // Vai trò bắt buộc TOTP mà phiên chưa qua bước hai → coi như chưa đăng nhập (cùng điều kiện với withActor).
  if (!s || !actor || !mfaSatisfied(actor.grants, s.mfaAt)) return null;
  const { rows } = await pool.query<{ display_name: string }>(
    "SELECT display_name FROM app_user WHERE id = $1",
    [actor.userId],
  );
  return {
    actor,
    csrf: csrfTokenFor(token),
    displayName: rows[0]?.display_name ?? "",
    expiresAt: s.expiresAt,
    shared: s.shared,
    mustChangePassword: s.mustChangePassword,
  };
}

/** Trang nội bộ: chưa đăng nhập → /app/login; còn mật khẩu tạm → /app/doi-mat-khau (trang duy nhất không gọi hàm này). */
export async function requireSession(): Promise<PageSession> {
  const s = await getSession();
  if (!s) redirect("/app/login");
  if (s.mustChangePassword) redirect("/app/doi-mat-khau");
  return s;
}

/**
 * Trang quản lý: chưa đăng nhập → /app/login; không có quyền → trang 404 của khu nội bộ (không tiết lộ trang có tồn tại, cùng
 * quy ước "404 cả khi không có quyền đọc" của API). Gọi ở dòng ĐẦU của trang, trước mọi truy vấn.
 * `need`: hành động (có ở ít nhất một phạm vi) hoặc điều kiện riêng.
 */
export async function requirePageAccess(
  need: Action | ((actor: ActorContext) => boolean),
): Promise<PageSession> {
  const s = await requireSession();
  if (!(typeof need === "function" ? need(s.actor) : canSomewhere(s.actor, need))) notFound();
  return s;
}

/** Đọc một bản ghi theo id trên đường dẫn trang: id không phải UUID, không có, hoặc ngoài phạm vi → trang 404 của khu nội bộ. */
export async function orNotFound<T>(id: string, read: () => Promise<T>): Promise<T> {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) notFound();
  try {
    return await read();
  } catch (e) {
    if (e instanceof AppError && (e.status === 404 || e.status === 403)) notFound();
    throw e;
  }
}
