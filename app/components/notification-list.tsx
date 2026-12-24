import type { ReactNode } from "react";
import Link from "next/link";
import { formatDateTime } from "@/lib/i18n/format";
import { t } from "@/lib/i18n";

/** Thông báo như API trả (chỉ chủ đề + tham chiếu + mã; ngày giờ là Date hoặc chuỗi ISO). */
export interface NotificationRow {
  id: string;
  topic: string;
  ref_type: string;
  ref_id: string;
  code: string | null;
  created_at: Date | string;
  read_at: Date | string | null;
}

// Trang thông báo là server component: chuỗi của đơn từ lấy ở vi.server.json để không vào JS trình duyệt.
const REQUEST_TEXT: Record<string, { approved: string; rejected: string; cancelled?: string }> = {
  leave_request: {
    approved: t("notifications.request.leaveApproved"),
    rejected: t("notifications.request.leaveRejected"),
    cancelled: t("notifications.request.leaveCancelled"),
  },
  ot_request: {
    approved: t("notifications.request.otApproved"),
    rejected: t("notifications.request.otRejected"),
  },
  attendance_adjustment: {
    approved: t("notifications.request.adjustmentApproved"),
    rejected: t("notifications.request.adjustmentRejected"),
  },
  timesheet_entry: {
    approved: t("notifications.request.timesheetApproved"),
    rejected: t("notifications.request.timesheetRejected"),
  },
  attendance_trip: {
    approved: t("notifications.request.tripApproved"),
    rejected: t("notifications.request.tripRejected"),
  },
};

const APPROVAL_TEXT: Record<string, string> = {
  leave_request: t("notifications.approval.leave"),
  ot_request: t("notifications.approval.ot"),
  attendance_adjustment: t("notifications.approval.adjustment"),
  timesheet_entry: t("notifications.approval.timesheet"),
  attendance_trip: t("notifications.approval.trip"),
  project: t("notifications.approval.baseline"),
};

const OVERDUE_TEXT: Record<string, string> = {
  leave_request: t("notifications.overdue.leave"),
  ot_request: t("notifications.overdue.ot"),
  attendance_adjustment: t("notifications.overdue.adjustment"),
  timesheet_entry: t("notifications.overdue.timesheet"),
  attendance_trip: t("notifications.overdue.trip"),
  project: t("notifications.overdue.baseline"),
};

/** Câu mô tả theo chủ đề (không PII: chỉ mã tra cứu). */
export function notificationText(topic: string, code: string | null, refType = ""): string {
  const request = REQUEST_TEXT[refType];
  if (request && topic === "request.approved") return request.approved;
  if (request && topic === "request.rejected") return request.rejected;
  if (request?.cancelled && topic === "request.cancelled") return request.cancelled;
  if (topic === "approval.requested") return APPROVAL_TEXT[refType] ?? t("notifications.text.other");
  if (topic === "approval.overdue") return OVERDUE_TEXT[refType] ?? t("notifications.text.other");
  if (topic === "employee.leaving" && code) return t("notifications.staff.leaving", { code });
  if (topic === "employee.leaving_team" && code) return t("notifications.staff.leavingTeam", { code });
  if (topic === "employee.handover_open" && code) return t("notifications.staff.handoverOpen", { code });
  if (topic === "employee.handover_open_team" && code)
    return t("notifications.staff.handoverOpenTeam", { code });
  if (topic === "grant.outdated") return t("notifications.staff.grantOutdated");
  if (topic === "approval.consent_needed") return t("notifications.approval.consent");
  if (topic === "inquiry.assigned")
    return code
      ? t("notifications.text.inquiryAssigned", { code })
      : t("notifications.text.inquiryAssignedNoCode");
  if (topic === "inquiry.received" && code) return t("notifications.text.inquiryReceived", { code });
  if (topic === "application.received")
    return code ? t("notifications.text.applicationReceived", { code }) : t("notifications.text.other");
  if (topic === "task.assigned") return t("notifications.text.taskAssigned");
  if (topic === "task.feedback") return t("notifications.text.taskFeedback");
  if (topic === "task.due_soon") return t("notifications.text.taskDueSoon");
  if (topic === "task.overdue") return t("notifications.text.taskOverdue");
  if (topic.startsWith("task.")) return t("notifications.text.taskUpdated");
  return t("notifications.text.other");
}

