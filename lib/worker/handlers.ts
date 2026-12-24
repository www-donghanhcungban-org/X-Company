// Handler theo topic outbox có trong mã (lib/inquiry, lib/work/tasks) + schema zod cho payload (BE-JOB-007):
// payload chỉ chứa ID/tham số tối thiểu; sai schema → dead ngay. Mỗi topic có HAI consumer (AUD-ARCH-005): (1) thông báo TRONG ỨNG DỤNG
// (D-058, luôn bật, ghi trong giao dịch worker — lib/notify) cho người bị ảnh hưởng, (2) kênh phụ `Channel` (mặc định ghi log); kênh
// phụ tắt hoặc lỗi không hoãn (1).
// Ngoài ra `files.blob_delete` (T-125): xoá blob ở kho tệp SAU khi giao dịch xoá dữ liệu chủ thể đã commit (DB-TX-003).
import { z } from "zod";
import type { Tx } from "../db/index.ts";
import { getStorage, STORAGE_KEY_RE, type Storage } from "../files/storage.ts";
import { addNotifications, usersOfEmployees, usersWhoCan, type RefType } from "../notify/index.ts";
import { isProcessingBlocked } from "../privacy/consent.ts";
import {
  ApprovalRequested,
  approvalRecipients,
  ConsentNeeded,
  consentRecipients,
  REQUEST_REF,
} from "./approval-notice.ts";
import {
  EMPLOYEE_TOPIC,
  EmployeeNotice,
  employeeNoticeRecipients,
  GrantOutdated,
} from "./employee-notice.ts";
import { ChannelDisabledError, logChannel, type Channel } from "./channels.ts";

export interface JobEvent {
  id: number;
  companyId: string | null;
  topic: string;
  attempts: number;
}

export interface Handler<S extends z.ZodType = z.ZodType> {
  /** Tên consumer — khoá khử trùng trong processed_message. */
  consumer: string;
  /** Topic khớp: chuỗi (đúng bằng) hoặc RegExp. */
  match: string | RegExp;
  schema: S;
  /** Số lần thử riêng của topic này; vắng = theo cấu hình worker. */
  maxAttempts?: number;
  /**
   * Tác động NGOÀI giao dịch (gọi mạng: kho tệp S3, API…) — DB-TX-003: worker chạy nó TRƯỚC giao dịch đánh dấu xong, không mở
   * giao dịch và không giữ kết nối pool trong lúc chờ. Ít nhất một lần (worker chết sau effect, trước commit → lượt sau chạy lại)
   * nên PHẢI lũy đẳng. Ném lỗi → thử lại/DLQ như `handle`.
   */
  effect?(payload: z.output<S>, event: JobEvent): Promise<void>;
  /** Chạy trong giao dịch của worker: tác động DB cùng commit với đánh dấu đã xử lý. Ném lỗi → thử lại. */
  handle(tx: Tx, payload: z.output<S>, event: JobEvent): Promise<void>;
}

export class Registry {
  private readonly handlers: Handler[] = [];

  register<S extends z.ZodType>(h: Handler<S>): this {
    this.handlers.push(h as unknown as Handler);
    return this;
  }

  /** Mọi consumer của topic, theo thứ tự đăng ký. */
  findAll(topic: string): Handler[] {
    return this.handlers.filter((h) =>
      typeof h.match === "string" ? h.match === topic : h.match.test(topic),
    );
  }
}

export const InquiryAssigned = z.object({
  inquiryId: z.uuid(),
  code: z.string().min(1).max(64).optional(),
  assigneeUserId: z.uuid(),
});
/** Yêu cầu liên hệ chưa có người phụ trách (không khớp quy tắc phân công). */
export const InquiryReceived = z.object({ inquiryId: z.uuid(), code: z.string().min(1).max(64) });
export const ApplicationReceived = z.object({ applicationId: z.uuid(), code: z.string().min(1).max(64) });
/**
 * Xoá blob của kho tệp sau commit (T-125). Payload CHỈ có khoá lưu trữ (`xx/<40 hex>` ngẫu nhiên lúc ghi — không tên tệp, không id
 * chủ thể, không PII); sai dạng → DLQ ngay (sai schema).
 */
export const BLOB_DELETE_TOPIC = "files.blob_delete";
export const BlobDelete = z.object({ storageKey: z.string().regex(STORAGE_KEY_RE) });

