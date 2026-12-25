---
title: DPIA — X-Company (đã lập, chờ nộp)
version: 2
updated: 2026-10-19
status: ĐÃ LẬP — CHỜ chủ dự án nộp cho cơ quan chuyên trách trong 60 ngày kể từ ngày bắt đầu xử lý thật; chưa có xác nhận pháp chế
---

# DPIA — X-Company · phiên bản 1 · 2026-10-19

> **Trạng thái: Đã lập — CHỜ chủ dự án nộp cho cơ quan chuyên trách trong 60 ngày kể từ ngày bắt đầu xử lý thật; chưa có xác nhận pháp chế.**
> Chờ pháp chế duyệt. Hồ sơ do nhóm phát triển lập theo nội dung Mẫu số 10 (NĐ 356/2025/NĐ-CP Điều 19 khoản 3 — nguồn mức B: bản sao thương mại, chưa đối chiếu Công báo; NĐ 356/2025 thay NĐ 13/2023 từ 2026-01-01). Mọi giá trị pháp lý ghi kèm nguồn + mức tin cậy; người quyết = chủ dự án uỷ quyền cho phiên chính (D-029…D-033). **Không có điều nào ở đây là "pháp chế đã duyệt".** Nộp hồ sơ cho cơ quan nhà nước là việc của chủ dự án, agent không nộp. Chưa xử lý dữ liệu người dùng thật nào tại thời điểm lập.
> Khung pháp lý: [../PROJECT.md](../PROJECT.md) mục 10; nghiên cứu: [research/2026-10-19-luat-vn-du-lieu-lao-dong.md](research/2026-10-19-luat-vn-du-lieu-lao-dong.md). Mẫu khung: `.xtemplates/framework/templates/DPIA.md`.

## 0. Thông tin liên hệ
| Trường | Giá trị |
|---|---|
| Vai trò của tổ chức | Bên Kiểm soát (công ty sử dụng) |
| Tổ chức (tên pháp nhân, địa chỉ, người đại diện) | `<chủ dự án điền>` |
| Người phụ trách bảo vệ dữ liệu / liên hệ | `<chưa chỉ định — chủ dự án điền>`; kênh nhận yêu cầu chủ thể: HR (quyền `privacy.manage`) |
| Trạng thái nộp | **chưa nộp** (hạn: 60 ngày kể từ ngày bắt đầu xử lý thật — mức B, chưa xác minh bản chính) |
| Cập nhật kế tiếp | khi đổi mục đích/bên nhận/cờ thu GPS; định kỳ theo quy định |

### 0b. Chưa có pháp nhân — điều kiện trước khi xử lý thật (D-043)
- **Bên kiểm soát dữ liệu phải là pháp nhân.** Trong lúc dự án chưa thành lập công ty, hệ thống chỉ chạy với dữ liệu mẫu/seed của chính nhóm phát triển; **không xử lý dữ liệu cá nhân thật của bên thứ ba** (nhân viên, khách truy cập, ứng viên của một tổ chức khác). Bật `RUM_ENABLED` hoặc đưa người dùng thật vào chỉ sau khi có pháp nhân.
- **Mốc 60 ngày** để nộp hồ sơ này tính từ **ngày xử lý dữ liệu thật đầu tiên**, không tính từ ngày lập hồ sơ (mức B, chưa đối chiếu bản chính).
- **Ưu đãi cho startup** (Luật 91/2025/QH15 Điều 38, nguồn mức B) không áp dụng khi xử lý dữ liệu nhạy cảm (GPS) hoặc quy mô lớn; vì vậy GPS **tắt mặc định** và có cổng server (cờ + đồng ý riêng), xem mục 3.
- Hạ tầng đã dựng sẵn và kiểm cục bộ (sao lưu off-site, KMS, giám sát, staging TLS) để bật khi có pháp nhân; các bước còn lại ở mục 9.

## 1. Mục đích, loại dữ liệu, chủ thể
Chi tiết từng cột: [privacy/data-map.yaml](privacy/data-map.yaml), [compliance/data-inventory.csv](compliance/data-inventory.csv).

