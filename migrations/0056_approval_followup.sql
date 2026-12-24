-- Theo dõi đơn chờ và việc sau điều chuyển, nghỉ việc.
-- 1) `attendance_adjustment.scope_date`: ngày công của đề nghị sửa công, xác định lúc gửi. Người duyệt là người quản lý nhân viên Ở NGÀY ĐÓ, không
--    phải ở phòng ban hôm nay. NULL chỉ còn ở dòng do ứng dụng bản trước ghi trong lúc triển khai: khi đó xét theo hôm nay như cũ.
-- 2) `approval_due_at`: một công thức hạn xử lý cho hộp duyệt, Tổng quan và vòng nhắc. Số giờ theo loại đơn nằm ở lib/attendance/approvals.ts.
-- 3) Thông báo về nhân viên sắp/đã nghỉ (`employee`) và vai trò cần xem lại sau điều chuyển (`app_user`).
-- 4) Index cho lịch sử quyết định, đọc theo lúc quyết mới nhất trước.
-- Triển khai: worker bản mới chạy trước hoặc cùng lúc với web bản mới (chủ đề thông báo mới).
-- Đường lùi: ứng dụng bản trước không đọc cột, hàm và index mới; thông báo có ref_type mới hiện câu chung, không liên kết. Muốn siết lại CHECK
-- thì xoá các thông báo đó trước.
SET LOCAL lock_timeout = '5s';

ALTER TABLE attendance_adjustment ADD COLUMN scope_date date;
UPDATE attendance_adjustment a
   SET scope_date = COALESCE(
     (SELECT s.business_date FROM attendance_event v JOIN shift_assignment s ON s.id = v.shift_assignment_id WHERE v.id = a.target_event_id),
     (COALESCE(a.new_at, (SELECT v.device_time FROM attendance_event v WHERE v.id = a.target_event_id)) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);

-- Hạn = lúc bắt đầu chờ + số giờ; việc bắt đầu sớm hơn (nghỉ, công tác ngày mai) thì hạn là lúc bắt đầu. Khai sau khi đã nghỉ thì vẫn đủ giờ.
-- `waiting_since` NULL = chưa tới lượt người duyệt (làm thêm chưa có đồng ý) → không có hạn.
CREATE FUNCTION approval_due_at(waiting_since timestamptz, starts_at timestamptz, sla_hours integer) RETURNS timestamptz
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN starts_at > waiting_since THEN LEAST(starts_at, waiting_since + sla_hours * interval '1 hour')
              ELSE waiting_since + sla_hours * interval '1 hour' END
$$;

ALTER TABLE notification DROP CONSTRAINT notification_ref_type_check;
ALTER TABLE notification ADD CONSTRAINT notification_ref_type_check
  CHECK (ref_type IN ('inquiry', 'job_application', 'task', 'leave_request', 'ot_request', 'attendance_adjustment', 'timesheet_entry',
    'project', 'attendance_trip', 'employee', 'app_user')) NOT VALID;
ALTER TABLE notification VALIDATE CONSTRAINT notification_ref_type_check;

CREATE INDEX leave_request_decided_idx ON leave_request (company_id, decided_at DESC) WHERE decided_at IS NOT NULL;
CREATE INDEX ot_request_decided_idx ON ot_request (company_id, decided_at DESC) WHERE decided_at IS NOT NULL;
CREATE INDEX attendance_adjustment_decided_idx ON attendance_adjustment (company_id, decided_at DESC) WHERE decided_at IS NOT NULL;
CREATE INDEX timesheet_entry_decided_idx ON timesheet_entry (company_id, decided_at DESC) WHERE decided_at IS NOT NULL;
CREATE INDEX attendance_trip_decided_idx ON attendance_trip (company_id, decided_at DESC) WHERE decided_at IS NOT NULL;
