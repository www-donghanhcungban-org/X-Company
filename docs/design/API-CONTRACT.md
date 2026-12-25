# API-CONTRACT — X-Company (G4)

> Cập nhật 2026-12-23. Phiên bản API nội bộ: `v1` ngầm định theo đường dẫn `/api/app/*` (cùng triển khai với web).

## Nguồn sự thật: `docs/api/openapi.json`
Hợp đồng HTTP máy đọc được (OpenAPI 3.1) là **nguồn duy nhất** cho endpoint, kiểu dữ liệu, tham số, mã trạng thái và lỗi (BE-API-001, BASE-DOC-007). Tệp được SINH, không sửa tay: `npm run -s gen:openapi` (`scripts/gen-openapi.ts`) dựng từ registry route↔hàm xử lý và schema zod thật của các route (`z.toJSONSchema`). Văn xuôi dưới đây chỉ **bổ sung** ý đồ, lý do và các điểm OpenAPI không nói được; chỗ nào lệch thì openapi đúng.
- `npm run -s check:openapi` (nằm trong `check:arch`): sinh lại trong bộ nhớ và so với tệp đã commit (đỏ khi lệch — chạy `gen:openapi` rồi commit); kiểm cấu trúc OpenAPI 3.1 tối thiểu (openapi/info/paths, `$ref` resolve, `operationId` duy nhất, mọi response có mô tả, mọi path param được khai báo); mọi `route.ts` dưới `app/api` có mặt trong registry (đủ, không thừa, đúng phương thức, đúng hàm xử lý); cờ `Idempotency-Key` khớp mã.
- `npm run -s check:api-breaking` (job `pr-policy`, QA-INT-007): so tệp hiện tại với `origin/main`; đỏ khi xoá path/method, bỏ response code, đổi kiểu/xoá thuộc tính response, thêm field bắt buộc vào request, thu hẹp enum request. Thêm thì được. Cố ý phá vỡ: `breakingApproved: "<lý do>"` ở mục registry (ra `x-breaking-approved` ở operation) hoặc `REMOVAL_APPROVALS` khi xoá operation. Không có bản gốc/không có git → bỏ qua.
- Thêm route: thêm mục vào registry ở `scripts/gen-openapi.ts` (cùng `ROUTE_PATTERNS`, `docs/ROUTES.md`, `tests/http/authz-coverage.ts`), schema request lấy từ zod (xuất schema ra khỏi `routes.ts`, không chép tay), chạy `gen:openapi`.

## Quy ước
- JSON UTF-8; thời điểm ISO 8601 UTC (`Z`); ngày nghiệp vụ `YYYY-MM-DD`; id là UUID.
- Lỗi: `{"error": {"code": "SNAKE_UPPER", "message": "<tiếng Việt cho người dùng>", "details"?: {...}}, "request_id": "..."}`.
  HTTP (mã trong ngoặc là ví dụ; danh sách đủ theo route ở `docs/api/openapi.json`): 400 sai định dạng (đầu vào không qua được Zod, tham số phân trang; mã `VALIDATION`, hoặc `IDEMPOTENCY_KEY_REQUIRED` khi thiếu header — các mã `*_REQUIRED` khác như `QR_REQUIRED`, `OT_CONSENT_REQUIRED`, `EVIDENCE_REQUIRED` là 422 nghiệp vụ) · 401 chưa đăng nhập · 403 không có quyền · 404 không thấy (cả khi không có quyền đọc) · 409 xung đột (`VERSION_CONFLICT`, `INVALID_STATE`, `IDEMPOTENCY_CONFLICT`, `IDEMPOTENCY_IN_PROGRESS`, `SELF_APPROVAL`) · 422 vi phạm nghiệp vụ (`VALIDATION` do `lib/` ném khi đầu vào đúng định dạng nhưng sai luật nghiệp vụ, các mã nghiệp vụ riêng như `*_REQUIRED`, `QR_INVALID`, `INVALID_REFERENCE`, `WEAK_PASSWORD`; và `IDEMPOTENCY_KEY_REUSED`) · 429 giới hạn (`RATE_LIMITED`, kèm `Retry-After`).
