---
title: SPEC-identity-org
features: [F-001, F-002]
status: approved
approved_by: "autopilot D-006"
approved_at: 2026-10-18
updated: 2026-12-24
---

# SPEC — Danh tính, tổ chức, phân quyền, nhật ký kiểm toán (F-001, F-002)

Trạng thái: Approved for implementation (D-006)

> Nguồn: kế hoạch §5, §11 (dữ liệu cốt lõi), §12. Nghiệm thu: AT02, AT12. Cập nhật 2026-12-23.

## Mô hình
- `company` (pháp nhân/công ty) → `branch` → `department` (cây, `parent_id`) ; `worksite` (địa điểm làm việc, toạ độ + bán kính tuỳ chọn).
- `employee` (hồ sơ nhân sự, mã nhân viên duy nhất trong công ty) — `employment_history` ghi đơn vị/chức danh/quản lý trực tiếp **theo khoảng hiệu lực** `[valid_from, valid_to)`; báo cáo lịch sử dùng bản ghi tại thời điểm đó (§11 "không viết lại theo phòng ban hiện tại").
- `app_user` (tài khoản đăng nhập, email duy nhất toàn hệ thống, `disabled_at`) liên kết 0..1 `employee`.
- `app_user.company_id` (tài khoản thuộc đúng một công ty) + `role_grant(user, company, role, scope_type, scope_id)`; `scope_type` ∈ `company | branch | department | project | self`.
- Vai trò (§5): `employee`, `team_lead`, `project_manager`, `hr`, `accountant`, `editor`, `sales`, `executive`, `sysadmin`. Một người nhiều vai trò.

## Quy tắc quyền (kiểm ở server, mặc định từ chối)
- R1. Mọi request vào `/app/**` và `/api/app/**` cần phiên hợp lệ; không có → 401 (API) / chuyển đăng nhập (trang).
- R2. Quyết định quyền = hàm thuần `can(actor, action, resource)` với `actor` gồm danh sách `role_grant` còn hiệu lực; `resource` mang `company_id` và các trục phạm vi (`branch_id`, `department_id`, `project_id`, `owner_employee_id`). Không khớp quyền nào → từ chối.
- R3. Phạm vi `department` bao gồm cả phòng ban con (cây). Phạm vi `self` chỉ dữ liệu có `owner_employee_id` = nhân viên của actor.
- R4. `project_manager` của dự án **không** tự có quyền đọc hồ sơ HR, công, lương của thành viên (§5).
- R5. Không ai duyệt đơn do chính mình tạo (áp cho mọi loại phê duyệt) — kể cả `hr`, `executive`.
- R6. Xuất dữ liệu nhạy cảm (`export_sensitive`) là quyền riêng, không suy ra từ vai trò nào trừ khi cấp tường minh.
- R7. `company_id` của tài nguyên phải khớp `company_id` của grant; không có quyền liên công ty.
- R8. Vô hiệu hoá tài khoản hoặc thu hồi grant có hiệu lực **ngay ở request kế tiếp** (phiên kiểm lại `disabled_at` và phiên bản quyền trên mỗi request) — AT12.

## Phiên & xác thực
- Mật khẩu Argon2id (D-003), tối thiểu 12 ký tự, chặn mật khẩu phổ biến (danh sách cục bộ 100k NCSC qua SecLists, phần dài ≥ 12 ký tự — D-010).
- Phiên: id ngẫu nhiên 256 bit lưu băm SHA-256 trong bảng `session`; cookie `__Host-xc_session` HttpOnly, Secure, SameSite=Lax, hết hạn trượt 12 giờ, tuyệt đối 7 ngày; đăng nhập với tuỳ chọn thiết bị dùng chung (`shared`, gửi ở cả bước mật khẩu lẫn bước TOTP): trượt 30 phút, tuyệt đối 8 giờ (SPEC-pwa). Đổi mật khẩu cấp phiên mới cùng loại với phiên đang dùng (đọc ở máy chủ); phiên dùng chung giữ trần 8 giờ tính từ lúc đăng nhập. Đăng xuất xoá bản ghi phiên.
- CSRF: request thay đổi trạng thái phải có header `x-csrf-token` khớp token gắn phiên (double-submit có ký) và `Origin` cùng site.
- Giới hạn đăng nhập: 5 lần sai / 15 phút / (email, IP) → 429 kèm `Retry-After`. Chống dò rải (D-053): 30 lần sai / 15 phút / IP qua mọi email; 50 lần sai / 15 phút / email qua mọi IP — trừ IP đã đăng nhập đúng email đó trong 30 ngày (IP quen, AUD-SEC-006, D-068); IP quen vẫn chịu hai bộ đếm trên.
- Xác thực bổ sung (TOTP) bắt buộc với `sysadmin`, `hr`, `executive` — chi tiết ở mục con dưới (T-086).

### Xác thực hai bước (TOTP) — AUD-SEC-002, D-058

