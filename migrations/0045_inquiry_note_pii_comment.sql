-- Ghi chú xử lý liên hệ là văn bản tự do, nay nhập được từ màn hình hộp tiếp nhận: khai vào danh mục PII (DB-SEC-001, khớp
-- docs/privacy/data-map.yaml). Chỉ đổi COMMENT, không đụng dữ liệu.
-- Đường lùi: không cần; bản trước không đọc COMMENT.
COMMENT ON COLUMN inquiry_history.note IS 'PII: ghi chú xử lý, văn bản tự do có thể chứa dữ liệu cá nhân; class=PII; enc=no';