- Ghi: header `x-csrf-token` (route nội bộ); `Idempotency-Key` bắt buộc với lệnh có thể gửi lại (xem mục Idempotency).
- Phân trang (XC-PERF-006, `lib/nen/pagination.ts`): mọi GET danh sách nhận `?limit=&offset=`. `limit` mặc định **50**, tối đa **200**; `offset` mặc định 0, tối đa **10.000**. Giá trị ngoài khoảng hoặc không phải số nguyên thập phân (`0`, âm, `abc`, `1e3`, `1.5`, rỗng) → **400 `VALIDATION`** (không kẹp ngầm, để client biết mình xin quá mức). Phản hồi: `{ items, limit, offset, next_offset }` (`next_offset` = `null` khi hết). Sắp xếp luôn có khoá phụ duy nhất (`id`) để trang không trùng/sót. Áp dụng: `/api/app/tasks`, `/tasks/:id/evidence`, `/projects`, `/timesheets`, `/approvals` (quyền lọc trong SQL, hạn gần nhất trước), `/attendance/shifts`, `/periods`, `/periods/:id/exceptions`, `/me/requests`, `/cms/pages`, `/inquiries`, `/applications`, `/privacy/requests`, `/comments`, `/notifications`, `/errors`. Route danh sách mới bắt buộc dùng `parsePage` + `toPage`. Chưa chọn keyset: dữ liệu mỗi công ty ở mức M, offset có trần đủ; đổi sang keyset khi một danh sách vượt ~10.000 dòng.

## Idempotency và giới hạn tần suất (ARC-INT-001, BE-API-008, BE-REL-006)
Cài ở `lib/http/idempotency.ts`, bật qua `withActor(handler, { idempotent: true, rateLimit })`; bảng `idempotency_record`, `api_rate_window` (migration 0020).
- **Áp dụng** (header `Idempotency-Key` BẮT BUỘC): mọi POST `/api/app/*` trừ các route ở dòng "Không áp" (route nào khai header này: xem openapi). Khoá 8–255 ký tự in được (không khoảng trắng), nên là UUID v4 mới cho mỗi thao tác.
- **Không áp** (đã idempotent theo bản ghi, giữ cơ chế riêng): `/attendance/events` (header `Idempotency-Key` bắt buộc, cùng luật ký tự với guard chung nhưng trần 100 theo CHECK của bảng, UNIQUE trong DB), `/sync` (khoá = `id` từng bản ghi hàng chờ), form công khai (`submission_id`), `/auth/*`, `/notifications/read` (đánh dấu lại không đổi gì).
- **Phạm vi khoá**: `(company_id, user_id, key)` — khoá của người này vô nghĩa với người khác. `request_hash` = HMAC-SHA256(khoá dẫn từ `SESSION_SECRET`; method + route + body chuẩn hoá: khoá JSON sắp xếp; multipart băm trường + nội dung tệp) — có khoá vì body có thể chứa mật khẩu (xác thực lại).
- **Kết quả**: thiếu/sai định dạng → 400 `IDEMPOTENCY_KEY_REQUIRED` · cùng khoá + cùng hash → phát lại đúng status/body đã lưu (header `Idempotent-Replayed: true`), không ghi lần hai · cùng khoá khác hash (payload hoặc route) → 422 `IDEMPOTENCY_KEY_REUSED` · đang xử lý → 409 `IDEMPOTENCY_IN_PROGRESS` (`Retry-After: 1`). Chỉ phản hồi 2xx được lưu; lỗi nhả khoá để sửa payload rồi gửi lại. Lưu 24 giờ (`expires_at`; hàng hết hạn coi như không có, job dọn: T-029). `processing` quá 120 giây (tiến trình chết) cho chạy lại.
- **Giới hạn**: phản hồi lưu ở giao dịch riêng ngay sau commit nghiệp vụ (handler tự mở giao dịch); tiến trình chết đúng giữa hai commit có thể ghi trùng một lần sau khi hết 120 giây.
- **Giới hạn tần suất** theo `user_id`, cửa sổ cố định 60 giây, đếm ở DB (đúng khi nhiều instance): `/files` và `/tasks/:id/evidence-file` (chung nhóm đếm) 60, `/comments` 60, `/search` 60, `/sync` 60, `/attendance/events` 60 lượt/phút (bucket riêng; lượt bị từ chối vì body sai vẫn được đếm); đơn nghỉ, làm thêm (cả đồng ý), sửa công, công tác, huỷ đơn của mình, giờ dự án, giải trình giờ, phản hồi và checklist của việc: 60, **chung một nhóm đếm**; duyệt đơn 120; giao và bỏ ca hàng loạt 30; ghi sổ phép 30; khoá kỳ 10; xuất bảng công 10 → 429 `RATE_LIMITED` + `Retry-After` (giây tới hết cửa sổ).
- **Client** (`app/components/api.ts`): mỗi POST tự sinh khoá; lỗi mạng/timeout/5xx/409/429 giữ khoá cho lần gửi lại cùng route + cùng nội dung; thành công hoặc 4xx rõ ràng thì bỏ khoá. Nút gửi vô hiệu + `aria-busy` khi đang gửi.

