# Bảng route và chế độ render

> FE-RENDER-001 · chiến lược và lý do: [ADR-0003](adr/0003-chien-luoc-render.md). Script `scripts/check-routes.ts`
> (trong `npm run check:arch`) so bảng này với cây `app/` (`page.tsx`, `route.ts`): thiếu/thừa/sai URL/sai chế độ = đỏ.
> Thêm route = thêm một hàng trong cùng PR.

Chế độ: **tĩnh** (dựng lúc build, không đọc DB) · **cache dùng chung** (đọc DB, cho phép CDN cache ngắn, không dữ liệu theo người dùng) · **động** (mỗi request; route có xác thực luôn `Cache-Control: no-store`) · **CSR** (vỏ tĩnh, dữ liệu tải ở trình duyệt).

## Website công khai

| Route     | Tệp                                | Chế độ | Lý do                                                           |
| --------- | ---------------------------------- | ------ | --------------------------------------------------------------- |
| `/`       | `app/(public)/page.tsx`            | động   | Đọc CMS từ DB mỗi request (`force-dynamic`), không phiên        |
| `/[...slug]` | `app/(public)/[...slug]/page.tsx` | động   | Trang CMS theo đường dẫn, đọc DB mỗi request, không phiên       |
| `/api/public/applications` | `app/api/public/applications/route.ts` | động | Ghi hồ sơ ứng tuyển; không cache |
| `/api/public/inquiries` | `app/api/public/inquiries/route.ts` | động | Ghi yêu cầu liên hệ; không cache |
| `/api/public/media/[id]` | `app/api/public/media/[id]/route.ts` | động | Ảnh của website; chỉ khi một trang đang hiện dùng ảnh đó, không thì 404; `no-cache` + ETag |
| `/api/public/errors` | `app/api/public/errors/route.ts` | động | Beacon lỗi client (kho lỗi tự host, T-122); cùng nguồn, ≤ 16 KiB, giới hạn tần suất theo IP băm, gắn release, che bí mật/PII; `no-store` |
| `/api/public/rum` | `app/api/public/rum/route.ts` | động | Beacon web-vitals (RUM tự làm, cờ `RUM_ENABLED`, tắt thì 404); cùng nguồn, ≤ 2 KiB, giới hạn tần suất; `no-store` |
| `/api/healthz` | `app/api/healthz/route.ts` | động | Liveness, không chạm DB; `no-store` |
| `/api/metrics` | `app/api/metrics/route.ts` | động | Metric Prometheus (RED + DLQ); bearer `METRICS_TOKEN`, không đặt thì 404; `no-store` |
| `/api/readyz` | `app/api/readyz/route.ts` | động | Readiness: `SELECT 1` có timeout, 503 khi DB lỗi/đang tắt; `no-store` |

## Khu nội bộ (đăng nhập)