- Thuật toán: TOTP RFC 6238 trên HOTP RFC 4226 — HMAC-SHA1 của `node:crypto`, bước 30 s, 6 chữ số, chấp nhận lệch ±1 bước; bí mật 20 byte ngẫu nhiên (`randomBytes`), hiển thị base32 (RFC 4648, không padding) + URI `otpauth://totp/X-Company:<email>?secret=…&issuer=X-Company&algorithm=SHA1&digits=6&period=30`. So mã bằng `timingSafeEqual`. Không thêm phụ thuộc, không gọi dịch vụ QR ngoài.
- Bắt buộc với người dùng có grant **còn hiệu lực** vai trò `sysadmin`, `hr` hoặc `executive` (hằng `MFA_REQUIRED_ROLES`), và với mọi người đã bật TOTP.
- Lưu trữ: `app_user.totp_secret_enc` (mã hoá cột qua `lib/crypto/columns`, nhãn PII đã khai "planned" trong `docs/privacy/data-map.yaml`), `totp_enabled_at`, `totp_last_step_seq` (bigint, chống phát lại). Bí mật không bao giờ vào log/audit (khoá `totp` đã bị che).
- Luồng đăng nhập:
  1. `POST /api/app/auth/login` đúng mật khẩu, người dùng không cần MFA → như cũ (cookie phiên).
  2. Cần MFA → **không** cấp phiên; trả `200 {mfa: "totp", challenge}` (đã đăng ký) hoặc `200 {mfa: "totp_enroll", challenge, secret, otpauth_uri}` (chưa đăng ký — tin lần đầu, TOFU; bí mật tạm lưu mã hoá trong thử thách). `challenge` = token ngẫu nhiên 256 bit, lưu băm SHA-256 trong `mfa_challenge` (user_id, purpose, secret_enc NULL, attempts, expires_at = +5 phút). Lượt mật khẩu đúng được ghi `success=true` như cũ.
  3. `POST /api/app/auth/mfa` `{challenge, code}` (cùng Origin) → thử thách còn hạn và `attempts < 5`; mã đúng trong cửa sổ và bước > `totp_last_step_seq` → cập nhật `totp_last_step_seq` (enroll: ghi bí mật + `totp_enabled_at`, audit `auth.mfa_enroll`), xoá thử thách, tạo phiên **đã xác thực hai bước**, audit `auth.login`, cookie như bước 1.
  4. Mã sai → `attempts+1`, audit `auth.mfa` `denied`, 401 `INVALID_MFA_CODE`; lần sai thứ 5 xoá thử thách (phải đăng nhập lại). Giới hạn theo người dùng: 10 lần sai TOTP / 15 phút qua mọi thử thách → 429 kèm `Retry-After`. Thử thách hết hạn/không tồn tại/đã dùng → 401 `MFA_CHALLENGE_INVALID` (một thông điệp). Mã đã dùng (bước ≤ `totp_last_step_seq`) → như mã sai.
- Phiên: cột `session.mfa_at`; mỗi request (`withActor`) actor có vai trò bắt buộc mà phiên không có `mfa_at` → 401 `MFA_REQUIRED` (vd vừa được cấp `hr` khi đang đăng nhập) — có hiệu lực ngay như R8.
- Khôi phục: không có mã dự phòng ở P0; mất thiết bị → sysadmin chạy `npm run -s mfa:reset -- <email>` (xoá bí mật, huỷ phiên, audit `auth.mfa_reset`), lần đăng nhập kế đăng ký lại. Bootstrap sysadmin đầu tiên cũng đăng ký ở lần đăng nhập đầu.
- Xác thực lại (T-121, D-075; `lib/identity/account.ts` `withReauth`): thao tác không đảo ngược của chính người dùng (xoá tài khoản `POST /api/app/me/delete`) đòi mật khẩu hiện tại + mã TOTP khi đã bật TRONG cùng request; dùng chung bộ đếm sai với đăng nhập (`login_attempt`) và TOTP (`mfa_failure`, mã bước ≤ `totp_last_step_seq` bị từ chối); bước tiêu thụ mã và thao tác chạy trong một giao dịch khoá dòng `app_user`. Sai mật khẩu → 403 `REAUTH_FAILED`, thiếu mã → 403 `MFA_CODE_REQUIRED`, sai/phát lại → 403 `INVALID_MFA_CODE`; audit `auth.reauth`/`auth.reauth_mfa`; bản ghi thành công nằm sau bản ghi của thao tác, cùng giao dịch, để khoá `app_user` luôn đi trước khoá audit. Xoá tài khoản: không xoá dòng `app_user` (khoá ngoại) mà vô hiệu vĩnh viễn + thay email bằng `erased-<id>@erased.invalid`, audit `account.erase` (chỉ số đếm).
- Rủi ro còn lại: TOFU — ai có mật khẩu của người chưa đăng ký có thể đăng ký trước (giảm: đăng ký ngay khi được cấp vai trò; pilot chưa có dữ liệu thật). Ghi THREAT-MODEL T1.
- Ghi chú triển khai (T-086): `app_user.totp_secret` có trong schema nhưng CHECK buộc luôn NULL — chỉ `totp_secret_enc` mang giá trị (sổ đăng ký `lib/crypto/columns.ts`, data-map `implemented`); đếm lần sai theo người dùng ở bảng `mfa_failure` (tự dọn dòng quá 15 phút); cấp thử thách ghi audit `auth.mfa_challenge`; sự kiện bảo mật `auth.mfa`/`auth.mfa_reset`. Cấp grant ngay lập tức vẫn huỷ mọi phiên (BE-AUTH-004 → 401 `UNAUTHENTICATED`); `MFA_REQUIRED` xảy ra khi grant hẹn giờ (`valid_from` tương lai) tới hiệu lực trong lúc phiên không MFA còn sống. Trang server (`app/server/session.ts`) dùng cùng điều kiện, coi phiên thiếu bước hai là chưa đăng nhập.

## Quản trị tài khoản và tổ chức