## Công khai (không xác thực)
| Phương thức | Đường dẫn | Mô tả |
|---|---|---|
| POST | /api/public/inquiries | Gửi liên hệ → 201 `{code}` (S-WEB-01), gửi lại cùng `submission_id` → 200; `source` dài quá 300 ký tự được cắt, không từ chối |
| POST | /api/public/applications | Nộp hồ sơ tuyển dụng → 201 `{code}`; `job_slug` không phải tin đang công khai (lạ, nháp, hẹn giờ, đã gỡ) → 404 |
| GET | /api/public/media/:id | Ảnh của website; không trang đang hiện nào dùng → 404 |
| POST | /api/public/errors | Beacon lỗi phía trình duyệt vào kho lỗi tự host |
| POST | /api/public/rum | Beacon web-vitals; `RUM_ENABLED` tắt → 404 |

## Vận hành
| Phương thức | Đường dẫn | Mô tả |
|---|---|---|
| GET | /api/healthz · /api/readyz | liveness (không chạm DB) · readiness (kiểm DB, 503 khi lỗi) |
| GET | /api/metrics | Prometheus; bearer `METRICS_TOKEN`, không đặt → 404 |

## Nội bộ
| Phương thức | Đường dẫn | Quyền |
|---|---|---|
| POST | /api/app/auth/login · /auth/mfa | — (chưa có phiên; `mfa` là bước TOTP) |
| POST | /api/app/auth/logout | phiên |
| GET | /api/app/me | phiên |
| POST | /api/app/me/password · /me/delete | chính chủ, xác thực lại; `password` dùng được khi còn mật khẩu tạm |
| GET · POST | /api/app/me/requests · /me/requests/:type/:id/cancel | chính chủ; huỷ được khi còn chờ duyệt |
| GET · POST | /api/app/notifications · /notifications/read | thông báo của chính mình |
| POST | /api/app/push-subscriptions · /push-subscriptions/delete | bật/tắt Web Push của trình duyệt đang dùng; chỉ của chính mình, gắn phiên |
| POST | /api/app/org/{branches,departments,worksites} · /org/departments/:id/move (kèm `expected_parent_id`) | `org.manage` tại chi nhánh/phòng ban |
| POST | /api/app/org/employees · /org/employees/:id/assignments (kèm `current_id`) | `employee.manage` tại phòng ban (cả nơi đi và nơi đến) |
| POST | /api/app/org/employees/:id/assignments/cancel (`current_id`, `reason`) | `employee.manage` tại nơi hiện tại, phòng ban sẽ bỏ và phòng ban mở lại; chỉ phân công chưa tới ngày hiệu lực, không thì 409 `INVALID_STATE` |
| POST | /api/app/org/employees/:id/update (kèm `version`) | `employee.manage` tại nơi hiện tại của nhân viên; tự sửa ngày vào làm của mình → 409 `SELF_APPROVAL` |
| POST | /api/app/org/employees/:id/terminate · /:id/cancel-termination (kèm `version`) | `employee.manage` tại nơi hiện tại; người có vai trò quản trị hệ thống cần `access.manage`; chính mình → 409 `SELF_ACCOUNT`, quản trị cuối cùng → 409 `LAST_SYSADMIN` |
| POST | /api/app/users · /users/:id/{disable,reset-password} | `account.manage` trong phạm vi; HR bị chặn với vai trò cao hơn (SPEC-identity-org) |
| POST | /api/app/grants · /grants/:id/revoke | `access.manage` (sysadmin) |
| POST | /api/app/grants/:id/end (`valid_to`, `reason`) | `access.manage`; chỉ rút ngắn hạn, thời điểm ở tương lai |
| POST | /api/app/attendance/events | chính chủ (`self`) — body `{kind, source, device_time?, queued?, device?, qr?, geo?, worksite_id?}` (`source` = `qr`, `gps` hoặc `kiosk`) + `Idempotency-Key`; bỏ `device_time` = giờ máy chủ (chỉ trực tuyến) |
| POST | /api/app/me/geo-consent | chính chủ, phiên gắn hồ sơ nhân viên — body `{consent, seen?}` + `Idempotency-Key`; cấp khi cờ tắt → 409 `GEO_DISABLED`, rút lúc nào cũng được |
| POST | /api/app/attendance/events/:id/review (`decision`: `accept` \| `reject`, `note`) | `attendance.approve` trong phạm vi, ≠ chủ lần chấm; chỉ lần chấm đang `needs_review` (khác → 409); kỳ đã khoá → cần `period.manage`; gửi lặp `/attendance/events` sau khi bác → `status: rejected` |
| GET | /api/app/attendance/qr/:worksiteId | `attendance.qr_display` |
| GET | /api/app/attendance/shifts?from&to&employee | ca của mình (`self`) hoặc trong phạm vi `shift.manage` |
| POST | /api/app/attendance/shifts · /shifts/remove · /shifts/:id/remove | `shift.manage` theo phòng ban của nhân viên ở ngày của ca; kỳ đã khoá → 409 `PERIOD_LOCKED`, ca có sự kiện công → 409 `SHIFT_HAS_EVENTS`, chồng giờ → 409 `SHIFT_OVERLAP`, ca của chính mình từ hôm nay về trước → 409 `SELF_APPROVAL`; giao ca trả thêm cảnh báo nghỉ (`rest_note`, `rest_warnings`), không chặn |
| POST | /api/app/attendance/shift-templates · /:id (kèm `version`) | `shift.manage` cấp công ty |
| POST | /api/app/attendance/location-proof | `period.manage` — bật/tắt yêu cầu bằng chứng vị trí có ngày hiệu lực; ngày chạm kỳ đã khoá → 409 `PERIOD_LOCKED` |
| GET · POST | /api/app/attendance/policy · /attendance/ot-policy (POST kèm `tag` lấy từ GET) | `period.manage` — ngưỡng chấm công, hạn mức làm thêm theo ngày hiệu lực; lịch đã đổi → 409 `VERSION_CONFLICT`, ngày chạm kỳ đã khoá → 409 `PERIOD_LOCKED`, hạn mức cao hơn luật → 422 `OT_POLICY_OVER_LAW` |
| POST | /api/app/leave-types · /:id (kèm `version`) | `leave.type_manage` (hr) |
| POST | /api/app/leave-ledger | `leave.adjust` (hr), lý do bắt buộc, không tự ghi cho mình |
| POST | /api/app/leave-requests · /ot-requests · /adjustments | `self`; `employee_id` của người khác (tạo hộ) → `attendance.approve` trên người đó, người tạo không duyệt được, làm thêm chờ người đó đồng ý (`consent: true` → 422); đơn làm thêm vượt hạn mức phải kèm `exception_basis`, và chỉ người có `attendance.ot_exception` duyệt được |
| POST | /api/app/leave-requests/:id/cancel | `attendance.approve` trong phạm vi, ≠ chủ đơn và người tạo; lý do bắt buộc, hoàn phép; kỳ đã khoá → cần `period.manage` |
| POST | /api/app/trip-requests (`kind`: `business_trip` \| `remote`, `start_date`, `end_date`, `reason`, `responsible_employee_id`, `employee_id?`) | `self`, hoặc `attendance.approve` trên nhân viên khi tạo hộ; chồng ngày → 409 `TRIP_OVERLAP`, ngày thuộc kỳ đã khoá → 422 `PERIOD_LOCKED`; duyệt qua `/approvals/trip/:id/:decision` |
| POST | /api/app/ot-requests/:id/consent | chính chủ, đơn còn chờ và chưa đồng ý; khác → 404 |
| GET · POST | /api/app/approvals · /approvals/:type/:id/{approve,reject} | người duyệt trong phạm vi, ≠ người tạo; `blockedReason` nói vì sao người gọi chưa duyệt được; `dueAt`, `overdue`, `dueSoon` = hạn xử lý (quá hạn chỉ nhắc, không tự quyết). Mỗi nhân viên tối đa 50 đơn chờ → 409 `TOO_MANY_PENDING` khi gửi thêm |
| POST | /api/app/holidays · /holidays/remove | `period.manage`; ngày thuộc kỳ đã khoá → 409 `PERIOD_LOCKED` |
| GET/POST | /api/app/periods | `period.manage` (HR, phạm vi công ty); `attendance.approve` chỉ GET, chỉ thấy kỳ đang đối chiếu; `period.read_locked` chỉ GET, chỉ thấy kỳ đã khoá |
| POST | /api/app/periods/:id/{advance,explain,lock} · GET /periods/:id/exceptions | `period.manage`; `advance` kèm bước đích (mở đối chiếu kèm `review_deadline` từ hôm nay), `explain` kèm `previous_note` để chống ghi đè; còn người có ngoại lệ hoặc báo sai chưa được quản lý xác nhận → `advance` sang `manager_confirmed` và `lock` trả 409 `PERIOD_NOT_CONFIRMED` (mã nhân viên ở `details.employees`) |
| GET | /api/app/periods/:id/export?version= | đọc được kỳ **và** `export.sensitive` (R6); mỗi lần tải ghi audit `period.export` |
| POST | /api/app/periods/:id/confirm | chính chủ khi kỳ ở `employee_review`; kèm `employee_id` → `attendance.approve` trên nhân viên đó, ≠ chính mình, tới trước khi khoá; `line_hash` cũ (với quản lý: gồm cả ngoại lệ đang hiện) → 409 `VERSION_CONFLICT` |
| POST | /api/app/periods/:id/receipt | cùng quyền với tải bản xuất; kèm `version` + `checksum`, lệch → 409 `CHECKSUM_MISMATCH`; gửi lại không đổi gì |
| GET/POST | /api/app/projects · POST /projects/:id/{update,members,work-packages,milestones,baselines} · /projects/:id/members/:employeeId/remove · /milestones/:id/update | đọc: thành viên hoặc `project.read`; tạo: `project.create`; ghi: quản lý dự án (`update` kèm `version` + lý do) |
| POST | /api/app/projects/:id/manager (`manager_employee_id`, `version`, `reason`) | quản lý dự án, hoặc `project.create` khi quản lý hiện tại đã nghỉ việc |
| GET | /api/app/projects/:id/progress | ai đọc được dự án |
| POST | /api/app/baselines/:id/{approve,reject} | `project.approve_baseline`, khác người đề xuất |
| GET/POST | /api/app/tasks (việc của tôi · tạo) · POST /tasks/:id/{update,dependencies,dependencies/remove} | tạo/sửa: quản lý dự án; `update` kèm `version`, chỉ khoá có trong thân được đổi; người thực hiện chỉ gửi `reported_pct` |
| POST | /api/app/tasks/:id/{start,submit,block,unblock,accept,return,reopen,cancel} | theo SPEC-work |
| GET/POST | /api/app/tasks/:id/evidence · POST /tasks/:id/evidence-file (multipart) | đọc: ai đọc được dự án; ghi: người thực hiện/phối hợp |
| POST | /api/app/tasks/:id/feedback (`kind`: `overload` \| `missing_condition`, `reason`, `version`) | người thực hiện/phối hợp, khi việc còn mở; báo quản lý dự án, không đổi `version` |
| POST | /api/app/tasks/:id/checklist · /tasks/:id/checklist/:itemId/{check,uncheck,up,down,remove} (`version` của mục) | người thực hiện/phối hợp/quản lý dự án, khi việc còn mở; không đổi việc |
| POST | /api/app/org/{branches,departments,worksites}/:id/update | `org.manage` như lúc tạo; kèm `version`; `active: false` = ngừng dùng, còn được dùng → 409 `IN_USE`; mã không đổi được |
| POST | /api/app/inquiries/:id/convert | Cả `inquiry.manage` và `project.create`; chỉ yêu cầu `qualified`, lần hai 409; không chép dữ liệu của khách |
| GET | /api/app/search?q= (2–100 ký tự) | việc, dự án, tiêu đề tài liệu của dự án người gọi đọc được; tối đa 20 mục mỗi loại; `q` không ghi log |
| GET/POST | /api/app/timesheets | giờ của chính mình; duyệt qua `/approvals/timesheet/:id/:decision` (quản lý dự án) |
| GET/POST | /api/app/reconcile | chính chủ hoặc `attendance.read` trên nhân viên; tối đa 31 ngày |
| POST · GET | /api/app/files · /api/app/files/:id | quyền đối tượng chứa; `document_id` = phiên bản mới; việc đã đóng → 409, thay tệp bằng chứng: chỉ người thực hiện/phối hợp, và tăng `version` của việc khi đang chờ nghiệm thu |
| GET/POST | /api/app/comments (`object_type`: `task` \| `project` \| `leave_request` \| `ot_request` \| `attendance_adjustment`) | quyền đọc đối tượng; trên đơn: chủ đơn hoặc `attendance.approve` trên chủ đơn, người khác 404; tải tệp lên đơn → 422 |
| POST | /api/app/cms/media (multipart `file`, `alt`) | `cms.edit`; PNG/JPEG/WebP ≤ 5 MB, metadata bị bỏ, loại khác 422 |
| GET | /api/app/cms/media/:id | `cms.edit` / `cms.approve` |
| GET/POST | /api/app/cms/pages (`?state=`) | `cms.edit` / `cms.approve` |
| POST | /api/app/cms/pages/:id/{draft,slug,archive,restore} (thân kèm `tag`) | `cms.edit` cho `draft`, còn lại `cms.approve` |
| POST | /api/app/cms/revisions/:id/{save,submit,approve,return,publish,unschedule} (thân kèm `tag`) | tác giả / người duyệt khác tác giả |
| GET | /api/app/inquiries | `inquiry.manage` (`sales`) |
| POST | /api/app/inquiries/:id/update (kèm `version`) · /api/app/inquiry-routes · /api/app/inquiry-routes/:id/delete | `inquiry.manage` (`sales`) |
| GET | /api/app/applications · /api/app/applications/:id/files/:fileId | `application.read` (`hr`) |
| POST | /api/app/applications/:id/status (kèm `from`) | `application.manage` (`hr`) |
| GET/POST | /api/app/privacy/requests · POST /privacy/requests/:id/{start,respond,extend,complete,reject} · GET /privacy/requests/:id/export | `privacy.manage` |
| POST | /api/app/privacy/requests/:id/rectify (kèm `version`) | `privacy.manage` (`hr`); chỉ yêu cầu `rectify` đang mở của khách liên hệ/ứng viên, sai trạng thái → 409 `INVALID_STATE` |
| GET | /api/app/errors | `errors.read` |
| POST | /api/app/sync | đồng bộ lô hàng chờ (`kind`: `attendance`, `task` — chỉ start/submit/block/unblock kèm `version`): `[{id, kind, payload, created_at}]` → `[{id, status, result|error}]` |

Phân loại kiểm quyền của mọi route nội bộ ở `tests/http/authz-coverage.ts`; `npm run -s check:authz` đỏ khi route chưa khai hoặc thiếu test BOLA/BFLA tương ứng.

## Chưa có route (không gọi được qua HTTP)
- Đổi email đăng nhập; mở lại tài khoản đã vô hiệu; nhận lại người đã nghỉ việc.
- Sửa nội dung yêu cầu liên hệ, hồ sơ ứng viên ngoài một yêu cầu chỉnh sửa của chủ thể — chỉ đổi trạng thái, người phụ trách, ghi chú.
