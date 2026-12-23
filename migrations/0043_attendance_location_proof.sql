-- Cờ chính sách "cần bằng chứng vị trí" (R-002, day-du-6): từ ngày hiệu lực, lần chấm không qua mã QR và không có toạ độ được lưu
-- vào diện cần xác minh (NO_LOCATION_PROOF). Mặc định TẮT: mọi chính sách hiện có giữ nguyên hành vi.
-- Mặc định là hằng nên chỉ đổi catalog, không ghi lại bảng.
--
-- Đường lùi: bản ứng dụng trước không đọc cột này, chạy nguyên trên schema này (coi như tắt).
ALTER TABLE attendance_policy ADD COLUMN require_location_proof boolean NOT NULL DEFAULT false;