| Mục đích | Dữ liệu | Chủ thể | Nguồn | Căn cứ (đề xuất, mức tin cậy) |
|---|---|---|---|---|
| Quản lý nhân sự, chấm công, công việc | họ tên, email/SĐT công việc, ngày vào/nghỉ, ca, giờ vào/ra, nghỉ phép (lý do tự do — có thể nhạy cảm) | nhân viên (20–200 người) | HR nhập; nhân viên tự chấm công | thực hiện hợp đồng lao động / nghĩa vụ pháp lý (Luật 91/2025 Đ19, Đ25 — A) |
| Đối soát vị trí chấm công | toạ độ, độ chính xác — **nhạy cảm**; **tắt mặc định** | nhân viên | thiết bị nhân viên | đồng ý RIÊNG + nhân viên biết biện pháp giám sát (Luật 91/2025 Đ25.3, Đ31.3a — A); **chưa bật** |
| Tiếp nhận yêu cầu website | họ tên, email/SĐT, nội dung | khách truy cập | form công khai | đồng ý (lưu phiên bản thông báo) |
| Tuyển dụng | họ tên, email, SĐT, thư xin việc | ứng viên | form công khai | đồng ý; "kho nhân tài" = đồng ý RIÊNG, tách biệt, không tích sẵn |
| An ninh hệ thống | IP, user agent, email đăng nhập | người dùng | tự động | lợi ích chính đáng (pháp chế xác nhận khi chạy thật) |
| Đo hiệu năng web (RUM tự làm, D-042; cờ `RUM_ENABLED`, tắt mặc định) | **không định danh trực tiếp** (không IP, UA, mã người dùng; không dùng để nhận diện cá nhân): nhãn trang đã chuẩn hoá (tập giá trị bị chặn, không id/slug/query), tên chỉ số, giá trị đo, loại điều hướng, thời điểm nhận (làm thô theo phút) | khách truy cập, người dùng | trình duyệt (beacon) | không có định danh nên coi là ngoài phạm vi dữ liệu cá nhân (đánh giá thận trọng: nếu pháp chế xem thời điểm + nhãn trang là gián tiếp định danh thì căn cứ là lợi ích chính đáng đo hiệu năng); không IP, user agent, cookie, mã thiết bị/người dùng (bảng `rum_sample`); không bên thứ ba. Giới hạn tần suất dùng băm IP trong `public_rate_event` (xoá sau 1 ngày) |

**Dữ liệu sinh trắc / ảnh khuôn mặt: KHÔNG thu** (D-032). Đã kiểm mã ngày 2026-10-19: không có mã chụp ảnh/camera/nhận diện khuôn mặt; hạng mục chấm công chỉ có `source` ∈ {qr, gps, kiosk}; mô-đun tệp (`lib/files`) chỉ nhận tài liệu đính kèm theo đối tượng nghiệp vụ, không dùng cho ảnh chấm công. Ràng buộc nằm ở thiết kế (SPEC-attendance: GPS chỉ là tín hiệu đối soát, QR là chính) và ở việc không có luồng thu; **chưa có rào kỹ thuật chủ động chặn** nếu sau này có người thêm.
**GPS — cổng server đã có (T-051, 2026-10-19):** giao diện không gọi định vị; API chấm công chỉ **nhận và lưu** toạ độ khi (1) cờ `GEO_CAPTURE_ENABLED=true` (mặc định TẮT) **và** (2) nhân viên có bản ghi đồng ý RIÊNG `geo_attendance` còn hiệu lực trong `consent_record` (rút đồng ý hoặc bị hạn chế xử lý → dừng thu ngay ở lần gửi kế tiếp). Ngược lại server **bỏ toạ độ** (không lưu, không báo lỗi với client cũ, phản hồi `geo_stored: false`) và audit ghi `geoDropped` = `flag_off|no_consent` — audit không bao giờ chứa toạ độ. Toạ độ được lưu thì **mã hoá AES-256-GCM** (`attendance_event.geo_enc`, [encryption-at-rest](security/encryption-at-rest.md)). Test: `tests/db/geo-consent.test.ts`, `tests/http/attendance-events.test.ts` (S-AT-14..17). **Cách bật (việc của người, sau DPIA nộp + xác nhận HR/pháp chế):** đặt `GEO_CAPTURE_ENABLED=true`, đặt khoá `DATA_ENCRYPTION_KEYS`/`DATA_INDEX_KEY`, thông báo cho nhân viên rồi để họ tự đồng ý ở trang Cá nhân (khối "Vị trí khi chấm công", `POST /api/app/me/geo-consent`; ô không tích sẵn, chỉ nhận khi cờ bật, rút lúc nào cũng được, DSAR `withdraw_consent` vẫn dùng được). Giao diện chấm công hiện chưa gọi định vị, nên bật cờ chưa làm web app gửi toạ độ.

