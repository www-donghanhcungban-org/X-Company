# Kiến trúc — X-Company (G4)

> ADR-0001 (stack) · D-004 (một ứng dụng) · Cập nhật 2026-12-23

## C4 mức 1 — Bối cảnh
```text
[Khách truy cập] --HTTPS--> [X-Company web]  <--HTTPS-- [Nhân viên / Quản lý / HR (trình duyệt, PWA)]
                                 |   \
                          [PostgreSQL]  [Kho tệp private (adapter: đĩa → S3-compatible)]
                                 |
                 [Worker: outbox → thông báo trong ứng dụng, xoá blob]  --> [SMTP] [Web Push]  (tắt khi chưa có khoá)
                 Xuất bảng công CSV  --> [Hệ lương/kế toán hiện có] (tệp, không API ở P0)
```

## C4 mức 2 — Container & module
| Container | Công nghệ | Trách nhiệm |
|---|---|---|
| Web (Next.js) | App Router, RSC + route handler | `app/(public)` website · `app/app` khu nội bộ/PWA · `app/api/public/*` (liên hệ, tuyển dụng) · `app/api/app/*` (nội bộ) |
| Proxy | `proxy.ts` (Next 16) | header bảo mật/CSP, chuyển hướng chưa đăng nhập; **không** là nơi kiểm quyền (kiểm ở route) |
| Nghiệp vụ | `lib/<miền>` TS thuần | `identity`, `org`, `authz`, `audit`, `attendance`, `work`, `cms`, `inquiry`, `files`, `notify`, `privacy`, … (danh sách đủ: `docs/architecture/domains.md`) — hàm nhận `tx` + `actor`, không đọc request |
| DB | PostgreSQL 17 | `migrations/NNNN_*.sql` append-only; role ứng dụng không phải owner/superuser |
| Worker | `scripts/worker.ts` (Node, `npm run worker`) + `lib/worker/` | **đã có (T-029):** lấy `outbox_event` `FOR UPDATE SKIP LOCKED`, handler theo topic + schema zod, backoff mũ có jitter (tối đa 5 lần), DLQ (`status='dead'`), khử trùng `processed_message`; ghi thông báo trong ứng dụng (`lib/notify`), xoá blob (`files.blob_delete`); mỗi topic nhiều consumer, mỗi consumer một giao dịch: kênh phụ (mặc định ghi log) tắt hoặc lỗi không hoãn thông báo trong ứng dụng. Email và Web Push có làn riêng (`runLoops`) nên máy chủ ngoài treo cũng không chặn các việc khác. Mỗi phút quét đơn/baseline chờ duyệt, việc tới hạn (`reminders.ts`) và gom bản gộp email/Web Push (`lib/notify/digest.ts`; giờ yên lặng 21:00–07:00; phần mạng ở `adapters/smtp.ts`, `adapters/web-push.ts`). Retention: `npm run retention:run` (D-016) |
| SW | `public/sw.js` | cache tĩnh, fallback offline (`public/offline.html` + `offline.js` tự chấm công vào cùng hàng chờ); hàng chờ ở IndexedDB do trang quản lý |

Luật lớp (kiểm bằng ESLint `no-restricted-imports`): `app/**` → `lib/**` qua `lib/http` (handler bọc `withActor`);
`lib/**` không import `next/*` hay `app/**`; mô-đun thuần (tính ca, tiến độ, quyền, `*.pure.ts` — danh sách ở `eslint.config.mjs`) không import `lib/db`.

## Dòng một request ghi
`route handler` → `withActor` (phiên, CSRF, rate limit, request_id) → zod parse → `withTx(async tx => { can() → nghiệp vụ → audit.append(tx) → outbox.add(tx) })` → JSON.
Mọi lỗi nghiệp vụ là `AppError(code, http)`; không lộ stack ra client.

## Lược đồ dữ liệu (nhóm → bảng; chi tiết trong migrations)
| Nhóm | Bảng |
|---|---|
| Tổ chức & danh tính | company, branch, department, worksite, employee, employment_history, app_user, session, role_grant, login_attempt, mfa_challenge, mfa_failure |
| Kiểm toán & nền | audit_event (chuỗi băm), outbox_event, processed_message, idempotency_record, api_rate_window, daily_counter, error_group, rum_sample |
| Chấm công | shift_template, shift_assignment, attendance_policy, attendance_event, attendance_adjustment, leave_type, leave_ledger, leave_request, ot_policy, ot_request, attendance_period, period_line, period_exception_note, period_export, period_confirmation, period_receipt, holiday |
| Công việc | project, project_member, work_package, task, task_collaborator, task_evidence, task_checklist_item, task_history, task_dependency, milestone, plan_baseline, timesheet_entry, reconciliation_note |
| Tệp & trao đổi | file_object, document, document_version, comment, notification, push_subscription |
| Website & liên hệ | cms_page, cms_revision, cms_redirect (tin tuyển dụng là trang CMS), inquiry, inquiry_history, inquiry_route, job_application, public_rate_event |
| Riêng tư | consent_record, data_subject_request, processing_restriction, subject_file |

Quy ước: khoá chính `uuid` (sinh ở DB `gen_random_uuid()`); bảng nghiệp vụ có `company_id NOT NULL` (trừ bảng con lấy phạm vi công ty qua bảng cha:
`period_line`, `period_export`, `period_exception_note` → `attendance_period`; `task_collaborator` → `task`) và khoá ngoại
quan trọng gồm `company_id` (ràng buộc phạm vi công ty); thời điểm `timestamptz` UTC; ngày nghiệp vụ `date` +
múi giờ (`shift_template.tz`); tiền (nếu có ở P1) `numeric(18,2)` + `currency`; khối lượng kèm đơn vị.

## Thư mục
```text
app/(public)/…        website            app/app/…   nội bộ + PWA        app/api/{public,app}/…  route
lib/<miền>/           nghiệp vụ          migrations/ SQL                 tests/{unit,db,http}/   node:test
e2e/                  Playwright         scripts/    migrate, worker, test-db, verify-audit-chain, kms-dev, backup-offsite
adapters/             client mạng KMS, kho tệp S3 (lib/ không có client mạng — DB-TX-003); công cụ tải về ở .tools/ (docs/ops/tools.md)
docs/{specs,adr,design,g0,autopilot}/
```

## Môi trường
dev (Postgres cục bộ do `scripts/with-test-db.sh` dựng bằng `initdb` khi không có Docker) · test (CI service `postgres:17`) ·
staging/production (tự host PM2 như XBOSS — `docs/ops/RUNBOOK.md`). Bí mật qua biến môi trường, mẫu ở
`.env.example`, không commit giá trị.
