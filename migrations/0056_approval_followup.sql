-- `leave_request.cancelled_at/cancelled_by_user_id`: người và lúc huỷ đơn ĐÃ duyệt, tách khỏi người và lúc duyệt; index cho lịch sử quyết định, đọc
-- theo lúc quyết mới nhất trước. NULL với đơn tự huỷ lúc còn chờ và đơn do ứng dụng bản trước huỷ trong lúc triển khai (docs/ops/RUNBOOK.md mục
-- Deploy: chạy lại câu UPDATE sau khi web đã lên bản mới).
-- Chỉ đụng leave_request: ứng dụng khoá bảng này và attendance_adjustment theo cả hai chiều (khoá kỳ đọc đơn nghỉ trước, duyệt sửa công ở kỳ đã
-- khoá giữ đơn sửa công trước), nên một giao dịch giữ cả hai bảng thì khoá chéo. Phần còn lại ở 0057.
-- Tên tệp này là mốc của vòng nhắc quá hạn (lib/worker/reminders.ts): đơn đã quá hạn từ trước thì tính từ ngày áp.
-- Đường lùi: ứng dụng bản trước không đọc hai cột và index này.
SET LOCAL lock_timeout = '5s';

ALTER TABLE leave_request ADD COLUMN cancelled_at timestamptz, ADD COLUMN cancelled_by_user_id uuid;
UPDATE leave_request r
   SET cancelled_at = l.occurred_at, cancelled_by_user_id = l.actor_user_id
  FROM audit_event l
 WHERE l.object_type = 'leave_request' AND l.object_id = r.id::text AND l.action = 'leave.cancel' AND l.result = 'ok'
   AND r.status = 'cancelled' AND r.decided_at IS NOT NULL;

CREATE INDEX leave_request_decided_idx ON leave_request (company_id, (COALESCE(cancelled_at, decided_at)) DESC) WHERE decided_at IS NOT NULL;