## 2. Luồng dữ liệu và bên nhận
Sơ đồ DFD và ranh giới tin cậy: [THREAT-MODEL.md](THREAT-MODEL.md) mục 2. Bên nhận: SMTP giao dịch và Web Push (khi có, D-005; dữ liệu tối thiểu), hệ lương/kế toán nhận CSV bảng công (thủ công). **Không chuyển dữ liệu ra nước ngoài theo thiết kế**; nhà cung cấp hạ tầng/SMTP ở nước ngoài cần hồ sơ riêng — `<chủ dự án điền khi chọn nhà cung cấp>`.

## 3. Cách xin đồng ý và quyền chủ thể
- Khách/ứng viên: đồng ý bắt buộc ở form, lưu `consent_at` + `consent_notice_version`; bản ghi đồng ý chỉ thêm `consent_record` (mục đích, phiên bản, thời điểm, kênh, băm văn bản hiển thị); rút = dòng mới. Mục đích dựa trên đồng ý: `inquiry_contact`, `job_application`, `talent_pool` (kho nhân tài — ô riêng, không tích sẵn, rút được bất kỳ lúc nào; HR ghi yêu cầu `withdraw_consent` kèm `purposes: ["talent_pool"]` để rút riêng mà không dừng xét tuyển, bỏ trống = rút mọi đồng ý).
- Nhân viên: xử lý theo hợp đồng lao động, không dựa trên đồng ý; thông báo xử lý dữ liệu lúc vào làm — `<HR soạn>`; GPS chỉ khi có đồng ý riêng và nhân viên biết biện pháp giám sát.
- Quyền chủ thể (HR ghi `data_subject_request`, mã hồ sơ — không email/SĐT). Hạn theo loại (D-029; NĐ 356/2025 Điều 5 — mức B, số ngày gia hạn khoản 2–4 **chưa xác minh**):

| Loại | Hạn thực hiện | Cấu hình |
|---|---|---|
| xem (access), chỉnh sửa (rectify), cung cấp (export) | 10 ngày | `DSAR_DAYS_ACCESS` |
| rút đồng ý, hạn chế, phản đối | 15 ngày | `DSAR_DAYS_RESTRICT` |
| xoá | 20 ngày | `DSAR_DAYS_DELETE` |
| phản hồi "đã nhận" (mọi loại) | 2 ngày làm việc (bỏ T7, CN; chưa loại ngày lễ) | `DSAR_RESPOND_WORKDAYS` |
| gia hạn | tối đa MỘT lần, kèm lý do, khi chưa quá hạn; GIẢ ĐỊNH +15 ngày | `DSAR_EXTEND_DAYS` |

  Danh sách quá hạn (thực hiện hoặc phản hồi): `GET /api/app/privacy/requests?overdue=1`; cảnh báo vận hành `XCLocalDsarOverdue`. Xoá: ẩn danh cùng hàm với job lưu giữ, xoá blob (sau commit qua outbox `files.blob_delete`, thử lại có trần; chưa xoá được → DLQ có cảnh báo), che outbox, dừng xử lý; giữ bằng chứng đồng ý và nhật ký (không định danh). Nhân viên (T-121, D-075): xoá tài khoản đăng nhập (thu hồi phiên/quyền, xoá mật khẩu băm + bí mật TOTP, email/tên hiển thị thay bằng giá trị không định danh, xoá thông báo/lần đăng nhập/lần sai TOTP/phản hồi idempotency), xoá email công việc + SĐT, xoá toạ độ GPS, rút đồng ý; hồ sơ lao động (họ tên, mã, ngày vào/nghỉ, lịch sử công tác) và bảng công/phép/đơn từ/giờ dự án giữ; bình luận, bằng chứng, tệp công việc giữ như tài liệu nghiệp vụ (chờ pháp chế xác nhận căn cứ) — đánh dấu `retained_by_law` kèm căn cứ từng danh mục; kết quả yêu cầu ghi phần xoá (số đếm theo loại) và phần giữ (lý do). Nhân viên tự phục vụ ở trang Cá nhân (`POST /api/app/me/delete`): xác thực lại trong cùng request (mật khẩu + TOTP nếu đã bật, mã không dùng lại được; sai tính vào bộ đếm đăng nhập/TOTP) và gõ chuỗi xác nhận.
