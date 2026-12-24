// Phiên đăng nhập: token ngẫu nhiên 256 bit trong cookie HttpOnly; DB chỉ lưu SHA-256 của token.
// Hết hạn trượt 12 giờ, tuyệt đối 7 ngày; thiết bị dùng chung: trượt 30 phút, tuyệt đối 8 giờ. CSRF: token = HMAC(SESSION_SECRET, token phiên) — gắn phiên, không lưu.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Queryable } from "../db/index.ts";
import { isSecureOrigin, sessionSecret } from "../nen/config.ts";
import { daysToMs, hoursToMs, minutesToMs, msToSeconds } from "../nen/units.ts";

export const IDLE_MS = hoursToMs(12);
export const ABSOLUTE_MS = daysToMs(7);
/** Phiên "thiết bị dùng chung" (SPEC-pwa). Nhận ra bằng chính trần tuyệt đối ngắn của dòng phiên, không cần cột riêng. */
export const SHARED_IDLE_MS = minutesToMs(30);
export const SHARED_ABSOLUTE_MS = hoursToMs(8);

export function cookieName(): string {
  return isSecureOrigin() ? "__Host-xc_session" : "xc_session";
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export async function createSession(
  db: Queryable,
  userId: string,
  meta: {
    userAgent?: string | null;
    ip?: string | null;
    mfaAt?: Date | null;
    shared?: boolean;
    /** Cấp lại phiên dùng chung (đổi mật khẩu): giữ trần tuyệt đối của phiên cũ. Chỉ có nghĩa khi `shared`. */
    sharedUntil?: Date;
  } = {},
  now: Date = new Date(),
): Promise<{ token: string; id: string }> {
  const token = randomBytes(32).toString("base64url");
  const ends = (ms: number) => {
    const at = now.getTime() + ms;
    return new Date(meta.shared && meta.sharedUntil ? Math.min(at, meta.sharedUntil.getTime()) : at);
  };
  // mfa_at: phiên tạo sau bước TOTP (lib/identity/mfa.ts); NULL = chỉ qua mật khẩu.
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO session (token_hash, user_id, created_at, last_seen_at, idle_expires_at, absolute_expires_at, user_agent, ip, mfa_at)
     VALUES ($1, $2, $3, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [
      sha256(token),
      userId,
      now,
      ends(meta.shared ? SHARED_IDLE_MS : IDLE_MS),
      ends(meta.shared ? SHARED_ABSOLUTE_MS : ABSOLUTE_MS),
      meta.userAgent?.slice(0, 300) ?? null,
      meta.ip ?? null,
      meta.mfaAt ?? null,
    ],
  );
  return { token, id: rows[0]!.id };
}

export interface ResolvedSession {
  sessionId: string;
  userId: string;
  mfaAt: Date | null;
  expiresAt: Date;
  /** Người dùng khai đây là thiết bị dùng chung lúc đăng nhập. */
  shared: boolean;
  /** Còn mật khẩu tạm: chỉ được đổi mật khẩu hoặc đăng xuất. */
  mustChangePassword: boolean;
}

/** Phiên còn hạn và tài khoản còn hiệu lực → gia hạn trượt, trả userId (+ mốc qua bước TOTP); ngược lại null. */
export async function resolveSession(
  db: Queryable,
  token: string | null | undefined,
  now: Date = new Date(),
): Promise<ResolvedSession | null> {
  if (!token || token.length > 100) return null;
  const { rows } = await db.query<{
    id: string;
    user_id: string;
    mfa_at: Date | null;
    absolute_expires_at: Date;
    shared: boolean;
    must_change_password: boolean;
  }>(
    `UPDATE session s SET last_seen_at = $2, idle_expires_at = LEAST(s.absolute_expires_at, $2 + CASE
         WHEN s.absolute_expires_at - s.created_at <= make_interval(secs => $5) THEN make_interval(secs => $4)
         ELSE make_interval(secs => $3) END)
     FROM app_user u
     WHERE s.token_hash = $1 AND u.id = s.user_id AND u.disabled_at IS NULL AND NOT employment_ended(u.employee_id, $2)
       AND s.idle_expires_at > $2 AND s.absolute_expires_at > $2
     RETURNING s.id, s.user_id, s.mfa_at, s.absolute_expires_at,
       s.absolute_expires_at - s.created_at <= make_interval(secs => $5) AS shared, u.must_change_password`,
    [sha256(token), now, msToSeconds(IDLE_MS), msToSeconds(SHARED_IDLE_MS), msToSeconds(SHARED_ABSOLUTE_MS)],
  );
  const r = rows[0];
  return r
    ? {
        sessionId: r.id,
        userId: r.user_id,
        mfaAt: r.mfa_at,
        expiresAt: r.absolute_expires_at,
        shared: r.shared,
        mustChangePassword: r.must_change_password,
      }
    : null;
}

/** Xoá phiên của token, kể cả phiên đã hết hạn; trả chủ phiên, null = không còn hàng nào. */
export async function destroySession(
  db: Queryable,
  token: string,
): Promise<{ userId: string; companyId: string } | null> {
  const { rows } = await db.query<{ user_id: string; company_id: string }>(
    "DELETE FROM session s USING app_user u WHERE s.token_hash = $1 AND u.id = s.user_id RETURNING s.user_id, u.company_id",
    [sha256(token)],
  );
  return rows[0] ? { userId: rows[0].user_id, companyId: rows[0].company_id } : null;
}

export async function destroyUserSessions(db: Queryable, userId: string): Promise<void> {
  await db.query("DELETE FROM session WHERE user_id = $1", [userId]);
}

/**
 * Huỷ mọi thứ đã cấp bằng thông tin đăng nhập cũ: phiên VÀ thử thách TOTP đang chờ. Thử thách đăng ký cấp bằng mật khẩu cũ còn
 * sống 5 phút sẽ bật TOTP và lấy được phiên sau khi đã đổi mật khẩu/vô hiệu (bao-mat-2). Gọi trong giao dịch đã khoá app_user.
 */
export async function destroyUserCredentials(db: Queryable, userId: string): Promise<void> {
  await db.query("DELETE FROM mfa_challenge WHERE user_id = $1", [userId]);
  await destroyUserSessions(db, userId);
}

export function csrfTokenFor(sessionToken: string): string {
  return createHmac("sha256", sessionSecret()).update(`csrf:${sessionToken}`).digest("base64url");
}

export function checkCsrf(sessionToken: string, provided: string | null): boolean {
  if (!provided) return false;
  const a = Buffer.from(csrfTokenFor(sessionToken));
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}
