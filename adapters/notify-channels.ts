// Dựng kênh gửi ra ngoài từ cấu hình (D-005), gọi ở scripts/worker.ts. Khoá chỉ đọc từ env; chưa đặt → kênh tắt. Đặt một nửa (thiếu SMTP_FROM,
// thiếu một khoá VAPID) đã bị module env chặn lúc khởi động (requiredWhen).
import { appOrigin } from "../lib/nen/config.ts";
import { env } from "../lib/nen/env.ts";
import type { OutboundChannels } from "../lib/worker/index.ts";
import { smtpSender } from "./smtp.ts";
import { webPushSender } from "./web-push.ts";

export function outboundChannelsFromEnv(): OutboundChannels {
  const [url, from] = [env("SMTP_URL"), env("SMTP_FROM")];
  const [publicKey, privateKey] = [env("VAPID_PUBLIC_KEY"), env("VAPID_PRIVATE_KEY")];
  return {
    ...(url !== undefined && from !== undefined ? { mail: smtpSender({ url, from }) } : {}),
    ...(publicKey !== undefined && privateKey !== undefined
      ? { push: webPushSender({ publicKey, privateKey, subject: appOrigin() }) }
      : {}),
  };
}