- Bản xuất của nhân viên (`GET /api/app/privacy/requests/:id/export`): hồ sơ, tài khoản (email đăng nhập, tên hiển thị), lịch sử công tác, ca được giao, tổng lượt chấm công theo tháng, bảng công đã chốt (phiên bản hiện hành), đơn nghỉ (lý do đã giải mã), sổ phép, đơn làm thêm, sửa công, công tác và làm từ xa, giờ dự án, giải trình đối chiếu và ngoại lệ kỳ công, xác nhận và báo sai bảng công, thiết bị đã bật thông báo đẩy (chỉ tên dịch vụ và lúc bật), bình luận, bằng chứng, tên tệp và tiêu đề tài liệu đã tải lên, thông báo, đồng ý. Không kèm id/tên người duyệt. Ghi chú duyệt và giải trình do người khác viết nên HR đọc lại trước khi gửi (nhắc trên màn hình). **Chưa gồm**: từng lượt chấm công và toạ độ GPS, việc được giao, phiên/lần đăng nhập, nhật ký kiểm toán.
- Chưa làm được: xoá khỏi **bản sao lưu**; báo xoá cho bên thứ ba; tự phục vụ cho liên hệ/ứng viên công khai và tài khoản không gắn nhân viên (đi qua HR, HR xác minh danh tính ngoài hệ thống); thao tác gỡ cờ hạn chế; rút riêng "kho nhân tài" qua giao diện (hiện rút đồng ý = rút mọi đồng ý đang hiệu lực).

## 4. Chính sách lưu trữ, xoá, huỷ (D-030)
Mọi số là cấu hình ở `lib/nen/env.ts` (nguồn + mức tin cậy ở chú thích); số cụ thể là lựa chọn thận trọng của chủ dự án uỷ quyền, **chưa có xác nhận pháp chế**.

