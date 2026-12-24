# Miền (bounded context) và điểm xuất công khai

> Nguồn sự thật cho ARC-MOD-005/008. Script `scripts/check-domains.ts` (chạy trong `npm run check:arch`) kiểm ba điều:
> (1) mọi thư mục `lib/*` đều được khai ở đây; (2) mọi miền khai ở đây đều có thư mục `lib/<miền>`; (3) import chéo miền (từ `lib/`, `app/`, `scripts/`, `adapters/`, `instrumentation.ts`, `proxy.ts`) chỉ trỏ vào **tệp công khai** đã khai.
> Tên miền bám `docs/design/ARCHITECTURE.md` (mục Nghiệp vụ) và `PROJECT.md`. Thêm miền/tệp công khai = sửa bảng này trong cùng PR.

Cột "Công khai" liệt kê tệp (tương đối `lib/<miền>/`) mà miền khác được import; mặc định `index.ts`. Tests không bị kiểm (được chạm nội bộ).

## Miền nghiệp vụ

| Miền         | Công khai             | Ghi chú                                                          |
| ------------ | --------------------- | ---------------------------------------------------------------- |
| `identity` | `index.ts`, `password.ts`, `routes.ts`, `session.ts`, `bootstrap.ts`, `mfa.ts`, `totp.pure.ts`, `account.ts`, `users.ts`, `user-routes.ts`, `offboarding.ts` | tài khoản, phiên, đăng nhập; xác thực hai bước TOTP (`mfa.ts`; `totp.pure.ts` = lõi thuần RFC 6238 dùng chung server/seed/e2e); `account.ts` = xác thực lại trước thao tác không đảo ngược + xoá tài khoản đăng nhập (T-121); `users.ts`/`user-routes.ts` = quản trị tài khoản (tự kiểm `account.manage`/`access.manage`) và tự đổi mật khẩu |
| `org`        | `index.ts`, `directory.ts`, `routes.ts` | công ty, chi nhánh, phòng ban, nhân viên; `directory.ts` = đọc danh bạ đã lọc phạm vi |
| `authz` | `index.ts`, `grants.ts`, `load.ts` | `can()` — mô-đun thuần                                           |
| `audit`      | `index.ts`            | chuỗi băm kiểm toán                                              |
| `attendance` | `index.ts`, `approvals.ts`, `compute.ts`, `leave-admin.ts`, `my-requests.ts`, `period.ts`, `request-routes.ts`, `shift-routes.ts`, `shifts.ts`, `leave-routes.ts`, `policy-routes.ts`, `ot-policy.ts`, `rest-warnings.ts`, `request-schema.pure.ts`, `routes.ts`, `scope.ts`, `labor-rules.ts`, `labels.ts`, `period-routes.ts`, `period-view.ts`, `policy.ts`, `qr-display.ts`, `review.ts`, `trips.ts`, `period-confirm.ts`, `confirmations.ts`, `holidays.ts` | chấm công; `compute.ts` và `labor-rules.ts` (trần OT, hệ số lương, nghỉ — cấu hình có ngày hiệu lực) là lõi thuần; `request-schema.pure.ts` = schema form dùng chung client+server |
| `work` | `index.ts`, `tasks.ts`, `progress.ts`, `routes.ts`, `project-routes.ts`, `time-routes.ts`, `schemas.ts`, `plan.ts`, `project-read.ts`, `task-read.ts`, `timesheet.ts`, `task-views.ts`, `week-plan.ts`, `checklist.ts` | dự án/công việc/giờ dự án; `progress-compute.ts` là lõi thuần; `*-read.ts` = danh sách đọc đã lọc quyền cho màn hình và API |
| `cms` | `index.ts`, `markdown.ts`, `admin.ts`, `media.ts`, `routes.ts` | nội dung và ảnh website |
| `inquiry` | `index.ts`, `routes.ts`, `schema.pure.ts`, `inbox.ts`, `convert.ts` | liên hệ, tuyển dụng                                              |
| `rum` | `index.ts`, `routes.ts`, `page.pure.ts`, `vitals.pure.ts` | RUM web-vitals tự làm (T-056, D-042): beacon `/api/public/rum`, mẫu theo nhãn trang chuẩn hoá (`page.pure.ts` = lõi thuần, tập nhãn bị chặn; `vitals.pure.ts` = CLS cửa sổ phiên, INP xấp xỉ cho client), gộp p75 cho `/api/metrics` — không dữ liệu cá nhân |
| `errors` | `index.ts`, `routes.ts`, `normalize.pure.ts` | kho lỗi tự host (T-122, PRF-WEB-008): beacon lỗi client `/api/public/errors` + lỗi 500 chưa bắt của server (`lib/http` gọi `recordServerError`) vào bảng `error_group`, gắn release, gom nhóm theo fingerprint, che bí mật/PII; xem qua `/api/app/errors` (`errors.read`). `normalize.pure.ts` = chuẩn hoá khung stack/fingerprint (lõi thuần) |
| `privacy` | `index.ts`, `consent.ts`, `employee-records.ts`, `rectify.ts`, `routes.ts`, `deadlines.ts`, `self-delete.pure.ts` | quyền chủ thể dữ liệu (DSAR), bản ghi đồng ý chỉ thêm, danh mục dữ liệu phải giữ (`retained.ts`); `deadlines.ts` = hạn xử lý theo loại yêu cầu (lõi thuần, D-029); xoá tài khoản tự phục vụ (`self-service.ts`, `erase-employee.ts`; `self-delete.pure.ts` = chuỗi xác nhận dùng chung form/server, T-121) |
| `files` | `index.ts`, `routes.ts`, `sniff.ts`, `storage.ts`, `object-admin.ts`, `documents.ts` | kho tệp private (`storage.ts`: adapter kho tệp — worker xoá blob của chủ thể qua outbox `files.blob_delete`, T-125; `object-admin.ts`: chụp/khôi phục/đọc thử kho đối tượng cho script vận hành, T-126) |
| `crypto` | `index.ts`, `columns.ts`, `file.ts`, `rotate.ts`, `kms.ts` | mã hoá dữ liệu lúc lưu (T-048): AES-256-GCM có AAD + phong bì `v1:<keyId>:…`, chỉ mục mù HMAC, mã hoá tệp theo luồng (khoá tệp bọc bằng khoá chủ), sổ cột PII đã mã hoá (`columns.ts`), backfill/xoay khoá (`rotate.ts`, chạy bằng script). Chỉ dùng `node:crypto`; không import `next/*` |
| `outbox`     | `index.ts`            | hàng đợi sự kiện                                                 |
| `notify` | `index.ts`, `routes.ts`, `digest.ts`, `push.ts` | `digest.ts` = bản gộp cho email/Web Push và giờ yên lặng; `push.ts` = đăng ký Web Push và khoá công khai cho màn hình, kiểm endpoint; thông báo trong ứng dụng (T-080, D-058): worker ghi một hàng/người nhận trong giao dịch xử lý outbox (lũy đẳng), API đọc/đánh dấu đã đọc của chính mình — không PII |
| `worker` | `index.ts`, `retention.ts` | relay outbox (SKIP LOCKED, retry, DLQ), retention; `reminders.ts` = quét báo người duyệt và nhắc hạn; `digest-handlers.ts` = gửi bản gộp qua kênh do `adapters/` cung cấp; `backoff.pure.ts` là lõi thuần; handler có `effect` gọi mạng NGOÀI giao dịch (DB-TX-003) |
| `dashboard`  | `index.ts`            | tổng hợp cho trang điều hành                                     |
| `search` | `index.ts`, `routes.ts` | tìm việc, dự án, tiêu đề tài liệu; quyền lọc trong truy vấn; từ khoá không ghi log |
| `import` | `index.ts` | nhập dữ liệu ban đầu từ CSV qua hàm nghiệp vụ của từng miền; `csv.pure.ts` là lõi thuần; chạy bằng `scripts/import-initial.ts` |
| `today`      | `index.ts`            | màn hình "hôm nay" của nhân viên                                 |
| `site` | `index.ts`, `routes.ts` | cấu hình/ngữ cảnh website công khai                              |

