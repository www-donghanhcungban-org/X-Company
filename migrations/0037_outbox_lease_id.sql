-- Dấu chủ sở hữu lượt thuê của outbox. Trước đây mọi UPDATE kết thúc (done/pending/dead) chỉ lọc `status = 'processing'`: worker A
-- quá hạn thuê vẫn ghi đè được việc worker B đã lấy lại → hàng `dead` giả dù B đã xử lý xong. Mỗi lượt lấy việc sinh một
-- `lease_id` mới; chỉ worker còn giữ đúng dấu mới được gia hạn/kết thúc việc (lib/worker/index.ts). Không dùng `attempts`
-- làm dấu vì giá trị đó lặp lại được (kênh tắt trừ 1, redrive đặt lại 0).
-- Cột cho phép NULL, không mặc định → chỉ đổi catalog, không ghi lại bảng.
--
-- Đường lùi: ứng dụng bản trước không biết cột này, chạy nguyên trên schema này (chỉ mất phần bảo vệ). Gỡ cột bằng migration
-- "contract" sau khi không còn bản nào dùng.
ALTER TABLE outbox_event ADD COLUMN lease_id uuid;