/** Trang đích của đối tượng và chữ trên nút; loại lạ → không liên kết. Trang đích tự kiểm quyền. */
export function notificationTarget(
  refType: string,
  refId: string,
  topic = "",
): { href: string; label: string } | null {
  if (refType === "project")
    return { href: `/app/du-an/${refId}/ke-hoach`, label: t("notifications.approval.openBaseline") };
  if ((topic === "approval.requested" || topic === "approval.overdue") && refType in APPROVAL_TEXT)
    return { href: "/app/approvals", label: t("notifications.approval.open") };
  if (refType === "timesheet_entry")
    return { href: "/app/gio-du-an", label: t("notifications.request.openTimesheets") };
  if (refType in REQUEST_TEXT) return { href: "/app/don-cua-toi", label: t("notifications.request.open") };
  // Quản lý trực tiếp thường không có quyền xem hồ sơ: không đưa liên kết dẫn tới trang 404.
  if (refType === "employee" && !topic.endsWith("_team"))
    return { href: `/app/quan-ly/nhan-vien/${refId}`, label: t("notifications.staff.open") };
  if (refType === "app_user")
    return { href: `/app/quan-ly/tai-khoan/${refId}`, label: t("notifications.staff.openAccount") };
  if (refType === "task") return { href: `/app/tasks/${refId}`, label: t("notifications.openTask") };
  if (refType === "inquiry")
    return { href: `/app/quan-ly/lien-he/${refId}`, label: t("notifications.openInquiry") };
  if (refType === "job_application")
    return { href: `/app/quan-ly/ung-vien/${refId}`, label: t("notifications.openApplication") };
  return null;
}

export interface NotificationsViewProps {
  items: readonly NotificationRow[];
  unread: number;
  /** Nút "đánh dấu tất cả" (client) — chỉ hiện khi còn chưa đọc. */
  markAll?: ReactNode;
  /** Nút đánh dấu một thông báo (client). */
  markOne?: (n: NotificationRow, text: string) => ReactNode;
  prevHref?: string | null;
  nextHref?: string | null;
}

export function NotificationsView({
  items,
  unread,
  markAll,
  markOne,
  prevHref,
  nextHref,
}: NotificationsViewProps) {
  return (
    <>
      <h1>{t("notifications.title")}</h1>
      <p className="muted">
        {unread > 0 ? t("notifications.unreadSummary", { count: unread }) : t("notifications.allRead")}
      </p>
      {unread > 0 && markAll}
      {items.length === 0 ? (
        <p className="muted">{t("notifications.empty")}</p>
      ) : (
        <ul className="list" aria-label={t("notifications.listLabel")}>
          {items.map((n) => {
            const text = notificationText(n.topic, n.code, n.ref_type);
            const target = notificationTarget(n.ref_type, n.ref_id, n.topic);
            const isUnread = n.read_at === null;
            return (
              <li key={n.id} className={isUnread ? "notif notif-unread" : "notif"}>
                {isUnread ? (
                  <span className="badge">{t("notifications.unreadLabel")}</span>
                ) : (
                  <span className="visually-hidden">{t("notifications.readLabel")}</span>
                )}{" "}
                <strong>{text}</strong>
                <br />
                <span className="muted">{formatDateTime(n.created_at)}</span>
                {(target !== null || (isUnread && markOne !== undefined)) && (
                  <div className="row row-actions">
                    {target !== null && (
                      <Link className="btn" href={target.href}>
                        {target.label}
                      </Link>
                    )}
                    {isUnread ? markOne?.(n, text) : null}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {(prevHref != null || nextHref != null) && (
        <nav aria-label={t("notifications.pagerLabel")} className="row row-actions">
          {prevHref != null && (
            <Link className="btn" href={prevHref}>
              {t("notifications.prev")}
            </Link>
          )}
          {nextHref != null && (
            <Link className="btn" href={nextHref}>
              {t("notifications.next")}
            </Link>
          )}
        </nav>
      )}
    </>
  );
}