- Quyền: `org.manage` (hr, sysadmin) cho chi nhánh, phòng ban, địa điểm; `employee.manage` (hr) cho hồ sơ và phân công; `account.manage` (hr, sysadmin) để tạo, vô hiệu, đặt lại mật khẩu; `access.manage` (sysadmin phạm vi công ty) là quyền DUY NHẤT cấp/thu hồi vai trò. Tài khoản mới không có vai trò nào.
- **Sửa hồ sơ nhân viên** (`POST /api/app/org/employees/:id/update`, trang `/app/quan-ly/nhan-vien/:id`): họ tên, email công việc, điện thoại, ngày vào làm; mã nhân viên không đổi được. Quyền và phạm vi như phân công: `employee.manage` tại nơi hiện tại của nhân viên. `employee.version` do trigger tăng ở mọi đường đổi dữ liệu cá nhân (kể cả lưu giữ và xoá theo yêu cầu); bản cũ → 409 `VERSION_CONFLICT`. Audit `employee.update` nêu trường nào đổi, giá trị trước/sau bị che (chỉ ngày vào làm ghi rõ); không đổi gì thì không ghi.
- **Hai email tách nhau:** `employee.work_email` chỉ để liên hệ; `app_user.email` là email đăng nhập. Sửa hồ sơ không bao giờ đổi email đăng nhập, mật khẩu, phiên hay vai trò, nên HR không chiếm được tài khoản qua đường này. Chưa có chỗ đổi email đăng nhập. Đổi họ tên thì `app_user.display_name` theo họ tên mới.
- Giới hạn khi sửa hồ sơ: không tự sửa ngày vào làm của mình (409 `SELF_APPROVAL`); ngày vào làm không xoá trống, không sau ngày nghỉ việc, không sau ca hoặc lần chấm công đã có (422); hồ sơ đã ẩn danh → 409; liên hệ đã xoá theo yêu cầu của chủ thể không nhập lại được (409 `PROCESSING_RESTRICTED`), và đổi họ tên không chép tên thật vào tài khoản đã xoá.

### Nghỉ việc
- `employee.terminated_on` là **ngày đầu tiên không còn làm việc**, theo giờ Việt Nam; mọi nơi (chấm công, giao ca, giao việc, đăng nhập, lưu giữ) hiểu cùng một nghĩa. Đặt bằng `POST /api/app/org/employees/:id/terminate` kèm lý do (vào audit `employee.terminate`), tương lai hoặc quá khứ, nhưng không quá **90 ngày** trước hôm nay (422): gõ nhầm năm thì lượt lưu giữ kế tiếp xoá liên hệ theo mốc sai, không hoàn lại được. Hộp xác nhận nêu ngày đã chọn và việc xoá liên hệ. **Chưa có:** nhập người đã nghỉ quá 90 ngày trước.
- **Quyền:** `employee.manage` trên nhân viên; không tự cho mình nghỉ (409 `SELF_ACCOUNT`). Người đang hoặc sắp có vai trò `sysadmin`: chỉ người có `access.manage` làm được (403), cùng luật với vô hiệu tài khoản; HR nhờ quản trị hệ thống thu hồi vai trò đó trước. Quản trị hệ thống cuối cùng: 409 `LAST_SYSADMIN`; người đã có ngày nghỉ (kể cả ở tương lai) hoặc grant hết hạn trước ngày đó không được tính là "còn lại".
- **Chặn truy cập không phụ thuộc worker:** hàm SQL `employment_ended(employee, at)` đứng cạnh `disabled_at IS NULL` ở đăng nhập, bước TOTP, xác thực lại, tra phiên và `loadActor`, nên từ 00:00 ngày đó mọi request trả 401. Sau đó hệ thống **đóng**: vô hiệu tài khoản, xoá phiên và thử thách TOTP, thu hồi mọi vai trò (kể cả hẹn giờ), bỏ ca từ ngày đó, ghi `employee.offboarded_at` và audit `employee.offboard` (chỉ số đếm). Đóng ngay trong cùng giao dịch khi ngày đã tới; ngày ở tương lai thì worker đóng (mỗi phút, lũy đẳng, lỗi một người không chặn người khác).
- **Từ chối ngày sai:** trước ngày vào làm; hoặc nhân viên đã **vào** ca từ ngày đó (422). Giờ ra của ca đêm hôm trước không tính. Muốn người làm ca đêm cuối bấm được Ra ca thì chọn muộn thêm một ngày.
- **Huỷ:** `POST …/cancel-termination` cùng luật quyền với lúc đặt (người có vai trò `sysadmin`: cần `access.manage`, không thì 403), chỉ trước ngày hiệu lực (sau đó 409 `INVALID_STATE`); trước ngày đó tài khoản, vai trò và ca chưa bị đụng nên huỷ là trở lại như cũ. Đổi ngày = huỷ rồi đặt lại. **Chưa có:** mở lại tài khoản hoặc nhận lại người đã nghỉ.
- **Bàn giao** (trang hồ sơ, xem được cả trước khi đặt ngày; mỗi nhóm 20 mục đầu và tổng số; chỉ mã, tên, ngày): không nhóm nào chặn việc nghỉ, vì thu hồi quyền đúng ngày quan trọng hơn. `employee.manage` trên nhân viên không mở dữ liệu khác, nên chỉ hiện tên mục người xem đọc được ở màn hình gốc, còn lại hiện số lượng: việc và dự án theo quyền đọc dự án (HR thường chỉ thấy số lượng), nhân viên trực tiếp theo phạm vi `employee.manage`, ca theo phạm vi `shift.manage` ở ngày của ca, liên hệ và quy tắc theo `inquiry.manage`.