| Route                                  | Tệp                                                  | Chế độ | Lý do                                                      |
| -------------------------------------- | ---------------------------------------------------- | ------ | ---------------------------------------------------------- |
| `/app/login`                           | `app/app/login/page.tsx`                             | động   | Form đăng nhập; `force-dynamic`, không cache               |
| `/app/approvals`                       | `app/app/(secure)/approvals/page.tsx`                | động   | Dữ liệu theo người dùng (layout `force-dynamic`)           |
| `/app/approvals/da-xu-ly` | `app/app/(secure)/approvals/da-xu-ly/page.tsx` | động | Lịch sử quyết định trong phạm vi người duyệt, lọc theo loại đơn và 30 ngày |
| `/app/attendance`                      | `app/app/(secure)/attendance/page.tsx`               | động   | Dữ liệu theo người dùng (layout `force-dynamic`)           |
| `/app/cai-dat`                         | `app/app/(secure)/cai-dat/page.tsx`                  | động   | Hướng dẫn cài theo thiết bị (xếp theo User-Agent), cần phiên |
| `/app/dashboard`                       | `app/app/(secure)/dashboard/page.tsx`                | động   | Dữ liệu theo người dùng và phạm vi quyền                   |
| `/app/me`                              | `app/app/(secure)/me/page.tsx`                       | động   | Dữ liệu theo người dùng                                    |
| `/app/quan-ly`                         | `app/app/(secure)/quan-ly/page.tsx`                  | động   | Phân hệ quản lý theo quyền (sổ `app/server/modules.ts`)    |
| `/app/doi-mat-khau` | `app/app/(secure)/doi-mat-khau/page.tsx` | động | Buộc đổi mật khẩu tạm; trang duy nhất mở được khi còn cờ, `force-dynamic` |
| `/app/tim-kiem` | `app/app/(secure)/tim-kiem/page.tsx` | động | Tìm việc, dự án, tài liệu trong quyền đọc |
| `/app/tim-kiem/tim` | `app/app/(secure)/tim-kiem/tim/route.ts` | động | Đích POST của form tìm kiếm: 303 sang `?q=`, không đọc dữ liệu; `no-store` |
| `/app/quan-ly/chi-nhanh` | `app/app/(secure)/quan-ly/chi-nhanh/page.tsx` | động | Chi nhánh theo phạm vi quyền `org.manage` |
| `/app/quan-ly/dia-diem` | `app/app/(secure)/quan-ly/dia-diem/page.tsx` | động | Địa điểm theo phạm vi quyền `org.manage` |
| `/app/quan-ly/nhan-vien` | `app/app/(secure)/quan-ly/nhan-vien/page.tsx` | động | Nhân viên theo phạm vi quyền `employee.manage` |
| `/app/quan-ly/nhan-vien/[id]` | `app/app/(secure)/quan-ly/nhan-vien/[id]/page.tsx` | động | Hồ sơ và phân công một nhân viên (`employee.manage`) |
| `/app/quan-ly/phong-ban` | `app/app/(secure)/quan-ly/phong-ban/page.tsx` | động | Phòng ban theo phạm vi quyền `org.manage` |
| `/app/quan-ly/phong-ban/[id]` | `app/app/(secure)/quan-ly/phong-ban/[id]/page.tsx` | động | Chuyển một phòng ban (`org.manage`) |
| `/app/quan-ly/tai-khoan` | `app/app/(secure)/quan-ly/tai-khoan/page.tsx` | động | Tài khoản theo phạm vi quyền `account.manage` |
| `/app/quan-ly/tai-khoan/[id]` | `app/app/(secure)/quan-ly/tai-khoan/[id]/page.tsx` | động | Vai trò, đặt lại mật khẩu, vô hiệu một tài khoản |
| `/app/cham-qr` | `app/app/(secure)/cham-qr/page.tsx` | động | Trang xác nhận Vào ca/Ra ca sau khi quét QR; token ở fragment, không tới máy chủ khi mở trang |
| `/app/quan-ly/diem-qr/[worksiteId]` | `app/app/(secure)/quan-ly/diem-qr/[worksiteId]/page.tsx` | động | Màn hình QR của địa điểm, tự làm mới theo hạn mã (`attendance.qr_display`) |
| `/app/quan-ly/diem-qr` | `app/app/(secure)/quan-ly/diem-qr/page.tsx` | động | Địa điểm được hiển thị QR; HR đặt yêu cầu bằng chứng vị trí |
| `/app/quan-ly/don-nghi` | `app/app/(secure)/quan-ly/don-nghi/page.tsx` | động | Đơn nghỉ đã duyệt trong phạm vi, huỷ và hoàn phép (`attendance.approve`) |
| `/app/quan-ly/chinh-sach-cong` | `app/app/(secure)/quan-ly/chinh-sach-cong/page.tsx` | động | Ngưỡng chấm công theo ngày hiệu lực (`period.manage`) |
| `/app/quan-ly/han-muc-lam-them` | `app/app/(secure)/quan-ly/han-muc-lam-them/page.tsx` | động | Hạn mức làm thêm theo ngày hiệu lực (`period.manage`) |
| `/app/don-cua-toi/vuot-han-muc` | `app/app/(secure)/don-cua-toi/vuot-han-muc/page.tsx` | động | Gửi đơn làm thêm vượt hạn mức kèm căn cứ |
| `/app/quan-ly/ngay-le` | `app/app/(secure)/quan-ly/ngay-le/page.tsx` | động | Lịch nghỉ lễ của công ty (`period.manage`) |
| `/app/quan-ly/ky-cong/[id]` | `app/app/(secure)/quan-ly/ky-cong/[id]/page.tsx` | động | Chi tiết kỳ: chuyển bước, đối chiếu từng người (`?nv=` mở bảng công để quản lý xác nhận), ngoại lệ, khoá, phiên bản xuất |
| `/app/quan-ly/ky-cong` | `app/app/(secure)/quan-ly/ky-cong/page.tsx` | động | Danh sách kỳ công (HR; người duyệt công chỉ thấy kỳ đang đối chiếu; kế toán chỉ thấy kỳ đã khoá) |
| `/app/quan-ly/lien-he/phan-cong` | `app/app/(secure)/quan-ly/lien-he/phan-cong/page.tsx` | động | Quy tắc phân công liên hệ, quyền `inquiry.manage` |
| `/app/quan-ly/lien-he/[id]` | `app/app/(secure)/quan-ly/lien-he/[id]/page.tsx` | động | Một yêu cầu liên hệ, quyền `inquiry.manage` |
| `/app/quan-ly/lien-he` | `app/app/(secure)/quan-ly/lien-he/page.tsx` | động | Danh sách liên hệ, quyền `inquiry.manage` |
| `/app/quan-ly/loi/[id]` | `app/app/(secure)/quan-ly/loi/[id]/page.tsx` | động | Chi tiết nhóm lỗi, quyền `errors.read` |
| `/app/quan-ly/loi` | `app/app/(secure)/quan-ly/loi/page.tsx` | động | Kho lỗi, quyền `errors.read` |
| `/app/quan-ly/noi-dung/phien-ban/[id]` | `app/app/(secure)/quan-ly/noi-dung/phien-ban/[id]/page.tsx` | động | Soạn, duyệt, xem trước một phiên bản CMS, quyền `cms.edit`/`cms.approve` |
| `/app/quan-ly/noi-dung/[id]` | `app/app/(secure)/quan-ly/noi-dung/[id]/page.tsx` | động | Trang CMS và lịch sử phiên bản, quyền `cms.edit`/`cms.approve` |
| `/app/quan-ly/noi-dung` | `app/app/(secure)/quan-ly/noi-dung/page.tsx` | động | Danh sách trang CMS, quyền `cms.edit`/`cms.approve` |
| `/app/quan-ly/quyen-du-lieu/[id]` | `app/app/(secure)/quan-ly/quyen-du-lieu/[id]/page.tsx` | động | Sửa dữ liệu khách liên hệ/ứng viên theo yêu cầu chỉnh sửa, quyền `privacy.manage` |
| `/app/quan-ly/quyen-du-lieu` | `app/app/(secure)/quan-ly/quyen-du-lieu/page.tsx` | động | Yêu cầu quyền dữ liệu, quyền `privacy.manage` |
| `/app/quan-ly/ung-vien/[id]` | `app/app/(secure)/quan-ly/ung-vien/[id]/page.tsx` | động | Một hồ sơ ứng viên, quyền `application.read` |
| `/app/quan-ly/ung-vien` | `app/app/(secure)/quan-ly/ung-vien/page.tsx` | động | Danh sách hồ sơ ứng viên, quyền `application.read` |
| `/app/tasks`                           | `app/app/(secure)/tasks/page.tsx`                    | động   | Dữ liệu theo người dùng                                    |
| `/app/thong-bao`                        | `app/app/(secure)/thong-bao/page.tsx`                | động   | Dữ liệu theo người dùng                                    |
| `/app/today`                           | `app/app/(secure)/today/page.tsx`                    | động   | Dữ liệu theo người dùng                                    |
| `/app/ca-cua-toi` | `app/app/(secure)/ca-cua-toi/page.tsx` | động | Ca của chính người dùng theo tuần |
| `/app/bang-cong` | `app/app/(secure)/bang-cong/page.tsx` | động | Bảng công của chính người dùng trong kỳ đã mở đối chiếu; xác nhận hoặc báo sai |
| `/app/ke-hoach-tuan` | `app/app/(secure)/ke-hoach-tuan/page.tsx` | động | Kế hoạch tuần của chính người dùng |
| `/app/ke-hoach-tuan/nhom` | `app/app/(secure)/ke-hoach-tuan/nhom/page.tsx` | động | Kế hoạch tuần của nhóm; 404 khi không quản lý dự án nào |
| `/app/don-cua-toi` | `app/app/(secure)/don-cua-toi/page.tsx` | động | Đơn và số dư phép của chính người dùng |
| `/app/quan-ly/ca` | `app/app/(secure)/quan-ly/ca/page.tsx` | động | Lịch ca trong phạm vi `shift.manage` |
| `/app/quan-ly/ca/bo` | `app/app/(secure)/quan-ly/ca/bo/page.tsx` | động | Bỏ giao ca hàng loạt (`shift.manage`) |
| `/app/quan-ly/ca/giao` | `app/app/(secure)/quan-ly/ca/giao/page.tsx` | động | Giao ca hàng loạt (`shift.manage`) |
| `/app/quan-ly/loai-nghi` | `app/app/(secure)/quan-ly/loai-nghi/page.tsx` | động | Loại nghỉ (`leave.type_manage`) |
| `/app/quan-ly/mau-ca` | `app/app/(secure)/quan-ly/mau-ca/page.tsx` | động | Mẫu ca (`shift.manage` cấp công ty) |
| `/app/quan-ly/so-phep` | `app/app/(secure)/quan-ly/so-phep/page.tsx` | động | Số dư và ghi sổ phép (`leave.adjust`) |
| `/app/quan-ly/so-phep/[id]` | `app/app/(secure)/quan-ly/so-phep/[id]/page.tsx` | động | Biến động phép của một nhân viên (`leave.adjust`) |
| `/api/app/attendance/policy` | `app/api/app/attendance/policy/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/attendance/ot-policy` | `app/api/app/attendance/ot-policy/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/leave-requests/[id]/cancel` | `app/api/app/leave-requests/[id]/cancel/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/trip-requests` | `app/api/app/trip-requests/route.ts` | động | Gửi đơn công tác, làm từ xa (của mình hoặc tạo hộ trong phạm vi duyệt), `no-store` |
| `/api/app/ot-requests/[id]/consent` | `app/api/app/ot-requests/[id]/consent/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/attendance/shifts` | `app/api/app/attendance/shifts/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/attendance/shifts/remove` | `app/api/app/attendance/shifts/remove/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/attendance/shifts/[id]/remove` | `app/api/app/attendance/shifts/[id]/remove/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/attendance/shift-templates` | `app/api/app/attendance/shift-templates/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/attendance/shift-templates/[id]` | `app/api/app/attendance/shift-templates/[id]/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/leave-types` | `app/api/app/leave-types/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/leave-types/[id]` | `app/api/app/leave-types/[id]/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/leave-ledger` | `app/api/app/leave-ledger/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/me/requests` | `app/api/app/me/requests/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/me/requests/[type]/[id]/cancel` | `app/api/app/me/requests/[type]/[id]/cancel/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/adjustments`                 | `app/api/app/adjustments/route.ts`                   | động   | API có xác thực, `no-store`                                |
| `/api/app/applications/[id]/files/[fileId]` | `app/api/app/applications/[id]/files/[fileId]/route.ts` | động | Tải tệp hồ sơ ứng viên (quyền `application.read`, ghi audit), `private, no-store` |
| `/api/app/applications/[id]/status` | `app/api/app/applications/[id]/status/route.ts` | động | Chuyển trạng thái hồ sơ (quyền `application.manage`), `no-store` |
| `/api/app/cms/pages/[id]/[action]` | `app/api/app/cms/pages/[id]/[action]/route.ts` | động | Bản nháp mới, đổi đường dẫn, gỡ, khôi phục (quyền `cms.edit`/`cms.approve`), `no-store` |
| `/api/app/cms/pages` | `app/api/app/cms/pages/route.ts` | động | Danh sách/tạo trang CMS, `no-store` |
| `/api/app/cms/media` | `app/api/app/cms/media/route.ts` | động | Tải ảnh của website lên, quyền `cms.edit`, `no-store` |
| `/api/app/cms/media/[id]` | `app/api/app/cms/media/[id]/route.ts` | động | Xem ảnh khi soạn và duyệt, quyền `cms.edit`/`cms.approve`, `no-store` |
| `/api/app/cms/revisions/[id]/[action]` | `app/api/app/cms/revisions/[id]/[action]/route.ts` | động | Lưu, gửi duyệt, duyệt, trả lại, xuất bản, huỷ lịch, `no-store` |
| `/api/app/inquiries/[id]/update` | `app/api/app/inquiries/[id]/update/route.ts` | động | Cập nhật xử lý liên hệ (quyền `inquiry.manage`), `no-store` |
| `/api/app/inquiries/[id]/convert` | `app/api/app/inquiries/[id]/convert/route.ts` | động | Chuyển yêu cầu liên hệ thành dự án, cần `inquiry.manage` và `project.create`, `no-store` |
| `/api/app/inquiry-routes/[id]/delete` | `app/api/app/inquiry-routes/[id]/delete/route.ts` | động | Xoá quy tắc phân công (quyền `inquiry.manage`), `no-store` |
| `/api/app/inquiry-routes` | `app/api/app/inquiry-routes/route.ts` | động | Tạo/đổi quy tắc phân công (quyền `inquiry.manage`), `no-store` |
| `/api/app/applications`                | `app/api/app/applications/route.ts`                  | động   | API có xác thực, `no-store`                                |
| `/api/app/approvals/[type]/[id]/[decision]` | `app/api/app/approvals/[type]/[id]/[decision]/route.ts` | động | API có xác thực, `no-store`                              |
| `/api/app/approvals`                   | `app/api/app/approvals/route.ts`                     | động   | API có xác thực, `no-store`                                |
| `/api/app/attendance/events`           | `app/api/app/attendance/events/route.ts`             | động   | API có xác thực, `no-store`                                |
| `/api/app/attendance/events/[id]/review` | `app/api/app/attendance/events/[id]/review/route.ts` | động | Chấp nhận hoặc bác lần chấm cần xác minh (quyền `attendance.approve`), `no-store` |
| `/api/app/attendance/location-proof` | `app/api/app/attendance/location-proof/route.ts` | động | Bật/tắt yêu cầu bằng chứng vị trí có ngày hiệu lực (quyền `period.manage`), `no-store` |
| `/api/app/attendance/qr/[worksiteId]`  | `app/api/app/attendance/qr/[worksiteId]/route.ts`    | động   | Mã QR theo thời điểm, `no-store`                           |
| `/api/app/auth/login`                  | `app/api/app/auth/login/route.ts`                    | động   | Đặt phiên hoặc trả thử thách TOTP, `no-store`              |
| `/api/app/auth/mfa`                    | `app/api/app/auth/mfa/route.ts`                      | động   | Bước TOTP → đặt phiên đã xác thực hai bước, `no-store`     |
| `/api/app/auth/logout`                 | `app/api/app/auth/logout/route.ts`                   | động   | Huỷ phiên, `no-store`                                      |
| `/api/app/comments`                    | `app/api/app/comments/route.ts`                      | động   | API có xác thực, `no-store`                                |
| `/api/app/errors`                      | `app/api/app/errors/route.ts`                        | động   | Nhóm lỗi của kho lỗi tự host, quyền `errors.read` (sysadmin), `no-store` |
| `/api/app/files/[id]`                  | `app/api/app/files/[id]/route.ts`                    | động   | Tải tệp private, `private, no-store`                       |
| `/api/app/files`                       | `app/api/app/files/route.ts`                         | động   | Tải lên tệp private, `no-store`                            |
| `/api/app/inquiries`                   | `app/api/app/inquiries/route.ts`                     | động   | API có xác thực, `no-store`                                |
| `/api/app/leave-requests`              | `app/api/app/leave-requests/route.ts`                | động   | API có xác thực, `no-store`                                |
| `/api/app/me`                          | `app/api/app/me/route.ts`                            | động   | Thông tin phiên hiện tại, `no-store`                       |
| `/api/app/me/delete` | `app/api/app/me/delete/route.ts` | động | Tự xoá tài khoản của chính mình, xác thực lại (quyền `account.delete_own`), `no-store` |
| `/api/app/notifications/read` | `app/api/app/notifications/read/route.ts` | động | Đánh dấu đã đọc thông báo của chính mình, `no-store` |
| `/api/app/notifications` | `app/api/app/notifications/route.ts` | động | Thông báo trong ứng dụng của chính mình, `no-store` |
| `/api/app/push-subscriptions/delete` | `app/api/app/push-subscriptions/delete/route.ts` | động | Tắt Web Push trên trình duyệt đang dùng, `no-store` |
| `/api/app/push-subscriptions` | `app/api/app/push-subscriptions/route.ts` | động | Bật Web Push trên trình duyệt đang dùng (chỉ của chính mình), `no-store` |
| `/api/app/ot-requests`                 | `app/api/app/ot-requests/route.ts`                   | động   | API có xác thực, `no-store`                                |
| `/api/app/holidays` | `app/api/app/holidays/route.ts` | động | Thêm ngày nghỉ lễ (quyền `period.manage`), `no-store` |
| `/api/app/holidays/remove` | `app/api/app/holidays/remove/route.ts` | động | Bỏ ngày nghỉ lễ (quyền `period.manage`), `no-store` |
| `/api/app/periods/[id]/advance` | `app/api/app/periods/[id]/advance/route.ts` | động | Chuyển kỳ sang bước kế tiếp (quyền `period.manage`), `no-store` |
| `/api/app/periods/[id]/exceptions` | `app/api/app/periods/[id]/exceptions/route.ts` | động | Ngoại lệ của kỳ (quyền `period.manage`), `no-store` |
| `/api/app/periods/[id]/explain` | `app/api/app/periods/[id]/explain/route.ts` | động | Giải trình ngoại lệ (quyền `period.manage`), `no-store` |
| `/api/app/periods/[id]/export` | `app/api/app/periods/[id]/export/route.ts` | động | Tải CSV bảng công theo phiên bản (đọc được kỳ + `export.sensitive`), `private, no-store` |
| `/api/app/periods/[id]/lock` | `app/api/app/periods/[id]/lock/route.ts` | động | Khoá kỳ, phát hành phiên bản 1 (quyền `period.manage`), `no-store` |
| `/api/app/periods/[id]/confirm` | `app/api/app/periods/[id]/confirm/route.ts` | động | Nhân viên xác nhận công của mình; quản lý xác nhận công nhân viên trong phạm vi `attendance.approve`, `no-store` |
| `/api/app/periods/[id]/receipt` | `app/api/app/periods/[id]/receipt/route.ts` | động | Kế toán xác nhận nhận đúng phiên bản xuất (đọc được kỳ + `export.sensitive`), `no-store` |
| `/api/app/periods` | `app/api/app/periods/route.ts` | động | Danh sách/mở kỳ công (`period.manage`; `attendance.approve` chỉ thấy kỳ đang đối chiếu; `period.read_locked` chỉ thấy kỳ đã khoá), `no-store` |
| `/api/app/privacy/requests/[id]/rectify` | `app/api/app/privacy/requests/[id]/rectify/route.ts` | động | Sửa dữ liệu theo yêu cầu chỉnh sửa (quyền `privacy.manage`), `no-store` |
| `/api/app/privacy/requests/[id]/[action]` | `app/api/app/privacy/requests/[id]/[action]/route.ts` | động | Xử lý/xuất dữ liệu yêu cầu chủ thể (quyền `privacy.manage`), `no-store` |
| `/api/app/privacy/requests` | `app/api/app/privacy/requests/route.ts` | động | Danh sách/tạo yêu cầu chủ thể (quyền `privacy.manage`), `no-store` |
| `/api/app/sync`                        | `app/api/app/sync/route.ts`                          | động   | Đồng bộ hàng chờ offline, `no-store`                       |
| `/api/app/tasks/[id]/[action]`         | `app/api/app/tasks/[id]/[action]/route.ts`           | động   | API có xác thực, `no-store`                                |
| `/api/app/tasks`                       | `app/api/app/tasks/route.ts`                         | động   | API có xác thực, `no-store`                                |
| `/api/app/org/branches` | `app/api/app/org/branches/route.ts` | động | Tạo chi nhánh (quyền `org.manage` toàn công ty), `no-store` |
| `/api/app/org/branches/[id]/update` | `app/api/app/org/branches/[id]/update/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/org/departments` | `app/api/app/org/departments/route.ts` | động | Tạo phòng ban (quyền `org.manage` tại phòng ban cha/chi nhánh), `no-store` |
| `/api/app/org/departments/[id]/update` | `app/api/app/org/departments/[id]/update/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/org/departments/[id]/move` | `app/api/app/org/departments/[id]/move/route.ts` | động | Chuyển phòng ban trong cây (quyền `org.manage` ở cả hai đầu), `no-store` |
| `/api/app/org/worksites` | `app/api/app/org/worksites/route.ts` | động | Tạo địa điểm (quyền `org.manage`), `no-store` |
| `/api/app/org/worksites/[id]/update` | `app/api/app/org/worksites/[id]/update/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/org/employees` | `app/api/app/org/employees/route.ts` | động | Tạo nhân viên kèm phân công đầu tiên (quyền `employee.manage`), `no-store` |
| `/api/app/org/employees/[id]/update` | `app/api/app/org/employees/[id]/update/route.ts` | động | Sửa hồ sơ nhân viên (quyền `employee.manage`), `no-store` |
| `/api/app/org/employees/[id]/terminate` | `app/api/app/org/employees/[id]/terminate/route.ts` | động | Đặt ngày nghỉ việc (quyền `employee.manage`), `no-store` |
| `/api/app/org/employees/[id]/cancel-termination` | `app/api/app/org/employees/[id]/cancel-termination/route.ts` | động | Huỷ ngày nghỉ việc trước khi tới ngày (quyền `employee.manage`), `no-store` |
| `/api/app/org/employees/[id]/assignments/cancel` | `app/api/app/org/employees/[id]/assignments/cancel/route.ts` | động | Huỷ phân công chưa tới ngày hiệu lực (quyền `employee.manage`), `no-store` |
| `/api/app/org/employees/[id]/assignments` | `app/api/app/org/employees/[id]/assignments/route.ts` | động | Phân công mới theo ngày hiệu lực (quyền `employee.manage`), `no-store` |
| `/api/app/users` | `app/api/app/users/route.ts` | động | Tạo tài khoản với mật khẩu tạm hiện một lần (quyền `account.manage`), `no-store` |
| `/api/app/users/[id]/disable` | `app/api/app/users/[id]/disable/route.ts` | động | Vô hiệu tài khoản (quyền `account.manage`), `no-store` |
| `/api/app/users/[id]/reset-password` | `app/api/app/users/[id]/reset-password/route.ts` | động | Đặt lại mật khẩu người khác, xác thực lại (quyền `account.manage`), `no-store` |
| `/api/app/grants` | `app/api/app/grants/route.ts` | động | Cấp vai trò theo phạm vi (quyền `access.manage`), `no-store` |
| `/api/app/grants/[id]/revoke` | `app/api/app/grants/[id]/revoke/route.ts` | động | Thu hồi vai trò (quyền `access.manage`), `no-store` |
| `/api/app/grants/[id]/end` | `app/api/app/grants/[id]/end/route.ts` | động | Hẹn vai trò hết hạn (quyền `access.manage`), `no-store` |
| `/api/app/me/password` | `app/api/app/me/password/route.ts` | động | Tự đổi mật khẩu, xác thực lại, cấp phiên mới; `no-store` |
| `/api/app/me/geo-consent` | `app/api/app/me/geo-consent/route.ts` | động | Cấp/rút đồng ý vị trí của chính mình, `no-store` |
| `/app/du-an` | `app/app/(secure)/du-an/page.tsx` | động | Dự án người dùng đọc được |
| `/app/du-an/[id]` | `app/app/(secure)/du-an/[id]/page.tsx` | động | Chi tiết dự án, tiến độ, công việc; 404 khi không đọc được |
| `/app/du-an/[id]/ke-hoach` | `app/app/(secure)/du-an/[id]/ke-hoach/page.tsx` | động | Hạng mục, mốc, baseline trọng số |
| `/app/du-an/[id]/thanh-vien` | `app/app/(secure)/du-an/[id]/thanh-vien/page.tsx` | động | Thành viên dự án |
| `/app/tasks/[id]` | `app/app/(secure)/tasks/[id]/page.tsx` | động | Chi tiết công việc; 404 khi không đọc được dự án |
| `/app/gio-du-an` | `app/app/(secure)/gio-du-an/page.tsx` | động | Giờ dự án của mình và đối chiếu với công theo quyền |
| `/api/app/projects` | `app/api/app/projects/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/projects/[id]/update` | `app/api/app/projects/[id]/update/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/projects/[id]/manager` | `app/api/app/projects/[id]/manager/route.ts` | động | Đổi quản lý dự án khi quản lý đã nghỉ việc, `no-store` |
| `/api/app/projects/[id]/members` | `app/api/app/projects/[id]/members/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/projects/[id]/members/[employeeId]/remove` | `app/api/app/projects/[id]/members/[employeeId]/remove/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/projects/[id]/work-packages` | `app/api/app/projects/[id]/work-packages/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/projects/[id]/milestones` | `app/api/app/projects/[id]/milestones/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/projects/[id]/progress` | `app/api/app/projects/[id]/progress/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/projects/[id]/baselines` | `app/api/app/projects/[id]/baselines/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/milestones/[id]/update` | `app/api/app/milestones/[id]/update/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/baselines/[id]/[decision]` | `app/api/app/baselines/[id]/[decision]/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/tasks/[id]/update` | `app/api/app/tasks/[id]/update/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/tasks/[id]/evidence` | `app/api/app/tasks/[id]/evidence/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/tasks/[id]/evidence-file` | `app/api/app/tasks/[id]/evidence-file/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/tasks/[id]/dependencies` | `app/api/app/tasks/[id]/dependencies/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/tasks/[id]/dependencies/remove` | `app/api/app/tasks/[id]/dependencies/remove/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/tasks/[id]/feedback` | `app/api/app/tasks/[id]/feedback/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/tasks/[id]/checklist` | `app/api/app/tasks/[id]/checklist/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/tasks/[id]/checklist/[itemId]/[op]` | `app/api/app/tasks/[id]/checklist/[itemId]/[op]/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/timesheets` | `app/api/app/timesheets/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/reconcile` | `app/api/app/reconcile/route.ts` | động | API có xác thực, `no-store` |
| `/api/app/search` | `app/api/app/search/route.ts` | động | API có xác thực, `no-store` |
