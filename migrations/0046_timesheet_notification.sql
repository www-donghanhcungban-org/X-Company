-- Người khai giờ dự án nhận thông báo trong ứng dụng khi giờ được duyệt/từ chối (F-009). Chỉ nới một CHECK; hàng cũ đều hợp lệ nên
-- ADD ... NOT VALID rồi VALIDATE. Triển khai: worker bản mới phải chạy trước hoặc cùng lúc với web bản mới (worker bản cũ đưa sự kiện
-- `requestType: timesheet` vào DLQ).
-- Đường lùi: ứng dụng bản trước đọc được hàng mới (hiện câu chung, không liên kết). Muốn siết lại CHECK thì xoá thông báo có
-- ref_type = 'timesheet_entry' trước rồi thêm lại CHECK như ở 0042.
SET LOCAL lock_timeout = '5s';

ALTER TABLE notification DROP CONSTRAINT notification_ref_type_check;
ALTER TABLE notification ADD CONSTRAINT notification_ref_type_check
  CHECK (ref_type IN ('inquiry', 'job_application', 'task', 'leave_request', 'ot_request', 'attendance_adjustment', 'timesheet_entry')) NOT VALID;
ALTER TABLE notification VALIDATE CONSTRAINT notification_ref_type_check;