| Loại | Quy tắc |
|---|---|
| Việc đang mở (chịu trách nhiệm, nghiệm thu), dự án đang quản lý | không tự chuyển; quản lý dự án giao lại, tên còn nguyên trong lịch sử |
| Nhân viên trực tiếp | không tự chuyển; HR lưu phân công mới (trước hay sau ngày nghỉ đều được, phân công mới có hiệu lực thì hết) |
| Đơn nghỉ, OT, sửa công, giờ dự án đang chờ | người duyệt quyết như thường (đơn chờ chặn khoá kỳ công) |
| Đơn nghỉ đã duyệt kéo qua ngày nghỉ | không tự huỷ; HR huỷ đơn ở trang Đơn nghỉ đã duyệt (phép được hoàn), chỉ điều chỉnh sổ phép cho phần đã nghỉ thật của đơn vắt qua ngày nghỉ |
| OT đã duyệt từ ngày nghỉ | không tự huỷ; bảng công không tính |
| Ca từ ngày nghỉ | hệ thống tự bỏ khi đóng, trừ ca đã có sự kiện công hoặc thuộc kỳ đã khoá |
| Yêu cầu liên hệ, quy tắc phân công liên hệ | không tự chuyển; liên hệ mới khớp quy tắc của người đã nghỉ ở `new`, báo mọi người có `inquiry.manage` |

- **Bảng công và lưu giữ:** sự kiện công, dòng công và đơn trước ngày nghỉ giữ nguyên, kỳ công vẫn chốt được mà không cần người đó xác nhận. OT đã duyệt có ngày, và đơn nghỉ đã duyệt **bắt đầu**, từ ngày nghỉ trở đi không vào dòng công; đơn bắt đầu trước đó giữ nguyên số phút ở ngày bắt đầu (D-012). Kỳ đã khoá trước khi đặt ngày nghỉ không tự tính lại. Worker lưu giữ tính hạn xoá liên hệ và hạn 10 năm ẩn danh từ `terminated_on` này; huỷ ngày nghỉ thì hạn không chạy.

- Phạm vi của nhân viên/tài khoản = phòng ban của phân công đang hiệu lực, chưa có thì phân công sắp tới gần nhất. Tài khoản không gắn nhân viên chỉ thuộc phạm vi toàn công ty. Chuyển người hoặc phòng ban cần quyền ở cả nơi đi và nơi đến, kể cả nơi của lịch chuyển tương lai bị đóng; phòng ban cha con luôn cùng chi nhánh.
- Mật khẩu tạm: máy chủ sinh (20 ký tự ngẫu nhiên), chỉ có trong phản hồi lần đầu; bản lưu idempotency, log và audit không có. `app_user.must_change_password` bật khi người khác đặt mật khẩu; khi còn cờ mọi route trả 403 `PASSWORD_CHANGE_REQUIRED` (trừ đổi mật khẩu, đăng xuất) và mọi trang chuyển về `/app/doi-mat-khau`.
- Đặt lại mật khẩu người khác đòi xác thực lại (`withReauth`: mật khẩu + TOTP của người thao tác). Đổi mật khẩu/vô hiệu xoá cả phiên lẫn `mfa_challenge` trong cùng giao dịch.
- Chống leo quyền: người không có `access.manage` không đặt lại mật khẩu tài khoản có vai trò (đang hoặc sắp hiệu lực) ngoài `employee`/`team_lead`, hoặc có vai trò ở phạm vi nằm ngoài phạm vi `account.manage` của mình (trừ `self`), và không vô hiệu tài khoản có vai trò `sysadmin`; tài khoản còn mật khẩu tạm chỉ nhận được `employee`/`team_lead` phạm vi `self` (409 `PASSWORD_CHANGE_PENDING`) vì người cấp mật khẩu còn biết nó. Quản lý dự án là quyền đến từ quan hệ (`project.manager_employee_id`, mọi trạng thái dự án) nên cũng không phải tài khoản thường: chỉ `access.manage` đặt lại mật khẩu hoặc tạo tài khoản cho người đó, và người còn mật khẩu tạm không nhận quản lý dự án (409 `PASSWORD_CHANGE_PENDING`). Người nghiệm thu việc vẫn là tài khoản thường: chỉ quyết định việc đã giao cho họ, có lịch sử và mở lại được. Không ai tự vô hiệu mình hoặc dùng đường đặt lại cho chính mình.

## Nhật ký kiểm toán (F-002)
- `audit_event`: `id`, `occurred_at` (UTC), `actor_user_id` (null = hệ thống), `company_id`, `action`, `object_type`, `object_id`, `reason`, `result` (`ok|denied|error`), `before`/`after` (JSONB, đã che trường nhạy cảm; ngày giờ lưu dạng ISO 8601 UTC), `request_id`, `prev_hash`, `hash`.
- Ghi trong **cùng giao dịch** với thay đổi nghiệp vụ. Chỉ INSERT: role ứng dụng không có UPDATE/DELETE trên bảng (GRANT), có trigger chặn UPDATE/DELETE.
- `hash = sha256(prev_hash || canonical_json(bản ghi))`; khoá tư vấn theo `company_id` để chuỗi tuyến tính; lệnh `verify-audit-chain` báo bản ghi đầu tiên sai.
- Từ chối quyền ở thao tác ghi cũng ghi `result=denied`.

