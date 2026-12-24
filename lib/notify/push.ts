// Đăng ký Web Push của chính người dùng (D-005). Hàng gắn với PHIÊN đã bật (migration 0055): đăng xuất, vô hiệu tài khoản, đổi mật khẩu, dọn
// phiên hết hạn đều xoá đăng ký qua khoá ngoại, không nơi nào phải nhớ xoá riêng. Gửi: lib/worker/digest-handlers.ts + adapters/web-push.ts.
// Endpoint là URL do trình duyệt đưa lên mà worker sẽ gọi tới → kiểm hình thức ở đây (SSRF), adapter kiểm lại địa chỉ thật lúc gửi.
import { ECDH } from "node:crypto";
import { isIP } from "node:net";
import { appendAudit } from "../audit/index.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { env } from "../nen/env.ts";
import { t } from "../i18n/index.ts";

export const MAX_ENDPOINT_CHARS = 1000;
/** Trình duyệt tối đa mỗi người; bật thêm thì bỏ đăng ký cũ nhất. */
export const MAX_SUBSCRIPTIONS = 10;
const INTERNAL_SUFFIX = /\.(localhost|local|internal|intranet|lan|corp|home|arpa|test|invalid|example)$/;

/** Khoá công khai VAPID cho trình duyệt; null = kênh chưa cấu hình (thiếu một trong hai khoá). */
export function pushPublicKey(): string | null {
  const key = env("VAPID_PUBLIC_KEY");
  return key !== undefined && env("VAPID_PRIVATE_KEY") !== undefined ? key : null;
}

/** Endpoint dùng được, nguyên văn; null = không nhận: dạng chuẩn (như trình duyệt đưa ra), chỉ https cổng 443 tới tên miền công khai, không IP, không thông tin đăng nhập. */
export function parsePushEndpoint(raw: string): string | null {
  if (raw.length > MAX_ENDPOINT_CHARS) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (
    u.href !== raw ||
    u.protocol !== "https:" ||
    u.port !== "" ||
    u.username !== "" ||
    u.password !== "" ||
    u.hash !== ""
  )
    return null;
  const host = u.hostname.replace(/\.+$/, "");
  if (host.startsWith("[") || isIP(host) !== 0 || !host.includes(".") || INTERNAL_SUFFIX.test(host))
    return null;
  return raw;
}

/** p256dh là điểm P-256 không nén hợp lệ, auth đúng 16 byte (RFC 8291 §3.2). */
export function validSubscriptionKeys(p256dh: string, auth: string): boolean {
  if (!/^[A-Za-z0-9_-]{87}$/.test(p256dh) || !/^[A-Za-z0-9_-]{22}$/.test(auth)) return false;
  try {
    ECDH.convertKey(p256dh, "prime256v1", "base64url");
    return p256dh.startsWith("B"); // byte đầu 0x04 = điểm không nén
  } catch {
    return false;
  }
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushOwner {
  companyId: string;
  userId: string;
  sessionId: string;
  requestId: string;
}

async function audit(tx: Queryable, o: PushOwner, action: string, id: string): Promise<void> {
  await appendAudit(tx, {
    actorUserId: o.userId,
    companyId: o.companyId,
    action,
    objectType: "push_subscription",
    objectId: id,
    requestId: o.requestId,
  });
}

/** Bật cho trình duyệt đang dùng (sau thao tác bấm). Endpoint đã thuộc người khác cùng máy → chuyển sang người đang đăng nhập. */
export async function subscribePush(tx: Queryable, o: PushOwner, s: PushSubscriptionInput): Promise<void> {
  if (parsePushEndpoint(s.endpoint) === null || !validSubscriptionKeys(s.keys.p256dh, s.keys.auth))
    throw new AppError("VALIDATION", 422, t("err.notify.dangKyKhongHopLe"));
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO push_subscription (company_id, user_id, session_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (endpoint) DO UPDATE SET company_id = excluded.company_id, user_id = excluded.user_id,
       session_id = excluded.session_id, p256dh = excluded.p256dh, auth = excluded.auth, created_at = now()
     RETURNING id`,
    [o.companyId, o.userId, o.sessionId, s.endpoint, s.keys.p256dh, s.keys.auth],
  );
  await tx.query(
    `DELETE FROM push_subscription WHERE id IN (
       SELECT id FROM push_subscription WHERE company_id = $1 AND user_id = $2 ORDER BY created_at DESC, id OFFSET $3)`,
    [o.companyId, o.userId, MAX_SUBSCRIPTIONS],
  );
  await audit(tx, o, "push.subscribe", rows[0]!.id);
}

/**
 * Mở ứng dụng trên trình duyệt đã bật từ trước: gắn đăng ký CỦA MÌNH sang phiên đang dùng. Đăng ký thuộc người khác (người trước chưa đăng
 * xuất) → xoá, để thông báo của họ thôi hiện trên máy này. Trả false = trình duyệt nên huỷ đăng ký; không bao giờ tự bật hộ.
 */
export async function refreshPush(tx: Queryable, o: PushOwner, endpoint: string): Promise<boolean> {
  const mine = await tx.query(
    "UPDATE push_subscription SET session_id = $4 WHERE endpoint = $1 AND company_id = $2 AND user_id = $3",
    [endpoint, o.companyId, o.userId, o.sessionId],
  );
  if ((mine.rowCount ?? 0) > 0) return true;
  await detachPush(tx, o, endpoint);
  return false;
}

/** Trình duyệt này không được giữ đăng ký nào (máy dùng chung, kênh đã tắt) → gỡ dù là của ai. Biết endpoint nghĩa là đang ngồi ở trình duyệt đó. */
export const detachPush = (tx: Queryable, o: PushOwner, endpoint: string): Promise<void> =>
  removeByEndpoint(tx, o, endpoint, false);

/** Tắt trên trình duyệt này. Chỉ của mình; không có thì không làm gì (không lộ tồn tại). */
export const unsubscribePush = (tx: Queryable, o: PushOwner, endpoint: string): Promise<void> =>
  removeByEndpoint(tx, o, endpoint, true);

async function removeByEndpoint(
  tx: Queryable,
  o: PushOwner,
  endpoint: string,
  mineOnly: boolean,
): Promise<void> {
  const { rows } = await tx.query<{ id: string }>(
    "DELETE FROM push_subscription WHERE endpoint = $1 AND (NOT $3::boolean OR user_id = $2) RETURNING id",
    [endpoint, o.userId, mineOnly],
  );
  if (rows[0]) await audit(tx, o, "push.unsubscribe", rows[0].id);
}