export const TaskNotice = z.object({
  taskId: z.uuid(),
  employeeIds: z.array(z.uuid()).min(1).max(200),
  /** Người thao tác; vắng = nhắc hạn tự động (lib/worker/reminders.ts). */
  byUserId: z.uuid().optional(),
});

/** Đơn nghỉ/OT/sửa công/giờ dự án/công tác đã được quyết định, hoặc đơn đã duyệt bị huỷ → báo người lao động (lib/attendance/scope.ts notifyDecision). */
export const RequestDecided = z.object({
  requestType: z.enum(["leave", "ot", "adjustment", "timesheet", "trip"]),
  requestId: z.uuid(),
  employeeId: z.uuid(),
  byUserId: z.uuid(),
});
/** Chủ thể của payload (liên hệ/ứng viên) đã rút đồng ý hoặc bị hạn chế xử lý? Payload khác → không chặn. */
async function subjectBlocked(tx: Tx, payload: unknown): Promise<boolean> {
  const p = payload as { inquiryId?: unknown; applicationId?: unknown };
  if (typeof p.inquiryId === "string")
    return isProcessingBlocked(tx, "inquiry", p.inquiryId, "inquiry_contact");
  if (typeof p.applicationId === "string")
    return isProcessingBlocked(tx, "job_application", p.applicationId, "job_application");
  return false;
}

interface InApp {
  refType: RefType;
  refId: string;
  code: string | null;
  /** Người nhận (user id) đã lọc: cùng công ty, tài khoản chưa vô hiệu. */
  recipients: (tx: Tx, companyId: string) => Promise<string[]>;
}

/** Thông báo trong ứng dụng theo topic: người bị ảnh hưởng + đối tượng (chỉ id/mã, không PII). */
function inApp(topic: string, payload: unknown): InApp | null {
  if (topic === "inquiry.assigned") {
    const p = payload as z.output<typeof InquiryAssigned>;
    return {
      refType: "inquiry",
      refId: p.inquiryId,
      code: p.code ?? null,
      // AUD-SEC-009: người được phân công phải CÒN quyền inquiry.manage lúc worker xử lý (grant có thể đã bị thu hồi/hết hạn
      // sau khi phân công) — cùng quyết định với usersWhoCan, rồi lọc theo người được phân công (vô hiệu/khác công ty cũng rơi ở đây).
      recipients: async (tx, companyId) =>
        usersWhoCan(tx, "inquiry.manage", { companyId }, new Date(), [p.assigneeUserId]),
    };
  }
  if (topic === "inquiry.received") {
    const p = payload as z.output<typeof InquiryReceived>;
    return {
      refType: "inquiry",
      refId: p.inquiryId,
      code: p.code,
      recipients: (tx, companyId) => usersWhoCan(tx, "inquiry.manage", { companyId }),
    };
  }
  if (topic === "application.received") {
    const p = payload as z.output<typeof ApplicationReceived>;
    return {
      refType: "job_application",
      refId: p.applicationId,
      code: p.code,
      // Ai đang có quyền đọc hồ sơ ứng viên của công ty (cùng quyết định với GET /api/app/applications).
      recipients: (tx, companyId) => usersWhoCan(tx, "application.read", { companyId }),
    };
  }
  if (topic === "approval.requested" || topic === "approval.overdue") {
    const p = payload as ApprovalRequested;
    return {
      // Baseline không có trang riêng: dẫn tới dự án chứa nó.
      ...(p.requestType === "baseline"
        ? { refType: "project" as const, refId: p.projectId }
        : { refType: REQUEST_REF[p.requestType], refId: p.requestId }),
      code: null,
      recipients: (tx, companyId) => approvalRecipients(tx, companyId, p),
    };
  }
  if (topic === "approval.consent_needed") {
    const p = payload as z.output<typeof ConsentNeeded>;
    return {
      refType: "ot_request",
      refId: p.requestId,
      code: null,
      recipients: (tx, companyId) => consentRecipients(tx, companyId, p.requestId),
    };
  }
  if (topic.startsWith("request.")) {
    const p = payload as z.output<typeof RequestDecided>;
    return {
      refType: REQUEST_REF[p.requestType],
      refId: p.requestId,
      code: null,
      recipients: async (tx, companyId) =>
        (await usersOfEmployees(tx, companyId, [p.employeeId])).filter((u) => u !== p.byUserId),
    };
  }
  if (topic === "grant.outdated") {
    const p = payload as z.output<typeof GrantOutdated>;
    return {
      refType: "app_user",
      refId: p.userId,
      code: null,
      recipients: (tx, companyId) => usersWhoCan(tx, "access.manage", { companyId }),
    };
  }
  if (EMPLOYEE_TOPIC.test(topic)) {
    const p = payload as z.output<typeof EmployeeNotice>;
    return {
      refType: "employee",
      refId: p.employeeId,
      code: p.code,
      recipients: (tx, companyId) => employeeNoticeRecipients(tx, companyId, p, topic.endsWith("_team")),
    };
  }
  if (topic.startsWith("task.")) {
    const p = payload as z.output<typeof TaskNotice>;
    return {
      refType: "task",
      refId: p.taskId,
      code: null,
      // Không tự báo mình: lib/work/tasks.ts đã loại nhân viên của người thao tác; loại thêm theo user id cho chắc.
      recipients: async (tx, companyId) =>
        (await usersOfEmployees(tx, companyId, p.employeeIds)).filter((u) => u !== p.byUserId),
    };
  }
  return null;
}

