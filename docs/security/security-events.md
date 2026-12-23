# Sự kiện bảo mật (SEC-LOG-001/002)

Mỗi sự kiện là một dòng log JSON (stdout) do `lib/nen/security-event.ts` ghi, có thêm hàng kiểm toán chuỗi băm ở
`audit_event` cho hành động nghiệp vụ (kèm `source_ip`, `user_agent` — migration 0017).

**Schema** (`securityEventSchema`): `timestamp` (UTC ISO-8601, `Z`, ms) · `event` · `actor` `{type: user|service|anonymous, id|null}` ·
`target` `{type, id|null}` · `outcome` (`success|denied|error`) · `source_ip` · `user_agent` · `request_id` (+ `trace_id`, `span_id`).
Không ghi email, mật khẩu, token. Thành công = mức INFO, từ chối = WARN, lỗi = ERROR.

| event                     | Khi nào                                          | outcome        | Nơi phát                      |
| ------------------------- | ------------------------------------------------ | -------------- | ----------------------------- |
| `account.changed`         | tạo/vô hiệu tài khoản, cấp/thu hồi vai trò qua màn hình quản lý (`detail.action`; chỉ id) | success | `lib/identity/user-routes.ts` |
| `auth.login`              | đăng nhập thành công / sai thông tin; xác thực lại trước thao tác không đảo ngược (`detail.step = reauth`) | success/denied | `lib/identity/auth.ts`, `lib/identity/account.ts` |
| `auth.logout`             | đăng xuất                                        | success        | `lib/identity/routes.ts`      |
| `auth.mfa`                | thử thách TOTP cấp / mã đúng / mã sai, thử thách không hợp lệ, phiên thiếu bước hai (`MFA_REQUIRED`); mã TOTP thiếu/sai/phát lại khi xác thực lại | success/denied | `lib/identity/auth.ts`, `lib/identity/mfa.ts`, `lib/http/index.ts`, `lib/identity/account.ts` |
| `auth.mfa_reset`          | vận hành đặt lại TOTP (`npm run -s mfa:reset`)   | success        | `scripts/mfa-reset.ts`        |
| `auth.password_changed`   | tự đổi mật khẩu (`detail.temporary = false`) hoặc quản trị/HR đặt mật khẩu tạm (`true`) | success | `lib/identity/user-routes.ts` |
| `auth.rate_limited`       | vượt 5 lần sai mật khẩu / 15 phút; vượt 10 lần sai mã TOTP / 15 phút / người dùng (cả khi xác thực lại) | denied | `lib/identity/auth.ts`, `lib/identity/mfa.ts`, `lib/identity/account.ts` |
| `authz.denied`            | từ chối quyền (403) ở `authorize`/`withActor`    | denied         | `lib/http/index.ts`           |
| `input.validation_failed` | dữ liệu gửi lên sai schema (400)                 | denied         | `lib/http/index.ts`           |
| `ops.alert`               | cảnh báo vận hành bắn (error) / hết (success)    | error/success  | `lib/ops/sinks.ts`            |

## Chưa nối (tính năng chưa tồn tại hoặc chưa phát sự kiện log)
Cấp/thu hồi token, đổi vai trò bằng lệnh vận hành (`admin:create`; đã có audit `grant.*`), xuất dữ liệu
nhạy cảm, upload, đổi cấu hình, lỗi deserialize, lỗi TLS backend — SEC-LOG-001 còn thiếu các mục này.
