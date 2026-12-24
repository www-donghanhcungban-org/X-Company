// Kênh phụ theo từng sự kiện (`Channel`, mặc định ghi log "đã giao") và người gửi bản gộp tới từng người (`OutboundChannels`: email, Web Push —
// lib/worker/digest-handlers.ts, phần mạng ở adapters/).
// Adapter giả dùng chung một hợp đồng: `deliver` phải lũy đẳng theo `eventId`; kênh tắt (`enabled() === false`) thì
// worker KHÔNG thử và KHÔNG tính lần lỗi — sự kiện giữ `pending`, gửi sau khi kênh bật (ARC-INT-003).
import { log } from "../nen/log.ts";

export interface DeliveryMessage {
  eventId: number;
  topic: string;
  companyId: string | null;
  payload: unknown;
}

export interface Channel {
  readonly name: string;
  enabled(): boolean;
  deliver(msg: DeliveryMessage): Promise<void>;
}

/** Kênh tắt tạm thời: không phải lỗi của sự kiện. */
export class ChannelDisabledError extends Error {
  constructor(readonly channel: string) {
    // i18n-ignore: thông điệp lỗi nội bộ cho vận hành/nhật ký worker, không tới người dùng
    super(`kênh ${channel} đang tắt`);
    this.name = "ChannelDisabledError";
  }
}

/** Lỗi vĩnh viễn (validate/4xx nghiệp vụ): vào DLQ ngay, không retry (BE-JOB-003). */
export class PermanentJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentJobError";
  }
}

/**
 * Chính người nhận này không nhận được nữa (hộp thư không tồn tại, đăng ký push bị từ chối), không phải lỗi vận hành sửa được: nơi gọi đóng
 * việc và thôi gửi cho người nhận đó, không để lại một hàng DLQ ở mỗi bản gộp.
 */
export class RecipientRejectedError extends PermanentJobError {}

/** Kênh mặc định: chỉ ghi log (payload đã được logger che PII/bí mật). */
export const logChannel: Channel = {
  name: "log",
  enabled: () => true,
  deliver: (msg) => {
    log.info("đã giao", { topic: msg.topic, event_id: msg.eventId, company_id: msg.companyId });
    return Promise.resolve();
  },
};

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  /** Phần đầu của Message-ID, ổn định theo sự kiện: gửi lại sau sự cố thì hộp thư nhận ra bản trùng. */
  id: string;
}
export interface MailSender {
  send(m: MailMessage): Promise<void>;
}

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}
export interface PushSender {
  /** "gone" = trình duyệt đã bỏ đăng ký (404/410): nơi gọi xoá đăng ký; `RecipientRejectedError` (bị từ chối hẳn) cũng vậy. */
  send(target: PushTarget, payload: string): Promise<"sent" | "gone">;
}

/** Kênh ra ngoài đã cấu hình; vắng = tắt. */
export interface OutboundChannels {
  mail?: MailSender;
  push?: PushSender;
}