| Dữ liệu | Thời hạn | Nguồn · mức |
|---|---|---|
| Liên hệ khách | 24 tháng rồi ẩn danh | Luật 91/2025 Đ3.3, Đ14.1 — A |
| Ứng viên không trúng tuyển | ẩn danh 30 ngày sau khi chốt kết quả | Luật 91/2025 Đ25.1c — A |
| Ứng viên có đồng ý "kho nhân tài" còn hiệu lực | 12 tháng sau khi chốt; rút đồng ý → quay về 30 ngày | thoả thuận (Đ25.1c) |
| Ứng viên chưa chốt quá 365 ngày | ẩn danh (lưới an toàn) | lựa chọn thiết kế |
| Nhân viên đã chấm dứt hợp đồng | xoá SĐT/email ngay sau ngày chấm dứt (`RETENTION_EMPLOYEE_TERMINATED_DAYS`=0); giữ họ tên + mã + công/lương tới 10 năm rồi ẩn danh họ tên, xoá văn bản tự do (lý do và ghi chú duyệt của đơn nghỉ/làm thêm/sửa công/công tác/giờ dự án, giải trình, bình luận trên đơn), tên tệp đã tải lên và tiêu đề tài liệu | Luật 91/2025 Đ25.2c — A; 10 năm: Luật Kế toán Đ41.5b — B (nhóm 5 hay 10 năm chưa xác minh) |
| Chấm công, lương, chứng từ | 10 năm | như trên |
| Hồ sơ vi phạm dữ liệu | 5 năm sau khắc phục (`RETENTION_BREACH_RECORD_YEARS`; chưa có bảng) | NĐ 356/2025 Đ29.1c — B |
| Phiên 30 ngày, login_attempt 90 ngày, outbox đã gửi 30 ngày | xoá | D-016 |
| Mẫu RUM `rum_sample` (không định danh trực tiếp) 30 ngày (`RETENTION_RUM_DAYS`); `public_rate_event` (băm IP đếm tần suất) 1 ngày | xoá | lựa chọn thiết kế (D-042; tối thiểu hoá lưu trữ) |
| Kho lỗi tự host `error_group` (thông điệp lỗi đã che bí mật/PII, có thể sót dữ liệu cá nhân; không IP/UA/mã người dùng) | xoá nhóm không gặp lại sau 30 ngày kể từ lần gặp cuối (`RETENTION_ERROR_DAYS`, trần 180) | lựa chọn thiết kế (T-122; tối thiểu hoá lưu trữ) |
| Toạ độ GPS chấm công (`attendance_event.geo_*`, chỉ khi bật thu GPS) | xoá toạ độ (bản mã + bản rõ) sau 90 ngày kể từ lúc server nhận (`RETENTION_GEO_DAYS`; sự kiện chấm công giữ) | GIẢ ĐỊNH tối thiểu hoá (D-056) — pháp chế chốt trước khi bật GPS |
| Bản sao lưu | theo `BACKUP_KEEP` | — |

Hạn chế đã biết: dòng chấm công/lương không xoá được (cấm DELETE) nên sau 10 năm chỉ ẩn danh họ tên và xoá văn bản tự do, chưa xoá dòng; lý do trong sổ phép (`leave_ledger`) và trong nhật ký kiểm toán là sổ chỉ thêm nên còn lại; bản xuất kỳ công (`period_export`) không sửa được nên họ tên trong tệp CSV (`content`) còn lại, và các bản phát hành lại trước 2026-12-23 còn lý do sửa công trong `reason` (từ đó chỉ ghi mã đề nghị); bình luận trên công việc, dự án và nội dung bằng chứng công việc giữ như tài liệu nghiệp vụ, không bị job xoá (bình luận trên đơn thì xoá); ứng viên trúng tuyển (`hired`) không bị job ứng viên đụng tới và chưa có liên kết hồ sơ ứng tuyển → nhân viên nên chưa ẩn danh khi chấm dứt hợp đồng; tài khoản đăng nhập (`app_user`) của người đã nghỉ chưa có job xoá email.

## 5. Biện pháp bảo vệ
| Biện pháp | Bằng chứng |
|---|---|
| Kiểm quyền ở server, mặc định từ chối | [THREAT-MODEL.md](THREAT-MODEL.md) T6, T11; `tests/unit/authz.test.ts` |
| Mật khẩu Argon2id, phiên băm, CSRF, giới hạn đăng nhập | `tests/http/auth.test.ts` |
| Nhật ký kiểm toán chỉ thêm, chuỗi băm | `tests/db/audit.test.ts` |
| Role DB tối thiểu quyền | `tests/db/migrate.test.ts` |
| Mã hoá at-rest tầng ứng dụng (SĐT, lý do nghỉ, toạ độ GPS, tệp tải lên) | [security/encryption-at-rest.md](security/encryption-at-rest.md); `tests/db/encryption.test.ts` (faithful-fixture, khoá env — KMS/HSM + mã hoá volume là việc hạ tầng thật) |
| Sao lưu mã hoá (openssl) | T-045: `scripts/backup.sh`, `tests/db/backup-restore.test.ts` |
| Quy trình sự cố và thông báo vi phạm | [ops/runbooks/data-breach.md](ops/runbooks/data-breach.md) (nháp, chưa diễn tập) |

