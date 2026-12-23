-- Màn hình dự án (F-007…F-009): sửa dự án và mốc có khoá lạc quan (W4), từ chối baseline có lý do, hàng chờ duyệt giờ dự án có index.
-- Chỉ thêm cột có mặc định hằng/NULL được và index một phần: không viết lại bảng, dữ liệu cũ giữ nguyên.
-- Đường lùi: ứng dụng bản trước không đọc các cột này và vẫn ghi được (mặc định 1/NULL); gỡ bằng migration "contract" sau.

ALTER TABLE project ADD COLUMN version integer NOT NULL DEFAULT 1;
ALTER TABLE milestone ADD COLUMN version integer NOT NULL DEFAULT 1;
ALTER TABLE plan_baseline ADD COLUMN decision_note text;
-- DB-PERF-001: hộp duyệt đọc phần đang chờ theo (company_id, created_at), cùng dạng index với đơn nghỉ/OT/sửa công (0019).
CREATE INDEX timesheet_entry_pending_idx ON timesheet_entry (company_id, created_at) WHERE status = 'submitted';
