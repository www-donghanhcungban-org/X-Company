-- AUD-DATA-013a: attendance_event_erase_geo_subject (0034) xoá toạ độ GPS của một nhân viên mà không kiểm có yêu cầu xoá nào của
-- người đó — role ứng dụng gọi thẳng là xoá được dữ liệu của bất kỳ ai (cùng lớp với AUD-DATA-006/0031).
-- Sửa: CREATE OR REPLACE cùng chữ ký, thân như 0034 + từ chối khi không có yêu cầu xoá (data_subject_request, kind = 'delete') đang
-- mở cho đúng công ty + nhân viên. Cả hai đường gọi (HR hoàn tất yêu cầu, nhân viên tự xoá) đều có yêu cầu đang mở trong CÙNG giao
-- dịch và chỉ đóng nó sau khi xoá xong. Quyền EXECUTE, SECURITY DEFINER, search_path, cờ xc.geo_erase giữ nguyên.
-- Đường lùi: migration mới CREATE OR REPLACE lại thân 0034 (không đổi dữ liệu); ứng dụng bản trước chạy nguyên.
CREATE OR REPLACE FUNCTION attendance_event_erase_geo_subject(p_company uuid, p_employee uuid) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  SET xc.geo_erase = 'on'
AS $$
DECLARE
  n integer;
BEGIN
  IF p_company IS NULL OR p_employee IS NULL THEN
    RAISE EXCEPTION 'attendance_event_erase_geo_subject: cần công ty và nhân viên' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.data_subject_request r
     WHERE r.company_id = p_company AND r.subject_type = 'employee' AND r.subject_id = p_employee
       AND r.kind = 'delete' AND r.status IN ('received', 'in_progress')) THEN
    RAISE EXCEPTION 'attendance_event_erase_geo_subject: không có yêu cầu xoá đang mở của nhân viên này'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.attendance_event e
     SET geo_enc = NULL, geo_lat = NULL, geo_lng = NULL, geo_accuracy_m = NULL, geo_captured_at = NULL
   WHERE e.id IN (
     SELECT a.id FROM public.attendance_event a
      WHERE a.company_id = p_company AND a.employee_id = p_employee
        AND num_nonnulls(a.geo_enc, a.geo_lat, a.geo_lng, a.geo_accuracy_m, a.geo_captured_at) > 0
      FOR UPDATE);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