## 6. Đánh giá rủi ro cho chủ thể
| ID | Rủi ro | Khả năng | Mức nghiêm trọng | Biện pháp | Còn lại |
|---|---|---|---|---|---|
| DP-01 | lộ vị trí/hồ sơ nhân sự do truy cập trái phép | TB | Cao | T6, T11, T12 ([THREAT-MODEL.md](THREAT-MODEL.md)) | thấp nếu test đủ |
| DP-02 | dùng vị trí ngoài mục đích đối soát công | TB | Cao | cổng server: cờ `GEO_CAPTURE_ENABLED` tắt mặc định + đồng ý riêng còn hiệu lực, ngược lại bỏ toạ độ (T-051); toạ độ lưu mã hoá; chỉ HR theo quyền | mở: chính sách nội bộ `<HR>`, xác nhận pháp chế trước khi bật |
| DP-03 | giữ dữ liệu quá hạn | TB | TB | job lưu giữ theo D-030, test DB từng nhánh | mở: sao lưu, dòng công/lương sau 10 năm, `app_user` |
| DP-04 | không đáp ứng quyền chủ thể đúng hạn | TB | TB | hạn theo loại + phản hồi 2 ngày làm việc + cảnh báo quá hạn | thấp nếu HR theo dõi; số ngày gia hạn là giả định |
| DP-05 | thu sinh trắc/ảnh khuôn mặt ngoài ý định | Thấp | Cao | không có luồng thu (đã kiểm mã 2026-10-19) | chưa có rào kỹ thuật chủ động |
| DP-06 | ép đồng ý "kho nhân tài" (dark pattern) | Thấp | TB | ô riêng, không tích sẵn, không gộp đồng ý hồ sơ | thấp |

## 7. Tự đánh giá
Đã đủ nội dung theo Mẫu số 10 ở mức kỹ thuật. **Chưa đủ điều kiện nộp** cho tới khi chủ dự án hoàn tất mục 9.

## 8. Ký
| Vai trò | Tên | Ngày |
|---|---|---|
| Người lập | nhóm phát triển (phiên chính, uỷ quyền chủ dự án) | 2026-10-19 |
| Đại diện pháp nhân | `<điền>` | |
| Pháp chế xác nhận | `<chưa có — không ghi "đã duyệt">` | |

## 9. Khi chạy thật — việc của NGƯỜI
1. Chủ dự án **nộp hồ sơ này cho cơ quan chuyên trách trong 60 ngày** kể từ ngày bắt đầu xử lý dữ liệu thật đầu tiên; lưu biên nhận (agent không nộp).
2. Luật sư đọc bản chính thức Luật 91/2025/QH15 và NĐ 356/2025/NĐ-CP (hiện đọc qua bản sao thương mại, mức A/B): đối chiếu Điều 5 (hạn + số ngày gia hạn khoản 2–4), Điều 19.3 (Mẫu số 10), Điều 29.
3. Luật sư/kế toán xác nhận 5 hay 10 năm cho bảng lương/chấm công (Luật Kế toán 2015 sửa bởi 56/2024) và thời hạn hồ sơ nhân sự; Luật Lưu trữ 2024.
4. HR chốt nội quy ca/OT/nghỉ (mặc định theo luật, RK-001) và soạn thông báo xử lý dữ liệu cho nhân viên.
5. **Thành lập pháp nhân** (bên kiểm soát), chỉ định người phụ trách bảo vệ dữ liệu, điền thông tin pháp nhân (mục 0); chỉ sau đó mới xử lý dữ liệu thật và bắt đầu tính 60 ngày (mục 0b, D-043).
6. **Trước khi bật GPS:** nhân viên được thông báo biện pháp giám sát + đồng ý riêng; cổng server cho `geo` ĐÃ CÓ (T-051) và nhân viên tự cấp/rút ở trang Cá nhân; cần thêm thông báo cho nhân viên; xác nhận HR/pháp chế (kế hoạch §12).
7. Hạ tầng: KMS/HSM giữ khoá dữ liệu tách khỏi máy chủ ứng dụng/CSDL, mã hoá đĩa/volume Postgres, giữ khoá sao lưu riêng, quy trình xoá khỏi sao lưu, nhà cung cấp SMTP/hạ tầng ở nước ngoài (nếu có).
