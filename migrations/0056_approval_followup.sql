-- Theo dõi đơn chờ và việc sau điều chuyển, nghỉ việc.
-- 1) `attendance_adjustment.scope_date`: ngày công của đề nghị sửa công, xác định lúc gửi. Người duyệt là người quản lý nhân viên Ở NGÀY ĐÓ, không
--    phải ở phòng ban hôm nay. NULL chỉ còn ở dòng do ứng dụng bản trước ghi trong lúc triển khai: khi đó xét theo hôm nay như cũ.
-- 2) `approval_due_at`: một công thức hạn xử lý cho hộp duyệt, Tổng quan và vòng nhắc. Số giờ theo loại đơn nằm ở lib/attendance/approvals.ts.
-- 3) Thông báo về nhân viên sắp/đã nghỉ (`employee`) và vai trò cần xem lại sau điều chuyển (`app_user`).
-- 4) Index cho lịch sử quyết định, đọc theo lúc quyết mới nhất trước.
-- 5) `leave_request.cancelled_at/cancelled_by_user_id`: người và lúc huỷ đơn ĐÃ duyệt, tách khỏi người và lúc duyệt. NULL với đơn tự huỷ lúc
--    còn chờ và đơn do ứng dụng bản trước huỷ trong lúc triển khai.
-- 6) Ứng dụng đọc được ngày áp migration: vòng nhắc quá hạn tính từ ngày áp 0056 với đơn đã quá hạn từ trước đó.
-- Triển khai: worker bản mới chạy trước hoặc cùng lúc với web bản mới (chủ đề thông báo mới).
-- Đường lùi: ứng dụng bản trước không đọc cột, hàm và index mới; thông báo có ref_type mới hiện câu chung, không liên kết. Muốn siết lại CHECK
-- thì xoá các thông báo đó trước.
SET LOCAL lock_timeout = '5s';

-- leave_request trước attendance_adjustment: đúng thứ tự ứng dụng đang chạy đọc hai bảng khi gửi đơn; ngược lại thì khoá chéo.
ALTER TABLE leave_request ADD COLUMN cancelled_at timestamptz, ADD COLUMN cancelled_by_user_id uuid;
UPDATE leave_request r
   SET cancelled_at = l.occurred_at, cancelled_by_user_id = l.actor_user_id
  FROM audit_event l
 WHERE l.object_type = 'leave_request' AND l.object_id = r.id::text AND l.action = 'leave.cancel' AND l.result = 'ok'
   AND r.status = 'cancelled' AND r.decided_at IS NOT NULL;

ALTER TABLE attendance_adjustment ADD COLUMN scope_date date;
-- Như `businessDateOf`: ngày của ca có khoảng nhận chấm chứa lần chấm (ca đêm ra sáng hôm sau vẫn là ngày hôm trước), không có ca thì ngày lịch.
-- Nhiều ca cùng chứa → vào: ca bắt đầu gần nhất; nghỉ: ca đang diễn ra; ra: ca đầu, sang ca sau khi đã quá giờ bắt đầu của nó 30 phút (hoặc nửa
-- ca, nếu ca ngắn). Khác mã ở hai chỗ hiếm: không xét lần vào đang mở, và hai ca CHỒNG giờ nhau cũng theo luật 30 phút.
UPDATE attendance_adjustment a
   SET scope_date = COALESCE(
     (SELECT s.business_date FROM attendance_event v JOIN shift_assignment s ON s.id = v.shift_assignment_id WHERE v.id = a.target_event_id),
     (SELECT w.business_date
        FROM (SELECT s.business_date, t.early_grace_minutes, t.late_grace_minutes, (s.business_date + t.start_time) AT TIME ZONE t.tz AS starts,
                     (s.business_date + t.end_time + CASE WHEN t.end_time <= t.start_time THEN interval '1 day' ELSE interval '0' END)
                       AT TIME ZONE t.tz AS ends
                FROM shift_assignment s JOIN shift_template t ON t.id = s.shift_template_id
               WHERE s.company_id = a.company_id AND s.employee_id = a.employee_id
                 AND s.business_date BETWEEN (c.at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1 AND (c.at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 1) w
       WHERE c.at BETWEEN w.starts - make_interval(mins => w.early_grace_minutes) AND w.ends + make_interval(mins => w.late_grace_minutes)
       ORDER BY CASE c.kind WHEN 'in' THEN GREATEST(c.at - w.starts, w.starts - c.at)
                            WHEN 'out' THEN CASE WHEN c.at - w.starts > LEAST(interval '30 minutes', (w.ends - w.starts) / 2)
                                                 THEN c.at - w.starts ELSE interval '10 days' + (w.starts - c.at) END
                            ELSE GREATEST(w.starts - c.at, c.at - w.ends, interval '0') END, w.starts
       LIMIT 1),
     (c.at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
  FROM (SELECT x.id, COALESCE(x.new_at, v.device_time) AS at, COALESCE(x.new_kind, v.kind) AS kind
          FROM attendance_adjustment x LEFT JOIN attendance_event v ON v.id = x.target_event_id) c
 WHERE c.id = a.id;

GRANT SELECT (name, applied_at) ON schema_migrations TO xc_app_rw;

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

CREATE INDEX leave_request_decided_idx ON leave_request (company_id, (COALESCE(cancelled_at, decided_at)) DESC) WHERE decided_at IS NOT NULL;
CREATE INDEX ot_request_decided_idx ON ot_request (company_id, decided_at DESC) WHERE decided_at IS NOT NULL;
CREATE INDEX attendance_adjustment_decided_idx ON attendance_adjustment (company_id, decided_at DESC) WHERE decided_at IS NOT NULL;
CREATE INDEX timesheet_entry_decided_idx ON timesheet_entry (company_id, decided_at DESC) WHERE decided_at IS NOT NULL;
CREATE INDEX attendance_trip_decided_idx ON attendance_trip (company_id, decided_at DESC) WHERE decided_at IS NOT NULL;