## Kịch bản (Given/When/Then)
- S-ID-01: Given nhân viên A (role `employee`, scope `self`) — When đọc bảng công của B — Then 403 và có `audit_event` `denied`.
- S-ID-02: Given trưởng nhóm T scope `department=D1`, D1 có con D1a — When đọc đơn nghỉ nhân viên ở D1a — Then 200; ở D2 — Then 403.
- S-ID-03: Given PM của dự án P — When đọc hồ sơ HR của thành viên dự án — Then 403 (R4).
- S-ID-04: Given HR H tạo đơn sửa công cho chính mình — When H duyệt — Then 409 `SELF_APPROVAL` (R5).
- S-ID-05: Given phiên hợp lệ của U — When admin vô hiệu U — Then request kế tiếp của U trả 401 (R8).
- S-ID-06: Given grant công ty C1 — When truy cập tài nguyên C2 cùng id phòng ban — Then 403 (R7).
- S-ID-07: Given 5 lần sai mật khẩu — When lần thứ 6 trong 15 phút — Then 429.
- S-ID-08: Given chuỗi audit hợp lệ — When ai đó sửa trực tiếp một hàng bằng superuser — Then `verify-audit-chain` exit 1 và chỉ ra id.
- S-ID-09: Given request POST thiếu `x-csrf-token` — Then 403.
- S-ID-10: Given HR đã bật TOTP — When đăng nhập đúng mật khẩu — Then không có cookie phiên, có `challenge`; When gửi mã đúng — Then 200 + cookie phiên.
- S-ID-11: Given thử thách hợp lệ — When gửi mã sai 5 lần — Then thử thách bị huỷ (lần 6 trả `MFA_CHALLENGE_INVALID`); mã đúng đã dùng một lần — When gửi lại trong cùng bước — Then 401.
- S-ID-12: Given sysadmin chưa đăng ký — When đăng nhập — Then nhận `totp_enroll` + bí mật; When xác nhận mã đúng — Then TOTP bật và có phiên.
- S-ID-13: Given nhân viên đang có phiên không MFA — When được cấp vai trò `hr` — Then request kế tiếp 401 `MFA_REQUIRED`.
- S-ID-14: Given HR tạo tài khoản cho nhân viên trong phạm vi — When người đó đăng nhập bằng mật khẩu tạm — Then mọi API trả 403 `PASSWORD_CHANGE_REQUIRED` tới khi đổi mật khẩu; When đổi xong — Then dùng bình thường, mật khẩu tạm hết hiệu lực.
- S-ID-15: Given HR — When đặt lại mật khẩu hoặc vô hiệu tài khoản sysadmin, hoặc cấp vai trò — Then 403, không đổi gì.
- S-ID-16: Given thử thách TOTP cấp bằng mật khẩu cũ — When mật khẩu được đổi hoặc tài khoản bị vô hiệu — Then mã đúng cho thử thách đó trả 401.
- S-ID-17: Given phiên thiết bị dùng chung — When đổi mật khẩu (bị buộc hoặc tự đổi) — Then phiên mới vẫn dùng chung, trượt 30 phút, không quá 8 giờ từ lúc đăng nhập; phiên thường còn dưới 8 giờ — Then phiên mới vẫn là phiên thường.
- S-ID-18: Given nhân viên là quản lý của một dự án (kể cả đã đóng) — When HR đặt lại mật khẩu hoặc tạo tài khoản cho người đó — Then 403; Given người còn mật khẩu tạm — When được giao quản lý dự án — Then 409 `PASSWORD_CHANGE_PENDING`; hai việc cùng lúc — Then chỉ bên đến trước thành công.
- S-ID-30: Given HR và nhân viên có tài khoản trong phạm vi — When sửa họ tên, email công việc, điện thoại — Then hồ sơ và tên hiển thị đổi, email đăng nhập và phiên giữ nguyên, audit nêu trường đổi mà không có giá trị.
- S-ID-31: Given HR ngoài phạm vi, nhân viên thường hoặc nhân viên công ty khác — When sửa hồ sơ — Then 403/404; Given biểu mẫu mở trước khi hồ sơ bị người khác sửa hoặc bị xoá dữ liệu — Then 409, không ghi đè.
- S-ID-32: Given HR sửa hồ sơ của chính mình — When đổi điện thoại Then 200; When đổi ngày vào làm Then 409 `SELF_APPROVAL`; Given ngày vào làm trống hoặc sau ca đã có — Then 422.
- S-ID-33: Given ngày nghỉ việc ở tương lai — When tới 00:00 giờ Việt Nam của ngày đó mà worker chưa chạy — Then phiên đang mở, đăng nhập mới, mã TOTP cho thử thách cũ đều 401; một giây trước đó vẫn dùng được.
- S-ID-34: Given HR đặt ngày nghỉ là hôm nay hoặc đã qua — Then trong cùng giao dịch: tài khoản vô hiệu, phiên và vai trò bị thu hồi, ca từ ngày đó bị bỏ; giao ca cùng lúc không để lọt ca sau ngày nghỉ.
- S-ID-35: Given quản trị hệ thống cuối cùng, hoặc người còn lại đã có ngày nghỉ hay grant hết hạn trước ngày đó — When cho nghỉ việc — Then 409 `LAST_SYSADMIN`; HR cho quản trị hệ thống nghỉ hoặc huỷ lịch nghỉ của họ — Then 403; tự cho mình nghỉ — Then 409 `SELF_ACCOUNT`.
- S-ID-36: Given người đã tới ngày nghỉ — When worker chạy (kể cả hai worker cùng lúc, hay chạy lại) — Then đóng đúng một lần; người chưa tới ngày không bị đụng.
- S-ID-37: Given ngày nghỉ ở tương lai — When huỷ — Then dùng bình thường như trước; Given đã tới ngày — When huỷ — Then 409 `INVALID_STATE`; ngày trước ngày vào làm, trước lần vào ca đã có hoặc quá 90 ngày trước hôm nay — Then 422.
- S-ID-38: Given nhân viên có việc mở, dự án, nhân viên trực tiếp, đơn chờ, ca tương lai, liên hệ — When mở hồ sơ — Then thấy đủ từng loại và số lượng; bàn giao xong loại nào (kể cả sau ngày nghỉ) thì loại đó biến mất; mục người xem không đọc được chỉ hiện số lượng.
- S-ID-39: Given người đã nghỉ có công trong kỳ — When HR chốt và khoá kỳ — Then dòng công của người đó có trong kỳ, OT và phép từ ngày nghỉ thì không; hạn lưu tính từ ngày nghỉ, đủ 10 năm mới ẩn danh.
- S-ID-60: HR sửa tên chi nhánh, phòng ban, địa điểm (kèm toạ độ, bán kính) → audit có giá trị trước và sau của đúng trường đổi; mã không đổi được.
- S-ID-61: ngừng dùng phòng ban còn người hoặc còn phòng ban con, chi nhánh còn phòng ban/địa điểm, địa điểm còn ca từ hôm nay hoặc ca đêm hôm trước còn trong giờ nhận chấm ra → 409; người đã nghỉ việc không tính.
- S-ID-62: đơn vị ngừng dùng ẩn khỏi mọi ô chọn, không nhận phân công, phòng ban con, ca hay địa điểm mới, giữ trong lịch sử; dùng lại được khi đơn vị cấp trên còn dùng; địa điểm ngừng dùng không phát QR.
- S-ID-63: hai người cùng sửa một đơn vị → người sau 409; ngừng dùng cùng lúc với phân công/giao ca → đúng một bên thành công, không có người hay ca nằm ở đơn vị đã ngừng.
- S-ID-64: người có quyền nhập CSV nhân viên, phân công, số dư phép, dự án, việc: mặc định chạy thử không ghi gì; thêm cờ ghi thì ghi cả lô kèm audit, không tạo tài khoản.
- S-ID-65: một dòng sai (mã không có, sai định dạng, trùng, thiếu quyền) → cả lô không ghi gì, báo mọi dòng lỗi theo số dòng và tên cột, không có giá trị trong ô.
- S-ID-66: chạy lại cùng lô không nhân đôi; lô khác có dòng đã nhập thì bỏ qua dòng đó; cùng mã lô khác tệp bị từ chối; hai lần chạy cùng lúc chỉ ghi một.
- S-ID-67: nhập lô cùng lúc với thao tác trên màn hình chạm cùng dữ liệu (đặt lại mật khẩu, sửa loại nghỉ, gỡ thành viên) → thao tác đó chờ lô xong rồi chạy tiếp, không bên nào bị huỷ vì khoá chéo.
- S-ID-68: Given trưởng nhóm phòng A chuyển sang phòng B — Then vai trò ở phòng A không tự mất; quản trị hệ thống được báo, trang tài khoản đánh dấu vai trò đó và hẹn được hết hạn đúng ngày chuyển (chỉ rút ngắn, có lý do và audit); hẹn hết hạn quản trị hệ thống mà không còn người khác giữ vai trò này vô thời hạn → 409 `LAST_SYSADMIN`; chuyển trong cùng cây phòng ban thì không báo.
- S-ID-69: Given phân công chưa tới ngày hiệu lực — When huỷ — Then bản trước mở lại (quản lý ở đó đã nghỉ tính tới hôm nay thì từ ngày họ nghỉ để trống quản lý; ngày nghỉ còn ở tương lai thì giữ nguyên), có lý do và audit, nhập lại ngày đúng được; Given đã có hiệu lực (kể cả từ hôm nay) hoặc là phân công duy nhất — Then 409 `INVALID_STATE`; vai trò đã hẹn hết hạn theo lịch vừa huỷ → báo lại quản trị hệ thống.
- S-ID-70: Given quản lý trực tiếp đã nghỉ việc tại ngày hiệu lực — When tạo nhân viên, phân công, nhập CSV — Then 422 `INVALID_REFERENCE`; nghỉ sau ngày đó thì được.
- S-ID-71: Given đặt ngày nghỉ việc — Then báo người có `employee.manage` trên nhân viên (trừ người thao tác) và quản lý trực tiếp; When tới ngày mà còn việc chưa bàn giao — Then báo lần nữa; không còn việc thì không báo.
- S-ID-72: Given nhân viên đang phối hợp việc mở — When xem Việc cần bàn giao — Then có nhóm việc phối hợp, đúng những việc chặn gỡ khỏi dự án; người không đọc được dự án chỉ thấy số lượng.
- Ca biên: grant hết hạn (`valid_to` quá khứ) = không có; cây phòng ban có chu trình bị chặn bằng ràng buộc khi ghi; email so sánh không phân biệt hoa thường.

