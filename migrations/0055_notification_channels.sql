-- Kênh ngoài của thông báo (D-005): đăng ký Web Push theo phiên, dấu "đã đưa vào bản gộp" cho từng kênh, và loại đối tượng `project`
-- (baseline chờ duyệt dẫn tới dự án). Chỉ thêm bảng/cột NULL được và nới một CHECK; hàng cũ đều hợp lệ nên ADD ... NOT VALID rồi VALIDATE.
-- `attendance_trip` có trong CHECK để đơn công tác (nhánh khác) dùng được mà không phải định nghĩa lại CHECK này.
-- Triển khai: worker bản mới phải chạy trước hoặc cùng lúc với web bản mới.
-- Đường lùi: ứng dụng bản trước đọc được hàng mới (câu chung, không liên kết) và không biết bảng/cột mới. Muốn siết lại CHECK thì xoá
-- thông báo có ref_type = 'project' trước; bảng và cột gỡ bằng migration "contract" sau.
SET LOCAL lock_timeout = '5s';

ALTER TABLE notification DROP CONSTRAINT notification_ref_type_check;
ALTER TABLE notification ADD CONSTRAINT notification_ref_type_check
  CHECK (ref_type IN ('inquiry', 'job_application', 'task', 'leave_request', 'ot_request', 'attendance_adjustment', 'timesheet_entry',
    'project', 'attendance_trip')) NOT VALID;
ALTER TABLE notification VALIDATE CONSTRAINT notification_ref_type_check;

-- Lúc thông báo được đưa vào bản gộp của kênh; NULL = chưa. Bản gộp chỉ quét thông báo CHƯA ĐỌC của vài ngày gần nhất nên dùng index
-- notification_unread_retention_idx (0030), không cần index mới.
ALTER TABLE notification ADD COLUMN mail_queued_at timestamptz;
ALTER TABLE notification ADD COLUMN push_queued_at timestamptz;

-- Lúc máy chủ thư từ chối hẳn hộp thư của người này (RCPT 5xx); NULL = chưa. Bảy ngày sau đó không gom email cho họ, rồi thử lại.
ALTER TABLE app_user ADD COLUMN mail_rejected_at timestamptz;

-- Một trình duyệt đã bật Web Push (RFC 8030/8291). Gắn với PHIÊN đã bật: đăng xuất, vô hiệu tài khoản, đổi mật khẩu, nghỉ việc hay dọn phiên
-- hết hạn đều xoá phiên → đăng ký mất theo, không nơi nào phải nhớ xoá riêng. Không lưu tên/loại thiết bị.
CREATE TABLE push_subscription (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  user_id uuid NOT NULL,
  session_id uuid NOT NULL,
  endpoint text NOT NULL CHECK (length(endpoint) <= 1000 AND endpoint LIKE 'https://%'),
  p256dh text NOT NULL CHECK (p256dh ~ '^[A-Za-z0-9_-]{87}$'),
  auth text NOT NULL CHECK (auth ~ '^[A-Za-z0-9_-]{22}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT push_subscription_endpoint_key UNIQUE (endpoint),
  CONSTRAINT push_subscription_user_fkey FOREIGN KEY (company_id, user_id) REFERENCES app_user (company_id, id) ON DELETE CASCADE,
  CONSTRAINT push_subscription_session_fkey FOREIGN KEY (session_id) REFERENCES session (id) ON DELETE CASCADE
);
CREATE INDEX push_subscription_user_idx ON push_subscription (company_id, user_id);
CREATE INDEX push_subscription_session_idx ON push_subscription (session_id);
COMMENT ON COLUMN push_subscription.endpoint IS 'PII: địa chỉ Web Push của trình duyệt đã bật thông báo; class=PII; enc=no';
