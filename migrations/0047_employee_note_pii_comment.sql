-- Ba cột văn bản tự do về nhân viên chưa có trong danh mục PII (DB-SEC-001, khớp docs/privacy/data-map.yaml).
-- Chỉ đổi COMMENT, không đụng dữ liệu.
-- Đường lùi: không cần; bản trước không đọc COMMENT.
COMMENT ON COLUMN reconciliation_note.note IS 'PII: giải trình chênh lệch giờ, văn bản tự do có thể chứa dữ liệu cá nhân; class=PII; enc=no';
COMMENT ON COLUMN document.title IS 'PII: tiêu đề tài liệu, mặc định là bản sao tên tệp người dùng đặt; class=PII; enc=no';
COMMENT ON COLUMN period_exception_note.note IS 'PII: giải trình ngoại lệ kỳ công, văn bản tự do có thể chứa dữ liệu cá nhân; class=PII; enc=no';
