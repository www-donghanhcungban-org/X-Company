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
| `/app/attendance`                      | `app/app/(secure)/attendance/page.tsx`               | động   | Dữ liệu theo người dùng (layout `force-dynamic`)           |
| `/app/dashboard`                       | `app/app/(secure)/dashboard/page.tsx`                | động   | Dữ liệu theo người dùng và phạm vi quyền                   |
| `/app/me`                              | `app/app/(secure)/me/page.tsx`                       | động   | Dữ liệu theo người dùng                                    |
| `/app/quan-ly`                         | `app/app/(secure)/quan-ly/page.tsx`                  | động   | Phân hệ quản lý theo quyền (sổ `app/server/modules.ts`)    |
| `/app/quan-ly/lien-he/phan-cong` | `app/app/(secure)/quan-ly/lien-he/phan-cong/page.tsx` | động | Quy tắc phân công liên hệ, quyền `inquiry.manage` |
| `/app/quan-ly/lien-he/[id]` | `app/app/(secure)/quan-ly/lien-he/[id]/page.tsx` | động | Một yêu cầu liên hệ, quyền `inquiry.manage` |
| `/app/quan-ly/lien-he` | `app/app/(secure)/quan-ly/lien-he/page.tsx` | động | Danh sách liên hệ, quyền `inquiry.manage` |
| `/app/quan-ly/loi/[id]` | `app/app/(secure)/quan-ly/loi/[id]/page.tsx` | động | Chi tiết nhóm lỗi, quyền `errors.read` |
| `/app/quan-ly/loi` | `app/app/(secure)/quan-ly/loi/page.tsx` | động | Kho lỗi, quyền `errors.read` |
| `/app/quan-ly/noi-dung/phien-ban/[id]` | `app/app/(secure)/quan-ly/noi-dung/phien-ban/[id]/page.tsx` | động | Soạn, duyệt, xem trước một phiên bản CMS, quyền `cms.edit`/`cms.approve` |
| `/app/quan-ly/noi-dung/[id]` | `app/app/(secure)/quan-ly/noi-dung/[id]/page.tsx` | động | Trang CMS và lịch sử phiên bản, quyền `cms.edit`/`cms.approve` |
| `/app/quan-ly/noi-dung` | `app/app/(secure)/quan-ly/noi-dung/page.tsx` | động | Danh sách trang CMS, quyền `cms.edit`/`cms.approve` |
| `/app/quan-ly/quyen-du-lieu` | `app/app/(secure)/quan-ly/quyen-du-lieu/page.tsx` | động | Yêu cầu quyền dữ liệu, quyền `privacy.manage` |
| `/app/quan-ly/ung-vien/[id]` | `app/app/(secure)/quan-ly/ung-vien/[id]/page.tsx` | động | Một hồ sơ ứng viên, quyền `application.read` |
| `/app/quan-ly/ung-vien` | `app/app/(secure)/quan-ly/ung-vien/page.tsx` | động | Danh sách hồ sơ ứng viên, quyền `application.read` |
| `/app/tasks`                           | `app/app/(secure)/tasks/page.tsx`                    | động   | Dữ liệu theo người dùng                                    |
| `/app/thong-bao`                        | `app/app/(secure)/thong-bao/page.tsx`                | động   | Dữ liệu theo người dùng                                    |
| `/app/today`                           | `app/app/(secure)/today/page.tsx`                    | động   | Dữ liệu theo người dùng                                    |
| `/api/app/adjustments`                 | `app/api/app/adjustments/route.ts`                   | động   | API có xác thực, `no-store`                                |
| `/api/app/applications/[id]/files/[fileId]` | `app/api/app/applications/[id]/files/[fileId]/route.ts` | động | Tải tệp hồ sơ ứng viên (quyền `application.read`, ghi audit), `private, no-store` |
| `/api/app/applications/[id]/status` | `app/api/app/applications/[id]/status/route.ts` | động | Chuyển trạng thái hồ sơ (quyền `application.manage`), `no-store` |
| `/api/app/cms/pages/[id]/[action]` | `app/api/app/cms/pages/[id]/[action]/route.ts` | động | Bản nháp mới, đổi đường dẫn, gỡ, khôi phục (quyền `cms.edit`/`cms.approve`), `no-store` |
| `/api/app/cms/pages` | `app/api/app/cms/pages/route.ts` | động | Danh sách/tạo trang CMS, `no-store` |
| `/api/app/cms/revisions/[id]/[action]` | `app/api/app/cms/revisions/[id]/[action]/route.ts` | động | Lưu, gửi duyệt, duyệt, trả lại, xuất bản, huỷ lịch, `no-store` |
| `/api/app/inquiries/[id]/update` | `app/api/app/inquiries/[id]/update/route.ts` | động | Cập nhật xử lý liên hệ (quyền `inquiry.manage`), `no-store` |
| `/api/app/inquiry-routes/[id]/delete` | `app/api/app/inquiry-routes/[id]/delete/route.ts` | động | Xoá quy tắc phân công (quyền `inquiry.manage`), `no-store` |
| `/api/app/inquiry-routes` | `app/api/app/inquiry-routes/route.ts` | động | Tạo/đổi quy tắc phân công (quyền `inquiry.manage`), `no-store` |
| `/api/app/applications`                | `app/api/app/applications/route.ts`                  | động   | API có xác thực, `no-store`                                |
| `/api/app/approvals/[type]/[id]/[decision]` | `app/api/app/approvals/[type]/[id]/[decision]/route.ts` | động | API có xác thực, `no-store`                              |
| `/api/app/approvals`                   | `app/api/app/approvals/route.ts`                     | động   | API có xác thực, `no-store`                                |
| `/api/app/attendance/events`           | `app/api/app/attendance/events/route.ts`             | động   | API có xác thực, `no-store`                                |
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
| `/api/app/ot-requests`                 | `app/api/app/ot-requests/route.ts`                   | động   | API có xác thực, `no-store`                                |
| `/api/app/privacy/requests/[id]/[action]` | `app/api/app/privacy/requests/[id]/[action]/route.ts` | động | Xử lý/xuất dữ liệu yêu cầu chủ thể (quyền `privacy.manage`), `no-store` |
| `/api/app/privacy/requests` | `app/api/app/privacy/requests/route.ts` | động | Danh sách/tạo yêu cầu chủ thể (quyền `privacy.manage`), `no-store` |
| `/api/app/sync`                        | `app/api/app/sync/route.ts`                          | động   | Đồng bộ hàng chờ offline, `no-store`                       |
| `/api/app/tasks/[id]/[action]`         | `app/api/app/tasks/[id]/[action]/route.ts`           | động   | API có xác thực, `no-store`                                |
| `/api/app/tasks`                       | `app/api/app/tasks/route.ts`                         | động   | API có xác thực, `no-store`                                |
