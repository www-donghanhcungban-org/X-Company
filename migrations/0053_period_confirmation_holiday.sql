-- Đối chiếu kỳ công, xác nhận nhận bản xuất và lịch nghỉ lễ (F-006, SPEC-attendance §Kỳ công). Chỉ thêm bảng và cột.
-- `period_confirmation`: chỉ thêm, dòng mới nhất (id lớn nhất) của mỗi nhân viên và mỗi vai thắng. `line_hash` = SHA-256 các dòng công
-- lúc xác nhận; số liệu đổi thì hash hiện hành khác đi và xác nhận cũ hết giá trị. `exception_refs` = ngoại lệ quản lý đã thấy lúc ghi
-- (chỉ vai quản lý): có ngoại lệ mới ngoài tập này thì xác nhận cũng hết giá trị.
-- `period_receipt`: chỉ thêm, kế toán xác nhận đã nhận đúng phiên bản xuất (phiên bản + SHA-256).
-- `review_deadline`: hạn HR công bố khi mở đối chiếu, chỉ để thông báo. NULL ở kỳ đã qua bước đối chiếu trước bản này: lúc khoá không đòi
-- xác nhận hồi tố (lib/attendance/confirmations.ts).
-- `period_line.day_type`: loại ngày lúc khoá; NULL = ngày thường, hoặc dòng chốt trước bản này.
-- Đường lùi: ứng dụng bản trước chạy nguyên trên schema này, nhưng chuyển bước và khoá không cần xác nhận, và lịch nghỉ lễ không có tác dụng.
SET LOCAL lock_timeout = '5s';

ALTER TABLE attendance_period ADD COLUMN review_deadline date;
ALTER TABLE period_line ADD COLUMN day_type text;
ALTER TABLE period_line ADD CONSTRAINT period_line_day_type_check
  CHECK (day_type IS NULL OR day_type = 'holiday') NOT VALID;
ALTER TABLE period_line VALIDATE CONSTRAINT period_line_day_type_check;

CREATE TABLE period_confirmation (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id uuid NOT NULL,
  period_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  stage text NOT NULL CHECK (stage IN ('employee', 'manager')),
  decision text NOT NULL CHECK (decision IN ('confirmed', 'disputed')),
  note text CHECK (char_length(note) <= 1000),
  line_hash text NOT NULL CHECK (line_hash ~ '^[0-9a-f]{64}$'),
  exception_refs text[],
  actor_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT period_confirmation_refs_check CHECK ((stage = 'manager') = (exception_refs IS NOT NULL)),
  CONSTRAINT period_confirmation_dispute_note_check CHECK (decision <> 'disputed' OR length(trim(coalesce(note, ''))) > 0),
  CONSTRAINT period_confirmation_period_fkey FOREIGN KEY (company_id, period_id)
    REFERENCES attendance_period (company_id, id) ON DELETE RESTRICT,
  CONSTRAINT period_confirmation_employee_fkey FOREIGN KEY (company_id, employee_id)
    REFERENCES employee (company_id, id) ON DELETE RESTRICT
);
-- Dòng mới nhất theo người và vai; index thứ hai phủ khoá ngoại nhân viên.
CREATE INDEX period_confirmation_latest_idx ON period_confirmation (company_id, period_id, employee_id, stage, id DESC);
CREATE INDEX period_confirmation_employee_idx ON period_confirmation (company_id, employee_id);
REVOKE UPDATE, DELETE, TRUNCATE ON period_confirmation FROM xc_app_rw;
COMMENT ON COLUMN period_confirmation.note IS 'PII: ghi chú báo sai công và trả lời, văn bản tự do có thể chứa dữ liệu cá nhân; class=PII; enc=no';

-- Xoá nội dung ghi chú khi hết hạn giữ hồ sơ (lib/privacy/employee-records.ts), cùng khuôn hàm hẹp của 0034: chỉ thay `note` khác NULL
-- bằng `p_mark`, và chỉ của nhân viên ĐÃ ẩn danh (anonymized_at), nên không dùng để sửa lời của người còn hồ sơ. Người gọi ghi audit.
CREATE FUNCTION period_confirmation_erase_notes(p_employees uuid[], p_mark text) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  n integer;
BEGIN
  IF p_employees IS NULL OR length(trim(coalesce(p_mark, ''))) = 0 THEN
    RAISE EXCEPTION 'period_confirmation_erase_notes: cần nhân viên và chữ thay thế' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  UPDATE public.period_confirmation c SET note = p_mark
   WHERE c.note IS NOT NULL AND c.employee_id = ANY(p_employees)
     AND EXISTS (SELECT 1 FROM public.employee e WHERE e.id = c.employee_id AND e.anonymized_at IS NOT NULL);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
REVOKE ALL ON FUNCTION period_confirmation_erase_notes(uuid[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION period_confirmation_erase_notes(uuid[], text) TO xc_app_rw;

CREATE TABLE period_receipt (
  company_id uuid NOT NULL,
  period_id uuid NOT NULL,
  version integer NOT NULL,
  checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
  user_id uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (period_id, version, user_id),
  CONSTRAINT period_receipt_period_fkey FOREIGN KEY (company_id, period_id)
    REFERENCES attendance_period (company_id, id) ON DELETE RESTRICT,
  CONSTRAINT period_receipt_export_fkey FOREIGN KEY (period_id, version)
    REFERENCES period_export (period_id, version) ON DELETE RESTRICT
);
CREATE INDEX period_receipt_period_idx ON period_receipt (company_id, period_id); -- khoá ngoại tới kỳ công
REVOKE UPDATE, DELETE, TRUNCATE ON period_receipt FROM xc_app_rw;

-- Sửa một ngày lễ = bỏ rồi thêm lại (mỗi thao tác có audit), nên ứng dụng không có quyền UPDATE.
CREATE TABLE holiday (
  company_id uuid NOT NULL REFERENCES company (id) ON DELETE RESTRICT,
  holiday_date date NOT NULL,
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 100),
  created_by_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, holiday_date)
);
REVOKE UPDATE, TRUNCATE ON holiday FROM xc_app_rw;