/**
 * Registry mặc định: mọi topic hiện có ghi thông báo trong ứng dụng (cùng giao dịch worker), rồi consumer riêng giao qua `channel`
 * (kênh phụ, mặc định ghi log). Kênh phụ tắt → sự kiện giữ pending CHỈ cho kênh; thông báo trong ứng dụng đã commit và không lặp.
 * `files.blob_delete` xoá blob qua `storage()` (mặc định kho của tiến trình — scripts/worker.ts đăng ký S3 khi FILE_STORAGE=s3).
 */
export function defaultRegistry(
  channel: Channel = logChannel,
  storage: () => Storage = getStorage,
): Registry {
  const registry = new Registry();
  const notify = (consumer: string, match: string | RegExp, schema: z.ZodType) =>
    registry
      .register({
        consumer,
        match,
        schema,
        handle: async (tx, payload, e) => {
          // Chủ thể đã rút đồng ý / bị hạn chế xử lý → bỏ qua sự kiện (CMP-RIGHTS-004): không gửi, đóng việc.
          if (await subjectBlocked(tx, payload)) return;
          const n = inApp(e.topic, payload);
          // Sự kiện không gắn công ty → không xác định được người nhận trong ứng dụng; vẫn giao kênh phụ như trước.
          if (!n || !e.companyId) return;
          await addNotifications(
            tx,
            {
              companyId: e.companyId,
              topic: e.topic,
              refType: n.refType,
              refId: n.refId,
              code: n.code,
              sourceEventId: e.id,
            },
            await n.recipients(tx, e.companyId),
          );
        },
      })
      .register({
        consumer: `channel.${channel.name}`,
        match,
        schema,
        handle: async (tx, payload, e) => {
          if (await subjectBlocked(tx, payload)) return;
          if (!channel.enabled()) throw new ChannelDisabledError(channel.name);
          await channel.deliver({ eventId: e.id, topic: e.topic, companyId: e.companyId, payload });
        },
      });
  notify("notify.inquiry", "inquiry.assigned", InquiryAssigned);
  notify("notify.inquiry_received", "inquiry.received", InquiryReceived);
  notify("notify.application", "application.received", ApplicationReceived);
  notify("notify.request", /^request\.(approved|rejected|cancelled)$/, RequestDecided);
  notify("notify.approval", "approval.requested", ApprovalRequested);
  notify("notify.approval_overdue", "approval.overdue", ApprovalRequested);
  notify("notify.employee", EMPLOYEE_TOPIC, EmployeeNotice);
  notify("notify.grant", "grant.outdated", GrantOutdated);
  notify("notify.consent", "approval.consent_needed", ConsentNeeded);
  notify("notify.task", /^task\.[a-z_]+$/, TaskNotice);
  return registry.register({
    consumer: "files.blob_delete",
    match: BLOB_DELETE_TOPIC,
    schema: BlobDelete,
    // Gọi kho NGOÀI giao dịch; `remove` lũy đẳng ở mọi backend (blob đã mất = xong). Lỗi tạm → thử lại có trần → DLQ; hàng
    // outbox (payload giữ khoá) là dấu vết blob chưa xoá cho vận hành (`outbox_dead_total`).
    effect: (p) => storage().remove(p.storageKey),
    handle: () => Promise.resolve(),
  });
}
