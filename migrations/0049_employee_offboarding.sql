-- Sửa hồ sơ nhân viên, cho nghỉ việc có ngày hiệu lực (F-001) và sửa dữ liệu khách liên hệ/ứng viên theo yêu cầu (F-003).
-- `version`: chống ghi đè. Trigger tăng ở MỌI đường đổi cột cá nhân (biểu mẫu, lưu giữ, xoá theo yêu cầu, xoay khoá), nên biểu mẫu mở
-- trước lúc dữ liệu bị xoá nhận 409 thay vì ghi lại dữ liệu vừa xoá.
-- `offboarded_at`: lúc hệ thống đã đóng tài khoản, thu hồi vai trò và bỏ ca của người nghỉ việc; NULL = chưa tới ngày hoặc worker chưa chạy.
-- Quyền truy cập không chờ cột này: máy chủ gọi `employment_ended` ở mỗi request và mỗi lần đăng nhập.
-- Đường lùi: cột và trigger vô hại với bản trước, nhưng bản trước KHÔNG chặn đăng nhập theo ngày nghỉ việc và không đóng tài khoản
-- khi tới ngày. Trước khi lùi: vô hiệu tay tài khoản của người có `terminated_on` mà `offboarded_at` còn NULL (docs/ops/RUNBOOK.md).
SET LOCAL lock_timeout = '5s';

ALTER TABLE employee ADD COLUMN version integer NOT NULL DEFAULT 1;
ALTER TABLE employee ADD COLUMN offboarded_at timestamptz;
ALTER TABLE employee ADD CONSTRAINT employee_offboarded_check
  CHECK (offboarded_at IS NULL OR terminated_on IS NOT NULL) NOT VALID;
ALTER TABLE employee VALIDATE CONSTRAINT employee_offboarded_check;
ALTER TABLE inquiry ADD COLUMN version integer NOT NULL DEFAULT 1;
ALTER TABLE job_application ADD COLUMN version integer NOT NULL DEFAULT 1;

-- Nghỉ việc tắt mọi đường vào hệ thống: mọi truy vấn quyết định "tài khoản còn dùng được" gọi hàm này cạnh `disabled_at IS NULL`.
-- `terminated_on` là ngày đầu tiên không còn làm việc, tính theo giờ Việt Nam. Tài khoản không gắn nhân viên → false.
CREATE FUNCTION employment_ended(employee uuid, at timestamptz) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM public.employee e
                  WHERE e.id = employment_ended.employee
                    AND e.terminated_on <= (employment_ended.at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
$$;

CREATE FUNCTION bump_row_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.version := OLD.version + 1;
  RETURN NEW;
END
$$;
CREATE TRIGGER employee_version_bump
  BEFORE UPDATE OF full_name, work_email, phone, phone_enc, hired_on, terminated_on ON employee
  FOR EACH ROW EXECUTE FUNCTION bump_row_version();
CREATE TRIGGER inquiry_version_bump
  BEFORE UPDATE OF name, email, phone, phone_enc, message ON inquiry
  FOR EACH ROW EXECUTE FUNCTION bump_row_version();
CREATE TRIGGER job_application_version_bump
  BEFORE UPDATE OF name, email, phone, phone_enc, cover_letter ON job_application
  FOR EACH ROW EXECUTE FUNCTION bump_row_version();

-- Worker quét người tới ngày nghỉ mà chưa đóng tài khoản (mỗi phút): index một phần gần như luôn rỗng.
CREATE INDEX employee_offboarding_due_idx ON employee (id) WHERE terminated_on IS NOT NULL AND offboarded_at IS NULL;
