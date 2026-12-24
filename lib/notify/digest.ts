// Bản gộp cho kênh ngoài (email, Web Push — D-005). Bảng `notification` là nguồn: thông báo CHƯA ĐỌC chưa đưa vào bản gộp của kênh nào thì gom
// theo người thành MỘT sự kiện outbox; worker gửi (thử lại, DLQ như mọi việc). Nội dung gửi ra ngoài luôn chung chung, không PII.
//  - Giờ yên lặng 21:00–07:00 giờ Việt Nam: không gom, thông báo chờ nguyên tại chỗ → hết giờ thành một bản duy nhất.
//  - Kênh chưa cấu hình: không gom. Bật kênh sau này → gửi một bản cho phần chưa đọc trong LOOKBACK ngày gần nhất.
import { appendAudit } from "../audit/index.ts";
import { withTx, type Queryable } from "../db/index.ts";
import { BUSINESS_TZ, perZone } from "../nen/time.ts";
import { daysToMs, minutesToMs } from "../nen/units.ts";
import { unreadCount } from "./index.ts";

export const DIGEST_MAIL_TOPIC = "notify.digest_mail";
export const DIGEST_PUSH_TOPIC = "notify.digest_push";
const LOOKBACK_MS = daysToMs(3);
/** Hai email cho cùng một người cách nhau ít nhất ngần này; push thì gom theo nhịp quét. */
export const MAIL_GAP_MS = minutesToMs(60);

const QUIET_FROM_HOUR = 21;
const QUIET_TO_HOUR = 7;
const hourOf = perZone({ hour: "2-digit", hourCycle: "h23" }, "en-GB");

/** Đang trong giờ yên lặng? 21:00:00 là yên lặng, 07:00:00 thì hết. */
export function isQuietHour(at: Date): boolean {
  const h = Number(hourOf(BUSINESS_TZ).format(at));
  return h >= QUIET_FROM_HOUR || h < QUIET_TO_HOUR;
}

// SKIP LOCKED: hai worker quét cùng lúc không gom trùng một thông báo.
const QUEUE_MAIL_SQL = `WITH due AS (
   SELECT n.id FROM notification n JOIN app_user u ON u.id = n.user_id
    WHERE n.read_at IS NULL AND n.mail_queued_at IS NULL AND n.created_at > $2 AND u.disabled_at IS NULL
      AND NOT employment_ended(u.employee_id, $1)
      AND NOT EXISTS (SELECT 1 FROM notification m WHERE m.company_id = n.company_id AND m.user_id = n.user_id AND m.mail_queued_at > $3)
    FOR UPDATE OF n SKIP LOCKED),
 marked AS (UPDATE notification n SET mail_queued_at = $1 FROM due WHERE n.id = due.id RETURNING n.company_id, n.user_id)
 INSERT INTO outbox_event (company_id, topic, payload)
 SELECT company_id, 'notify.digest_mail', jsonb_build_object('userId', user_id) FROM marked GROUP BY company_id, user_id`;

// Mỗi trình duyệt một sự kiện: một trình duyệt lỗi được thử lại mà không gửi lặp cho các trình duyệt khác.
const QUEUE_PUSH_SQL = `WITH due AS (
   SELECT n.id FROM notification n JOIN app_user u ON u.id = n.user_id
    WHERE n.read_at IS NULL AND n.push_queued_at IS NULL AND n.created_at > $2 AND u.disabled_at IS NULL
      AND NOT employment_ended(u.employee_id, $1)
      AND EXISTS (SELECT 1 FROM push_subscription s WHERE s.company_id = n.company_id AND s.user_id = n.user_id)
    FOR UPDATE OF n SKIP LOCKED),
 marked AS (UPDATE notification n SET push_queued_at = $1 FROM due WHERE n.id = due.id RETURNING n.company_id, n.user_id)
 INSERT INTO outbox_event (company_id, topic, payload)
 SELECT s.company_id, 'notify.digest_push', jsonb_build_object('subscriptionId', s.id)
   FROM push_subscription s JOIN (SELECT DISTINCT company_id, user_id FROM marked) m
     ON m.company_id = s.company_id AND m.user_id = s.user_id`;

/** Gom thông báo chờ thành sự kiện gửi cho các kênh đã cấu hình. Trả số sự kiện mới theo kênh. */
export async function queueDigests(
  db: Queryable,
  channels: { mail: boolean; push: boolean },
  now: Date = new Date(),
): Promise<{ mail: number; push: number }> {
  if (isQuietHour(now)) return { mail: 0, push: 0 };
  const since = new Date(now.getTime() - LOOKBACK_MS);
  const mail = channels.mail
    ? await db.query(QUEUE_MAIL_SQL, [now, since, new Date(now.getTime() - MAIL_GAP_MS)])
    : null;
  const push = channels.push ? await db.query(QUEUE_PUSH_SQL, [now, since]) : null;
  return { mail: mail?.rowCount ?? 0, push: push?.rowCount ?? 0 };
}

/** Người nhận email lúc gửi; null = tài khoản hết hiệu lực hoặc đã đọc hết (khỏi gửi). */
export async function mailTarget(
  db: Queryable,
  companyId: string,
  userId: string,
): Promise<{ email: string; unread: number } | null> {
  const { rows } = await db.query<{ email: string }>(
    "SELECT u.email FROM app_user u WHERE u.company_id = $2 AND u.id = $3 AND u.disabled_at IS NULL AND NOT employment_ended(u.employee_id, $1)",
    [new Date(), companyId, userId],
  );
  const unread = rows[0] ? await unreadCount(db, companyId, userId) : 0;
  return rows[0] && unread > 0 ? { email: rows[0].email, unread } : null;
}

export interface StoredSubscription {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Trình duyệt nhận push lúc gửi; null = đã tắt/đăng xuất, tài khoản hết hiệu lực hoặc đã đọc hết. */
export async function pushTarget(
  db: Queryable,
  companyId: string,
  subscriptionId: string,
): Promise<StoredSubscription | null> {
  const { rows } = await db.query<StoredSubscription & { user_id: string }>(
    `SELECT s.id, s.endpoint, s.p256dh, s.auth, s.user_id FROM push_subscription s JOIN app_user u ON u.id = s.user_id
      WHERE s.company_id = $2 AND s.id = $3 AND u.disabled_at IS NULL AND NOT employment_ended(u.employee_id, $1)`,
    [new Date(), companyId, subscriptionId],
  );
  const s = rows[0];
  if (!s || (await unreadCount(db, companyId, s.user_id)) === 0) return null;
  return { id: s.id, endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth };
}

/** Dịch vụ push báo đăng ký không còn (404/410) → xoá, có audit của hệ thống. */
export async function dropGoneSubscription(companyId: string, subscriptionId: string): Promise<void> {
  await withTx(async (tx) => {
    const r = await tx.query("DELETE FROM push_subscription WHERE company_id = $1 AND id = $2", [
      companyId,
      subscriptionId,
    ]);
    if ((r.rowCount ?? 0) === 0) return;
    await appendAudit(tx, {
      actorUserId: null,
      companyId,
      action: "push.expire",
      objectType: "push_subscription",
      objectId: subscriptionId,
    });
  });
}
