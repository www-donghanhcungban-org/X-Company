-- Buộc đổi mật khẩu tạm ở lần đăng nhập đầu (F-001, day-du-1): tài khoản do quản trị/HR tạo hoặc đặt lại mật khẩu mang cờ này;
-- khi còn cờ, máy chủ chỉ cho đổi mật khẩu và đăng xuất (withActor/requireSession), không chỉ chặn ở giao diện.
-- Chỉ thêm một cột có mặc định hằng (không ghi lại bảng). Tài khoản đang có: false, tức không ai bị buộc đổi vì migration này.
-- Đường lùi: ứng dụng bản trước không đọc cột này → người còn mật khẩu tạm dùng được mọi trang và cờ không tự xoá khi đổi mật khẩu;
-- trước khi lùi, xử lý các dòng còn cờ (đặt lại mật khẩu hoặc chờ họ đổi). Gỡ cột bằng migration "contract" về sau.

ALTER TABLE app_user ADD COLUMN must_change_password boolean NOT NULL DEFAULT false;
