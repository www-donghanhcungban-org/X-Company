-- Đơn công tác, làm từ xa (SPEC-attendance §Công tác và làm từ xa) và bình luận trên đơn nghỉ, làm thêm, sửa công.
-- `attendance_trip`: đơn có người phụ trách; duyệt xong thì lần chấm trong các ngày đó không bị nghi sai địa điểm. Hai đơn chờ hoặc đã
-- duyệt của một nhân viên không chồng ngày: chặn ở DB để hai lần gửi cùng lúc cũng không lọt. `reason`, `decision_note` là văn bản tự do,
-- xoá khi hết hạn giữ hồ sơ (lib/privacy/employee-records.ts).
-- `comment.object_type`: chỉ nới tập giá trị, hàng cũ đều hợp lệ nên ADD ... NOT VALID rồi VALIDATE.
-- Đường lùi: bản trước không biết bảng mới và không đọc bình luận của đơn, chạy nguyên; lần chấm nhận trong lúc lùi lại bị nghi như cũ.
-- Gỡ bằng migration "contract" sau khi không còn bản nào ghi: DROP TABLE attendance_trip; xoá bình luận của đơn rồi siết lại CHECK.
SET LOCAL lock_timeout = '5s'; -- khoá ngoại khoá bảng employee, CHECK khoá bảng comment trong chốc lát

CREATE TABLE attendance_trip (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('business_trip', 'remote')),
  start_date date NOT NULL,
  end_date date NOT NULL,
  reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 1000),
  responsible_employee_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  decided_by_user_id uuid,
  decided_at timestamptz,
  decision_note text,
  created_by_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, id),
  CONSTRAINT attendance_trip_employee_fkey FOREIGN KEY (company_id, employee_id) REFERENCES employee (company_id, id) ON DELETE RESTRICT,
  CONSTRAINT attendance_trip_responsible_fkey FOREIGN KEY (company_id, responsible_employee_id) REFERENCES employee (company_id, id) ON DELETE RESTRICT,
  CONSTRAINT attendance_trip_days_check CHECK (end_date >= start_date AND end_date - start_date < 31),
  CONSTRAINT attendance_trip_responsible_check CHECK (responsible_employee_id <> employee_id),
  CONSTRAINT attendance_trip_not_self_check CHECK (decided_by_user_id IS NULL OR decided_by_user_id <> created_by_user_id),
  CONSTRAINT attendance_trip_decided_check CHECK (status NOT IN ('approved', 'rejected') OR (decided_by_user_id IS NOT NULL AND decided_at IS NOT NULL)),
  CONSTRAINT attendance_trip_overlap_excl EXCLUDE USING gist (employee_id WITH =, daterange(start_date, end_date, '[]') WITH &&)
    WHERE (status IN ('pending', 'approved'))
);
CREATE INDEX attendance_trip_employee_idx ON attendance_trip (employee_id, company_id, start_date);
CREATE INDEX attendance_trip_responsible_idx ON attendance_trip (responsible_employee_id, company_id);
CREATE INDEX attendance_trip_pending_idx ON attendance_trip (company_id, created_at) WHERE status = 'pending';

ALTER TABLE comment DROP CONSTRAINT comment_object_type_check;
ALTER TABLE comment ADD CONSTRAINT comment_object_type_check
  CHECK (object_type IN ('task', 'project', 'leave_request', 'ot_request', 'attendance_adjustment')) NOT VALID;
ALTER TABLE comment VALIDATE CONSTRAINT comment_object_type_check;
