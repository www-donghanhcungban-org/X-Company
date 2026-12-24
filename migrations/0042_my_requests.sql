-- Đơn của tôi (F-005): nhân viên huỷ đề nghị sửa công còn chờ (đơn nghỉ/OT đã có trạng thái cancelled từ 0009) và nhận thông báo
-- trong ứng dụng khi đơn được duyệt/từ chối. Chỉ nới hai CHECK; hàng cũ đều hợp lệ nên ADD ... NOT VALID rồi VALIDATE.
-- Đường lùi: ứng dụng bản trước đọc được giá trị mới (chỉ lọc 'pending'). Muốn siết lại CHECK thì chuyển 'cancelled' về 'rejected'
-- và xoá thông báo có ref_type mới trước.
SET LOCAL lock_timeout = '5s';

ALTER TABLE attendance_adjustment DROP CONSTRAINT attendance_adjustment_status_check;
ALTER TABLE attendance_adjustment ADD CONSTRAINT attendance_adjustment_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')) NOT VALID;
ALTER TABLE attendance_adjustment VALIDATE CONSTRAINT attendance_adjustment_status_check;

ALTER TABLE notification DROP CONSTRAINT notification_ref_type_check;
ALTER TABLE notification ADD CONSTRAINT notification_ref_type_check
  CHECK (ref_type IN ('inquiry', 'job_application', 'task', 'leave_request', 'ot_request', 'attendance_adjustment')) NOT VALID;
ALTER TABLE notification VALIDATE CONSTRAINT notification_ref_type_check;