## Tiêu chí chấp nhận

Mỗi tiêu chí `AC-<MIỀN>-NN` ánh xạ 1-1 tới một kịch bản `S-*` ở mục Kịch bản; test mang mã `S-*` trong `tests/` hoặc `e2e/` (script `npm run -s check:docs` đối chiếu AC → S-ID → test, WF-SDD-003). Loại: chuẩn · lỗi (ca lỗi) · biên.

| ID | Loại | Tiêu chí (Given/When/Then) | Kịch bản (S-ID) |
|---|---|---|---|
| AC-ID-01 | lỗi | Given nhân viên A (`employee`, scope `self`), When đọc bảng công của B, Then 403 và có `audit_event` `denied` | S-ID-01 |
| AC-ID-02 | chuẩn | Given trưởng nhóm T scope `department=D1` (D1 có con D1a), When đọc đơn nghỉ ở D1a Then 200; ở D2 Then 403 | S-ID-02 |
| AC-ID-03 | lỗi | Given PM của dự án P, When đọc hồ sơ HR của thành viên dự án, Then 403 (R4) | S-ID-03 |
| AC-ID-04 | lỗi | Given HR H tạo đơn sửa công cho chính mình, When H duyệt, Then 409 `SELF_APPROVAL` (R5) | S-ID-04 |
| AC-ID-05 | lỗi | Given phiên hợp lệ của U, When admin vô hiệu U hoặc thu hồi grant, Then request kế tiếp của U trả 401 / mất vai trò ngay (R8) | S-ID-05 |
| AC-ID-06 | lỗi | Given grant công ty C1, When truy cập tài nguyên C2 cùng id phòng ban, Then 403 (R7) | S-ID-06 |
| AC-ID-07 | lỗi | Given 5 lần sai mật khẩu, When lần thứ 6 trong 15 phút, Then 429 kèm `Retry-After` | S-ID-07 |
| AC-ID-08 | lỗi | Given chuỗi audit hợp lệ, When ai đó sửa trực tiếp một hàng bằng superuser, Then `verify-audit-chain` exit 1 và chỉ ra id | S-ID-08 |
| AC-ID-09 | lỗi | Given request POST thiếu/sai `x-csrf-token` hoặc khác Origin, Then 403 | S-ID-09 |
| AC-ID-10 | chuẩn | Given HR đã bật TOTP, When đăng nhập đúng mật khẩu Then không cấp phiên mà trả thử thách; When gửi mã đúng Then cấp phiên | S-ID-10 |
| AC-ID-11 | lỗi | Given thử thách, When 5 mã sai Then thử thách huỷ; When phát lại mã đã dùng Then 401 | S-ID-11 |
| AC-ID-12 | chuẩn | Given sysadmin chưa đăng ký, When đăng nhập rồi xác nhận mã Then TOTP bật và có phiên | S-ID-12 |
| AC-ID-13 | lỗi | Given phiên không MFA, When được cấp vai trò bắt buộc Then request kế tiếp 401 `MFA_REQUIRED` | S-ID-13 |
| AC-ID-14 | chuẩn | Given tài khoản có mật khẩu tạm, When gọi API bất kỳ Then 403 `PASSWORD_CHANGE_REQUIRED`; When tự đổi mật khẩu Then dùng bình thường | S-ID-14 |
| AC-ID-15 | lỗi | Given HR, When đặt lại mật khẩu/vô hiệu tài khoản sysadmin hoặc cấp vai trò Then 403 | S-ID-15 |
| AC-ID-16 | lỗi | Given thử thách TOTP cũ, When đổi mật khẩu hoặc vô hiệu Then thử thách hết giá trị | S-ID-16 |
| AC-ID-17 | biên | Given phiên thiết bị dùng chung, When đổi mật khẩu Then phiên mới vẫn dùng chung và không gia hạn trần 8 giờ; phiên thường còn dưới 8 giờ Then vẫn là phiên thường | S-ID-17 |
| AC-ID-18 | lỗi | Given quản lý dự án (mọi trạng thái), When HR đặt lại mật khẩu/tạo tài khoản Then 403; Given còn mật khẩu tạm, When giao quản lý dự án Then 409 | S-ID-18 |
| AC-ID-30 | chuẩn | Given HR trong phạm vi, When sửa họ tên/email công việc/điện thoại Then hồ sơ đổi, email đăng nhập giữ nguyên, audit không có giá trị | S-ID-30 |
| AC-ID-31 | lỗi | Given ngoài phạm vi, khác công ty hoặc bản cũ, When sửa hồ sơ Then 403/404/409 và không đổi gì | S-ID-31 |
| AC-ID-32 | biên | Given hồ sơ của chính mình, When đổi ngày vào làm Then 409; ngày trống hoặc sau ca đã có Then 422 | S-ID-32 |
| AC-ID-33 | biên | Given ngày nghỉ tương lai, When tới 00:00 giờ VN mà worker chưa chạy Then phiên, đăng nhập, TOTP đều 401; một giây trước vẫn dùng được | S-ID-33 |
| AC-ID-34 | chuẩn | Given ngày nghỉ đã tới, When HR lưu Then tài khoản, phiên, vai trò, ca từ ngày đó bị đóng ngay | S-ID-34 |
| AC-ID-35 | lỗi | Given quản trị hệ thống cuối cùng Then 409; HR với quản trị hệ thống Then 403; chính mình Then 409 | S-ID-35 |
| AC-ID-36 | biên | Given người tới ngày, When worker chạy nhiều lần/song song Then đóng đúng một lần | S-ID-36 |
| AC-ID-37 | lỗi | Given ngày nghỉ tương lai, When huỷ Then như cũ; đã tới ngày Then 409; ngày sai Then 422 | S-ID-37 |
| AC-ID-38 | chuẩn | Given việc còn gắn với nhân viên, When mở hồ sơ Then thấy đủ loại, số lượng và cách xử lý | S-ID-38 |
| AC-ID-39 | chuẩn | Given người đã nghỉ có công trong kỳ, When khoá kỳ Then có dòng công; đủ 10 năm từ ngày nghỉ mới ẩn danh | S-ID-39 |
| AC-ID-60 | chuẩn | Given đơn vị trong phạm vi, When sửa Then audit có giá trị trước/sau; gửi kèm mã Then 400; ngoài phạm vi Then 403; công ty khác Then 404 | S-ID-60 |
| AC-ID-61 | lỗi | Given đơn vị còn được dùng, When ngừng dùng Then 409 `IN_USE` và không đổi gì; hết người dùng Then ngừng được | S-ID-61 |
| AC-ID-62 | biên | Given đơn vị đã ngừng dùng, When gắn thêm vào nó Then 422; mở lịch sử Then vẫn thấy tên; phát QR Then 404 | S-ID-62 |
| AC-ID-63 | lỗi | Given bản đang xem đã cũ, When lưu Then 409 `VERSION_CONFLICT`; ngừng dùng đua với phân công hoặc giao ca Then chỉ một bên thành công | S-ID-63 |
| AC-ID-64 | chuẩn | Given tệp hợp lệ, When chạy thử Then báo số dòng sẽ thêm và không ghi gì; When ghi Then dữ liệu và audit có đủ, không có tài khoản mới | S-ID-64 |
| AC-ID-65 | lỗi | Given tệp có dòng lỗi, When ghi Then không ghi gì và báo số dòng, tên cột, không lộ dữ liệu cá nhân | S-ID-65 |
| AC-ID-66 | biên | Given lô đã ghi, When chạy lại Then không thêm gì; mã lô cũ với tệp khác Then từ chối | S-ID-66 |
| AC-ID-67 | lỗi | Given lô đang chạy, When người khác sửa dữ liệu mà dòng sau của lô cần Then cả hai xong lần lượt | S-ID-67 |
| AC-ID-68 | chuẩn | Given vai trò gắn phòng cũ, When điều chuyển Then quản trị hệ thống được báo và hẹn hết hạn được; HR Then 403 | S-ID-68 |
| AC-ID-69 | lỗi | Given phân công tương lai nhập nhầm, When huỷ Then bản trước mở lại; đã có hiệu lực Then 409; hai lần huỷ cùng lúc Then một lần thắng | S-ID-69 |
| AC-ID-70 | lỗi | Given quản lý trực tiếp đã nghỉ tại ngày hiệu lực, When lưu Then 422 | S-ID-70 |
| AC-ID-71 | chuẩn | Given đặt ngày nghỉ hoặc tới ngày còn việc treo Then nhân sự và quản lý trực tiếp được báo, không trùng | S-ID-71 |
| AC-ID-72 | chuẩn | Given việc đang phối hợp, When xem bàn giao Then thấy đủ; bỏ hết phần phối hợp Then gỡ được khỏi dự án | S-ID-72 |

