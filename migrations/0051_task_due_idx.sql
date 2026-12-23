-- Kế hoạch tuần và lịch công việc (F-007) đọc việc theo khoảng hạn trong công ty (DB-PERF-001). Chỉ thêm index.
-- Đường lùi: ứng dụng bản trước không phụ thuộc index này; gỡ bằng DROP INDEX task_company_due_idx.
SET LOCAL lock_timeout = '5s';

CREATE INDEX task_company_due_idx ON task (company_id, due_date);
