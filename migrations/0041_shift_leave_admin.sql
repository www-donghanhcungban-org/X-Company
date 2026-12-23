-- Màn hình quản lý ca và loại nghỉ (F-004, F-005): ngừng dùng thay cho xoá (dữ liệu cũ vẫn trỏ tới) + phiên bản chống ghi đè.
-- Cột mới có mặc định hằng → chỉ đổi catalog, không ghi lại bảng.
-- Đường lùi: ứng dụng bản trước không biết các cột này và chạy nguyên (mẫu/loại đã ngừng dùng hiện lại ở bản trước).
SET LOCAL lock_timeout = '5s';

ALTER TABLE shift_template
  ADD COLUMN active boolean NOT NULL DEFAULT true,
  ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0);

ALTER TABLE leave_type
  ADD COLUMN active boolean NOT NULL DEFAULT true,
  ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0);

-- Lịch ca theo khoảng ngày của cả công ty/phòng ban (màn Ca làm việc).
CREATE INDEX shift_assignment_company_date_idx ON shift_assignment (company_id, business_date);