## Ca biên

Nhóm theo PM-SPEC-003 (8 nhóm). "Phủ bởi" nêu test đã có; "chưa có test" là nợ ghi rõ, không phải đã phủ.

| Nhóm | Ca biên | Hành vi mong đợi | Phủ bởi |
|---|---|---|---|
| Rỗng/null | tên/mã chỉ có khoảng trắng; `parent_id` null; toạ độ chỉ có lat hoặc lng | CHECK/ràng buộc từ chối; `parent_id` null là gốc cây; toạ độ phải đủ cặp hoặc cùng null | `tests/db/org.test.ts` |
| Cực đại | cây phòng ban rất sâu | trigger chống chu trình duyệt tối đa 1000 bậc, không lặp vô hạn | chưa có test độ sâu |
| Trùng lặp/idempotency | mã trùng trong công ty; email khác hoa/thường | `DUPLICATE`; email so sánh không phân biệt hoa thường | `tests/db/org.test.ts`, `tests/http/auth.test.ts` |
| Song song | 20 giao dịch ghi audit cùng chuỗi; đăng nhập sai song song; cùng mã TOTP gửi song song cho nhiều thử thách; tạo nhân viên, xoá theo yêu cầu, đặt lại mật khẩu cùng lúc với đổi phân công/tạo tài khoản của cùng người | chuỗi tuyến tính; vẫn chặn từ lần sai thứ 6; đúng một phiên được cấp; khoá dòng nghiệp vụ trước, audit sau nên cả hai cùng xong | `tests/http/lock-order.test.ts`, `tests/db/audit.test.ts`, `tests/db/review-pr8.test.ts`, `tests/http/mfa.test.ts` |
| Mất mạng giữa chừng | giao dịch rollback giữa chừng | không còn bản ghi audit lẻ (audit cùng giao dịch) | `tests/db/audit.test.ts` |
| Thời gian/múi giờ | grant hết hạn hoặc chưa tới hạn; phiên quá hạn trượt | không có hiệu lực / phiên không hợp lệ; thời điểm lưu UTC | `tests/db/authz-scope.test.ts`, `tests/http/auth.test.ts` |
| Quyền | chéo công ty, tự duyệt, vô hiệu hoá tài khoản; vai trò bắt buộc TOTP tới hiệu lực giữa phiên | 403 / 409 / 401 theo R5, R7, R8; 401 `MFA_REQUIRED` | S-ID-04, S-ID-05, S-ID-06, S-ID-13 |
| Tiền/đơn vị | không áp dụng: miền danh tính/tổ chức không xử lý tiền; đơn vị duy nhất là độ (lat/lng) và mét (`radius_m`) đã có trong tên cột | — | — |

## Câu hỏi mở

- Danh sách mật khẩu phổ biến cần chặn — Đã quyết: D-010 (mục ≥ 12 ký tự trong danh sách 100k NCSC).
- RLS theo tenant có áp dụng không — Đã quyết: D-015 (chưa; một công ty, `company_id` là khoá phạm vi dự phòng, kiểm quyền ở `can()`).
- Thời hạn lưu `session`, `login_attempt` khi pháp chế chưa chốt — Đã quyết: D-016 (cấu hình mặc định thận trọng; pháp chế chốt ở F02).
- Băm mật khẩu — Đã quyết: D-003 (Argon2id).
