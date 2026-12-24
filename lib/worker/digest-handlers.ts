// Gửi bản gộp thông báo qua email và Web Push (D-005). Gọi mạng nằm ở `effect` (ngoài giao dịch, DB-TX-003); phần mạng do adapters/smtp.ts và
// adapters/web-push.ts cung cấp, đăng ký ở scripts/worker.ts. Kênh không có trong cấu hình hoặc đang giờ yên lặng → sự kiện giữ `pending`, không
// tính lần lỗi. Người nhận đọc lại ngay trước khi gửi: đã đọc hết, đã đăng xuất hay hết hiệu lực thì thôi.
import { z } from "zod";
import { getPool } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { appOrigin } from "../nen/config.ts";
import { log } from "../nen/log.ts";
import {
  DIGEST_MAIL_TOPIC,
  DIGEST_PUSH_TOPIC,
  dropSubscription,
  isQuietHour,
  mailTarget,
  pushTarget,
  rejectMailbox,
} from "../notify/digest.ts";
import { ChannelDisabledError, RecipientRejectedError, type OutboundChannels } from "./channels.ts";
import type { Registry } from "./handlers.ts";

/**
 * Máy chủ thư hay dịch vụ push hỏng vài giờ rồi hồi phục thì bản gộp vẫn đi. Với backoff trần 15 phút (backoff.pure.ts), 30 lần thử trải ra
 * khoảng 3 đến 6 giờ; quá đó mới vào DLQ.
 */
const DIGEST_MAX_ATTEMPTS = 30;

const DigestMail = z.object({ userId: z.uuid() });
const DigestPush = z.object({ subscriptionId: z.uuid() });

export function registerDigests(
  registry: Registry,
  channels: OutboundChannels,
  now: () => Date = () => new Date(),
): Registry {
  /** Sự kiện gom trước giờ yên lặng mà tới lượt (thử lại, worker nghỉ) trong giờ đó cũng phải chờ. */
  const open = <T>(name: string, sender: T | undefined): T => {
    if (sender === undefined || isQuietHour(now())) throw new ChannelDisabledError(name);
    return sender;
  };
  return registry
    .register({
      consumer: "digest.mail",
      match: DIGEST_MAIL_TOPIC,
      schema: DigestMail,
      maxAttempts: DIGEST_MAX_ATTEMPTS,
      effect: async (p, e) => {
        const sender = open("email", channels.mail);
        const to = e.companyId ? await mailTarget(getPool(), e.companyId, p.userId, now()) : null;
        if (!to || !e.companyId) return;
        const url = `${appOrigin()}/app/thong-bao`;
        try {
          await sender.send({
            to: to.email,
            subject: t("notifications.digest.mailSubject"),
            text: t("notifications.digest.mailBody", { count: to.unread, url }),
            id: `digest-${e.id}`,
          });
        } catch (err) {
          if (!(err instanceof RecipientRejectedError)) throw err;
          log.warn("hộp thư từ chối bản gộp — tạm ngừng gửi email cho người này", { user_id: p.userId, err });
          await rejectMailbox(e.companyId, p.userId, now());
        }
      },
      handle: () => Promise.resolve(),
    })
    .register({
      consumer: "digest.push",
      match: DIGEST_PUSH_TOPIC,
      schema: DigestPush,
      maxAttempts: DIGEST_MAX_ATTEMPTS,
      effect: async (p, e) => {
        const sender = open("push", channels.push);
        const to = e.companyId ? await pushTarget(getPool(), e.companyId, p.subscriptionId) : null;
        if (!to || !e.companyId) return;
        const payload = JSON.stringify({
          title: t("notifications.digest.pushTitle"),
          body: t("notifications.digest.pushBody"),
        });
        const result = await sender.send(to, payload).catch((err: unknown) => {
          if (!(err instanceof RecipientRejectedError)) throw err;
          log.warn("dịch vụ push từ chối đăng ký — xoá đăng ký", { subscription_id: to.id, err });
          return "gone" as const;
        });
        if (result === "gone") await dropSubscription(e.companyId, to.id);
      },
      handle: () => Promise.resolve(),
    });
}