## Hạ tầng dùng chung (không phải miền nghiệp vụ)

| Miền      | Công khai                | Ghi chú                                                  |
| --------- | ------------------------ | -------------------------------------------------------- |
| `db`      | `index.ts`, `migrate.ts` | kết nối, giao dịch, migration runner                     |
| `nen` | `app-error.ts`, `config.ts`, `time.ts`, `health.ts`, `timeouts.ts`, `shutdown.ts`, `env.ts`, `log.ts`, `security-event.ts`, `startup.ts`, `units.ts`, `text.ts`, `pagination.ts`, `date-field.ts`, `uuid.ts` | `AppError`, tiện ích nền, health/readiness, timeout, tắt êm |
| `http`    | `index.ts`, `metrics-route.ts`, `metrics.ts` | `withActor`, phiên, CSRF — cổng từ `app/` vào `lib/`     |
| `web`     | `safe-html.ts`, `theme.ts` | HTML an toàn duy nhất cho DOM sink + `safeUrl()` (FE-SEC-001/002); `theme.ts` SINH từ token (`npm run build:tokens`) |
| `i18n`    | `index.ts`, `client.ts`, `client-app.ts`, `client-site.ts`, `format.ts` | `t(khoá, tham số)` trên `messages/vi.json` (+ `vi.context.json`), định dạng Intl (số/tiền VND/ngày giờ múi VN/danh sách/tương đối) — thuần, dùng ở client + server + `*.pure.ts` |
| `offline` | `index.ts`, `device.ts`, `drafts.pure.ts`, `queue.ts`, `sync-route.ts` | hàng chờ offline — mô-đun thuần; `drafts.pure.ts` = hạn của nháp đơn, trang đăng nhập nạp riêng để không kéo mã hàng chờ |
| `ops` | `index.ts` | cảnh báo vận hành cục bộ (T-046): luật `docs/ops/alerts.json`, kênh đích, bộ đánh giá chạy trong worker (`rules.ts` kiểm luật là mô-đun thuần về I/O mạng) |

## Mô-đun thuần (ARC-MOD-003)

Không import `lib/db`, `pg`, `node:http(s)`, `next/*` (ESLint `no-restricted-imports`, `eslint.config.mjs`):
`lib/attendance/compute.ts`, `lib/attendance/labor-rules.ts`, `lib/work/progress-compute.ts`, `lib/authz/index.ts`, `lib/offline/queue.ts`, mọi `lib/**/*.pure.ts` và `lib/**/pure/**`.
