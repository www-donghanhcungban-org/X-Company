// Route thông báo trong ứng dụng (T-080): GET /api/app/notifications (trang của tôi + số chưa đọc),
// POST /api/app/notifications/read ({ ids } | { all: true }), bật/tắt Web Push của trình duyệt đang dùng. Chỉ dữ liệu của chính actor — không cần quyền vai trò.
import { z } from "zod";
import { getPool, withTx } from "../db/index.ts";
import { json, readJson, withActor, type ActorRequestContext } from "../http/index.ts";
import { AppError } from "../nen/app-error.ts";
import { parsePage } from "../nen/pagination.ts";
import { t } from "../i18n/index.ts";
import { listMine, markRead, MARK_READ_MAX_IDS, unreadCount } from "./index.ts";
import {
  detachPush,
  MAX_ENDPOINT_CHARS,
  pushPublicKey,
  refreshPush,
  subscribePush,
  unsubscribePush,
  type PushOwner,
} from "./push.ts";
import { uuidField } from "../nen/uuid.ts";

export const getNotifications = withActor(async (ctx) => {
  const page = parsePage(new URL(ctx.req.url).searchParams);
  const pool = getPool();
  const { companyId, userId } = ctx.actor;
  const [p, unread] = await Promise.all([
    listMine(pool, companyId, userId, page),
    unreadCount(pool, companyId, userId),
  ]);
  return json({ ...p, unread });
});

/** Thân POST /api/app/notifications/read — xuất ra cho hợp đồng OpenAPI. */
export const ReadBody = z.union([
  z.strictObject({ ids: z.array(uuidField()).min(1).max(MARK_READ_MAX_IDS) }),
  z.strictObject({ all: z.literal(true) }),
]);

// Lũy đẳng tự nhiên (đã đọc thì giữ mốc cũ) → không bắt buộc Idempotency-Key.
export const postNotificationsRead = withActor(async (ctx) => {
  const b = ReadBody.parse(await readJson(ctx.req));
  const pool = getPool();
  const { companyId, userId } = ctx.actor;
  const updated = await markRead(pool, companyId, userId, "all" in b ? "all" : b.ids);
  return json({ updated, unread: await unreadCount(pool, companyId, userId) });
});

const Endpoint = z.string().min(1).max(MAX_ENDPOINT_CHARS);
/**
 * Thân POST /api/app/push-subscriptions = `PushSubscription.toJSON()` của trình duyệt. `refresh` = ứng dụng tự gọi lúc mở trên trình duyệt đã bật
 * từ trước (không phải người dùng bấm): chỉ gia hạn đăng ký của mình, không bật mới.
 */
export const PushSubscribeBody = z.object({
  endpoint: Endpoint,
  keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }),
  refresh: z.boolean().optional(),
});
export const PushUnsubscribeBody = z.object({ endpoint: Endpoint });
const PUSH_LIMIT = { bucket: "push.post", max: 30, windowSec: 60 };
const ownerOf = (ctx: ActorRequestContext): PushOwner => ({
  companyId: ctx.actor.companyId,
  userId: ctx.actor.userId,
  sessionId: ctx.session.sessionId,
  requestId: ctx.requestId,
});

export const postPushSubscription = withActor(
  async (ctx) => {
    const b = PushSubscribeBody.parse(await readJson(ctx.req));
    const off = pushPublicKey() === null;
    const owner = ownerOf(ctx);
    if (b.refresh === true) {
      // Máy dùng chung hoặc kênh đã tắt: gỡ luôn, trình duyệt huỷ đăng ký.
      const subscribed = await withTx(async (tx) => {
        if (!off && !ctx.session.shared) return refreshPush(tx, owner, b.endpoint);
        await detachPush(tx, owner, b.endpoint);
        return false;
      });
      return json({ subscribed });
    }
    if (off) throw new AppError("PUSH_DISABLED", 409, t("err.notify.kenhChuaBat"));
    if (ctx.session.shared) throw new AppError("SHARED_DEVICE", 409, t("err.notify.mayDungChung"));
    await withTx((tx) => subscribePush(tx, owner, b));
    return json({ subscribed: true });
  },
  { idempotent: true, rateLimit: PUSH_LIMIT },
);

export const postPushUnsubscribe = withActor(
  async (ctx) => {
    const b = PushUnsubscribeBody.parse(await readJson(ctx.req));
    await withTx((tx) => unsubscribePush(tx, ownerOf(ctx), b.endpoint));
    return json({ subscribed: false });
  },
  { idempotent: true, rateLimit: PUSH_LIMIT },
);
