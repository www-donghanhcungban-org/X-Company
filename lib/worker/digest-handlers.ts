// Gửi bản gộp thông báo qua email và Web Push (D-005). Gọi mạng nằm ở `effect` (ngoài giao dịch, DB-TX-003); phần mạng do adapters/smtp.ts và
// adapters/web-push.ts cung cấp, đăng ký ở scripts/worker.ts. Kênh không có trong cấu hình hoặc đang giờ yên lặng → sự kiện giữ `pending`, không
// tính lần lỗi. Người nhận đọc lại ngay trước khi gửi: đã đọc hết, đã đăng xuất hay hết hiệu lực thì thôi.
import { z } from "zod";
import { getPool } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { appOrigin } from "../nen/config.ts";
import {
  DIGEST_MAIL_TOPIC,
  DIGEST_PUSH_TOPIC,
  dropGoneSubscription,
  isQuietHour,
  mailTarget,
  pushTarget,
} from "../notify/digest.ts";
import { ChannelDisabledError, type OutboundChannels } from "./channels.ts";
import type { Registry } from "./handlers.ts";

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
      effect: async (p, e) => {
        const sender = open("email", channels.mail);
        const to = e.companyId ? await mailTarget(getPool(), e.companyId, p.userId) : null;
        if (!to) return;
        const url = `${appOrigin()}/app/thong-bao`;
        await sender.send({
          to: to.email,
          subject: t("notifications.digest.mailSubject"),
          text: t("notifications.digest.mailBody", { count: to.unread, url }),
          id: `digest-${e.id}`,
        });
      },
      handle: () => Promise.resolve(),
    })
    .register({
      consumer: "digest.push",
      match: DIGEST_PUSH_TOPIC,
      schema: DigestPush,
      effect: async (p, e) => {
        const sender = open("push", channels.push);
        const to = e.companyId ? await pushTarget(getPool(), e.companyId, p.subscriptionId) : null;
        if (!to || !e.companyId) return;
        const result = await sender.send(
          to,
          JSON.stringify({
            title: t("notifications.digest.pushTitle"),
            body: t("notifications.digest.pushBody"),
          }),
        );
        if (result === "gone") await dropGoneSubscription(e.companyId, to.id);
      },
      handle: () => Promise.resolve(),
    });
}
