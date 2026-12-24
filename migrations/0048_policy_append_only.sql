-- Chính sách chấm công và hạn mức làm thêm nay sửa được qua ứng dụng (F-004, F-005): phiên bản ĐÃ có hiệu lực không sửa, không xoá
-- được kể cả ghi tay (sự kiện công và đơn làm thêm trỏ tới nó). Bản hẹn cho tương lai còn đổi được, đó là cách sửa lịch.
-- Hàng cũ đều hợp lệ (chưa có đường nào trong ứng dụng ghi số âm) nên ADD ... NOT VALID rồi VALIDATE.
-- Đường lùi: ứng dụng bản trước chạy nguyên trên schema này (chỉ thêm phiên bản hoặc đổi bản hẹn). Muốn gỡ: migration mới bỏ hai
-- trigger attendance_policy_guard_trg và ot_policy_guard_trg, hàm policy_guard, hai CHECK, rồi GRANT DELETE lại cho xc_app_rw.
SET LOCAL lock_timeout = '5s';

REVOKE DELETE, TRUNCATE ON attendance_policy, ot_policy FROM xc_app_rw;

CREATE FUNCTION policy_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  effective boolean;
BEGIN
  IF TG_TABLE_NAME = 'ot_policy' THEN
    -- Hạn mức làm thêm xét theo ngày nghiệp vụ (giờ Việt Nam): bản của hôm nay đã có hiệu lực.
    effective := OLD.valid_from <= (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  ELSE
    effective := OLD.valid_from <= now();
  END IF;
  IF effective THEN
    RAISE EXCEPTION '% đã có hiệu lực, chỉ thêm phiên bản mới', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF NEW.valid_from <> OLD.valid_from OR NEW.company_id <> OLD.company_id THEN
    RAISE EXCEPTION '% không đổi được ngày hiệu lực hoặc công ty', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER attendance_policy_guard_trg BEFORE UPDATE OR DELETE ON attendance_policy
  FOR EACH ROW EXECUTE FUNCTION policy_guard();
CREATE TRIGGER ot_policy_guard_trg BEFORE UPDATE OR DELETE ON ot_policy
  FOR EACH ROW EXECUTE FUNCTION policy_guard();

ALTER TABLE ot_policy ADD CONSTRAINT ot_policy_limits_check CHECK (
  max_ot_day_minutes >= 0 AND max_total_day_minutes > 0 AND max_month_minutes >= 0 AND max_year_minutes >= 0) NOT VALID;
ALTER TABLE ot_policy VALIDATE CONSTRAINT ot_policy_limits_check;
ALTER TABLE attendance_policy ADD CONSTRAINT attendance_policy_thresholds_check CHECK (
  clock_skew_max_sec >= 0 AND offline_max_age_sec >= 0 AND future_tolerance_sec >= 0 AND qr_clock_leeway_sec >= 0
  AND duplicate_window_sec >= 0) NOT VALID;
ALTER TABLE attendance_policy VALIDATE CONSTRAINT attendance_policy_thresholds_check;
