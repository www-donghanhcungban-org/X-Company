---
title: SPEC-website-cms
features: [F-003]
status: approved
approved_by: "autopilot D-006"
approved_at: 2026-10-18
updated: 2026-12-24
---

# SPEC — Website công ty, CMS, liên hệ & tuyển dụng (F-003)

Trạng thái: Approved for implementation (D-006)

> Nguồn: kế hoạch §3 (Website), §8. Nghiệm thu: AT01. Cập nhật 2026-12-23.

## Trang công khai
Trang chủ, Giới thiệu, Dịch vụ (danh sách + chi tiết), Dự án tiêu biểu, Năng lực & chứng nhận, Tin tức, Tuyển dụng
(danh sách + chi tiết + nộp hồ sơ), Liên hệ. Nội dung lấy từ CMS (`cms_page` theo `slug` + `type`); chỉ phiên bản
`published` và `publish_at ≤ now` được render. Tiếng Việt (`lang="vi"`); cấu trúc sẵn `locale` cho P1 tiếng Anh.

## CMS
- `cms_page(id, company_id, type, slug, locale)` + `cms_revision(page_id, version, title, summary, body_markdown, seo_title, seo_description, canonical_url, status, author, reviewer, publish_at, created_at)`.
- Luồng: `draft → in_review → approved → published`; `archived`. Người duyệt ≠ tác giả (R5). Hoàn tác = xuất bản lại phiên bản cũ thành phiên bản mới (không sửa lịch sử).
- Màn hình quản trị ở `/app/quan-ly/noi-dung`. Chỉ tác giả sửa và gửi duyệt bản nháp của mình; mọi thao tác gửi `tag` của bản đang xem, bản đã đổi → 409 `VERSION_CONFLICT` (người duyệt chỉ duyệt đúng nội dung đã đọc).
- `archived_at` là **mốc gỡ**, không phải cờ đang ẩn: trang `live` khi có bản `published` với `publish_at ≤ now` và sau mốc gỡ; `scheduled` khi chỉ có bản hẹn giờ; `archived` khi đã gỡ và không còn bản nào hiện. Giờ hẹn phải ở tương lai; huỷ được lịch của bản chưa tới giờ.
- Chưa có (hoặc đã gỡ) trang `chinh-sach-du-lieu`: website hiện bản mặc định mô tả đúng cách phần mềm xử lý dữ liệu và nói rõ chưa nêu pháp nhân.
- Xem trước bản nháp chỉ qua route nội bộ có xác thực; bản chưa duyệt **không** xuất hiện ở route công khai, sitemap, tìm kiếm (AT01).
- Markdown render an toàn: không cho HTML thô (escape), liên kết `javascript:` bị loại; ảnh phải có `alt` (cảnh báo khi duyệt nếu thiếu).
- SEO: `<title>`, mô tả, canonical, Open Graph, `sitemap.xml` (chỉ trang published), `robots.txt` (chặn `/app`, `/api`), redirect khi đổi slug (`cms_redirect`), chỉ khi trang đích đang công khai.

## Liên hệ & tuyển dụng
- Form liên hệ: họ tên (bắt buộc, ≤ 120), phương thức liên hệ (email hoặc điện thoại hợp lệ — ít nhất một), nhu cầu (≤ 4.000), dịch vụ quan tâm (tuỳ chọn), đồng ý xử lý dữ liệu (bắt buộc, lưu phiên bản thông báo quyền riêng tư đã hiển thị), tệp tuỳ chọn (≤ 10 MB⚙, pdf/png/jpg/docx dò theo nội dung) — hoãn sang P1 cùng hàng cách ly + quét tệp (D-013); P0 chỉ nhận tệp từ người dùng nội bộ.
- Gửi thành công → **đúng một** `inquiry` có mã `YC-YYYYMMDD-NNNN`, `source` (trang/UTM), `assignee` theo quy tắc định tuyến (dịch vụ → người phụ trách; mặc định hàng chung kinh doanh), `due_at` = +1 ngày làm việc⚙, lịch sử trạng thái `new → assigned → in_progress → qualified|closed`.
- Chống gửi trùng: client gửi `submission_id` (UUID sinh khi mở form); cùng id → trả cùng mã hồ sơ (không tạo thêm).
- Chống spam nhiều lớp: trường bẫy ẩn (honeypot) có giá trị → trả 200 giả nhưng không lưu; thời gian điền < 3 s → đánh dấu `suspected_spam`; giới hạn 5 lần/10 phút/IP → 429. Chưa có thử thách bổ sung (captcha).
- Hồ sơ ứng viên (`job_application`) tách quyền: chỉ vai trò `hr` (và grant tuyển dụng) đọc; `sales`/`editor` không thấy.
- Hộp tiếp nhận: `/app/quan-ly/lien-he` (`sales`: trạng thái, người phụ trách, ghi chú, quy tắc phân công) và `/app/quan-ly/ung-vien` (`hr`: thư, tệp, trạng thái `new → screening → interview → offer → hired`, hoặc `rejected`/`withdrawn`; kết quả cuối không mở lại). Không khớp quy tắc phân công, hoặc người nhận đã mất quyền → yêu cầu ở `new` và mọi người có `inquiry.manage` được báo.
- **Sửa dữ liệu theo yêu cầu của chủ thể** (quyền chỉnh sửa): chỉ qua một yêu cầu `rectify` đang mở ở `/app/quan-ly/quyen-du-lieu`, người có `privacy.manage` (HR) mở "Sửa dữ liệu" (`/app/quan-ly/quyen-du-lieu/:id`, `POST /api/app/privacy/requests/:id/rectify`). Sửa được họ tên, email, điện thoại, nhu cầu hoặc thư ứng tuyển, cùng luật với biểu mẫu công khai (liên hệ cần email hoặc điện thoại; ứng viên bắt buộc email). `sales` không sửa được nội dung khách viết.
  - Chống ghi đè bằng `version` (trigger tăng ở mọi đường đổi cột cá nhân, gồm ẩn danh); hồ sơ đã ẩn danh không sửa được; hồ sơ đang bị hạn chế hoặc đã rút đồng ý vẫn sửa được vì sửa cho đúng là quyền của chủ thể, không phải xử lý tiếp.
  - Dấu vết: audit `privacy.rectify` trên hồ sơ nêu trường nào đổi và mã yêu cầu, **không có giá trị cũ hay mới**; kết quả yêu cầu chỉ có tên trường (`corrected_fields`). Liên hệ có thêm một dòng lịch sử để người đang xử lý biết thông tin vừa đổi.
  - Lưu xong yêu cầu ở "Đang xử lý"; người xử lý xem lại rồi mới hoàn tất. Hoàn tất mà không có trường nào được ghi nhận thì kết quả là `handled_by: manual` (vd gửi lại tệp CV) và thẻ yêu cầu nói rõ điều đó. Yêu cầu của nhân viên: liên kết tới hồ sơ nhân viên, lúc hoàn tất ghép tên các trường đã sửa ở đó kể từ khi nhận yêu cầu.
  - **Chưa có:** thay tệp CV của ứng viên; sửa ngoài yêu cầu của chủ thể.
- Phản hồi cho khách không lộ thông tin nội bộ (chỉ mã hồ sơ + thông điệp).

## Kịch bản
- S-WEB-01 (AT01): gửi liên hệ hợp lệ → 201 + mã hồ sơ; DB có 1 `inquiry` `assigned` có `due_at`; gửi lại cùng `submission_id` → cùng mã, vẫn 1 hồ sơ.
- S-WEB-02 (AT01): trang ở trạng thái `in_review` → GET công khai 404; không có trong sitemap.
- S-WEB-03: tác giả tự duyệt bản của mình → 409 `SELF_APPROVAL`.
- S-WEB-04: honeypot có giá trị → 200, không có bản ghi.
- S-WEB-05: `sales` mở hồ sơ ứng viên → 403.
- S-WEB-06: body markdown chứa `<script>` → hiển thị dạng chữ, không thực thi.
- S-WEB-30: yêu cầu chỉnh sửa của khách liên hệ/ứng viên → HR sửa trường sai → dữ liệu mới hiện ở hộp tiếp nhận và bản xuất; audit và kết quả yêu cầu chỉ có tên trường, không có giá trị cũ hay mới.
- S-WEB-31: không phải HR, HR công ty khác, yêu cầu loại khác, yêu cầu đã đóng, hồ sơ đã ẩn danh hoặc bản cũ → 403/404/409, dữ liệu giữ nguyên.
- S-WEB-32: liên hệ thiếu cả email lẫn điện thoại, ứng viên thiếu email, nội dung quá dài → 400/422; hồ sơ đang bị hạn chế xử lý vẫn sửa được.
- S-WEB-33: yêu cầu chỉnh sửa của nhân viên → sửa ở hồ sơ nhân viên → hoàn tất ghi đúng tên trường đã sửa kể từ khi nhận yêu cầu.
- S-WEB-40: khách chọn dịch vụ ở biểu mẫu liên hệ (hoặc mở từ trang dịch vụ, `?dich-vu=<slug>` điền sẵn) → yêu cầu mang mã dịch vụ nên khớp quy tắc phân công của dịch vụ đó; bỏ trống vẫn gửi được; danh sách chỉ có dịch vụ đang công khai.
- S-WEB-41: biên tập viên tải ảnh PNG/JPEG/WebP kèm mô tả → bản lưu không còn EXIF, GPS, XMP, chú thích hay dữ liệu sau ảnh; hướng xoay được giữ.
- S-WEB-42: SVG, HTML, PDF, ảnh hỏng, thiếu mô tả → 422; quá 5 MB → 413; người không có quyền soạn → 403.
- S-WEB-43: ảnh chỉ xem công khai được khi một trang đang hiện dùng nó (ảnh đại diện hoặc trong nội dung); nháp, hẹn giờ, bản đã thay, trang đã gỡ, công ty khác → 404; người soạn, người duyệt xem trước được.
- S-WEB-44: người có cả quyền hộp tiếp nhận và quyền tạo dự án chuyển yêu cầu đủ điều kiện thành dự án → hai bên nối nhau bằng mã; dự án không có họ tên, liên hệ hay nội dung của khách.
- S-WEB-45: thiếu một trong hai quyền → 403; công ty khác → 404; sai trạng thái, đã ẩn danh, đã rút đồng ý, đang bị hạn chế, hoặc chuyển lần hai (kể cả cùng lúc) → 409, không tạo dự án.
- Ca biên: `publish_at` tương lai → chưa hiện; trang đã lưu trữ → nội dung cũ không hiện lại, chỉ bản có `publish_at` sau lúc lưu trữ mới hiện, bản hẹn giờ trước đó bị huỷ lịch; trang loại `page` không nhận slug trùng khu vực khác (`app`, `api`, `dich-vu`…); đổi slug → slug cũ 301 sang mới, trừ khi trang đích còn nháp, hẹn giờ hoặc đã gỡ (404; riêng `/chinh-sach-du-lieu` hiện bản mặc định); thiếu cả email lẫn điện thoại → 422.

## Tiêu chí chấp nhận

Mỗi tiêu chí `AC-<MIỀN>-NN` ánh xạ 1-1 tới một kịch bản `S-*` ở mục Kịch bản; test mang mã `S-*` trong `tests/` hoặc `e2e/` (script `npm run -s check:docs` đối chiếu AC → S-ID → test, WF-SDD-003). Loại: chuẩn · lỗi (ca lỗi) · biên.

| ID | Loại | Tiêu chí (Given/When/Then) | Kịch bản (S-ID) |
|---|---|---|---|
| AC-WEB-01 | chuẩn | Given liên hệ hợp lệ, When gửi, Then 201 + mã hồ sơ; DB có 1 `inquiry` `assigned` có `due_at`; gửi lại cùng `submission_id` Then cùng mã, vẫn 1 hồ sơ | S-WEB-01 |
| AC-WEB-02 | lỗi | Given trang ở `in_review`, When GET công khai, Then 404 và không có trong sitemap | S-WEB-02 |
| AC-WEB-03 | lỗi | Given tác giả tự duyệt bản của mình, Then 409 `SELF_APPROVAL` | S-WEB-03 |
| AC-WEB-04 | lỗi | Given honeypot có giá trị, Then phản hồi thành công giả (hiện thực trả 201; spec gốc ghi 200), không có bản ghi | S-WEB-04 |
| AC-WEB-05 | lỗi | Given `sales` mở hồ sơ ứng viên, Then 403 | S-WEB-05 |
| AC-WEB-06 | lỗi | Given body markdown chứa `<script>`, Then hiển thị dạng chữ, không thực thi | S-WEB-06 |
| AC-WEB-30 | chuẩn | Given yêu cầu chỉnh sửa đang mở, When HR sửa Then dữ liệu đổi, audit và kết quả chỉ có tên trường | S-WEB-30 |
| AC-WEB-31 | lỗi | Given sai quyền, sai công ty, sai loại, đã đóng, đã ẩn danh hoặc bản cũ, When sửa Then 403/404/409 và dữ liệu giữ nguyên | S-WEB-31 |
| AC-WEB-32 | biên | Given thiếu liên hệ hoặc quá dài, When sửa Then 400/422; đang hạn chế xử lý Then vẫn sửa được | S-WEB-32 |
| AC-WEB-33 | chuẩn | Given yêu cầu chỉnh sửa của nhân viên, When sửa hồ sơ rồi hoàn tất Then kết quả nêu đúng trường đã sửa | S-WEB-33 |
| AC-WEB-40 | chuẩn | Given dịch vụ đang công khai, When khách chọn và gửi Then yêu cầu có mã dịch vụ và theo quy tắc của dịch vụ; bỏ trống hoặc mã lạ trên địa chỉ Then để trống, vẫn gửi được | S-WEB-40 |
| AC-WEB-41 | chuẩn | Given ảnh có toạ độ GPS, When tải lên Then bản lưu không còn toạ độ và ảnh vẫn hiện đúng | S-WEB-41 |
| AC-WEB-42 | lỗi | Given tệp không hợp lệ hoặc thiếu mô tả, When tải lên Then bị từ chối và không lưu gì | S-WEB-42 |
| AC-WEB-43 | biên | Given ảnh của bản nháp, When khách mở Then 404; xuất bản Then 200; gỡ trang Then 404 | S-WEB-43 |
| AC-WEB-44 | chuẩn | Given yêu cầu `qualified`, When chuyển thành dự án Then dự án mới có liên kết hai chiều và không chứa dữ liệu của khách | S-WEB-44 |
| AC-WEB-45 | lỗi | Given không đủ điều kiện, When chuyển Then 403/404/409 và không có dự án mới; hai người cùng chuyển Then đúng một dự án | S-WEB-45 |

## Ca biên

Nhóm theo PM-SPEC-003 (8 nhóm). "Phủ bởi" nêu test đã có; "chưa có test" là nợ ghi rõ, không phải đã phủ.

| Nhóm | Ca biên | Hành vi mong đợi | Phủ bởi |
|---|---|---|---|
| Rỗng/null | thiếu cả email lẫn điện thoại; không đồng ý xử lý dữ liệu; email sai | 400/422 có chi tiết, không tạo hồ sơ | `tests/http/inquiry.test.ts` |
| Cực đại | tệp tải lên vượt giới hạn; nhu cầu > 4.000 ký tự, họ tên > 120 | tệp: 413; văn bản: bị zod từ chối | `tests/http/files.test.ts` (tệp); giới hạn độ dài form: chưa có test riêng |
| Trùng lặp/idempotency | `submission_id` lặp | cùng mã hồ sơ, không tạo thêm | S-WEB-01 |
| Song song | cùng `submission_id` gửi đồng thời; vượt 5 lần/10 phút bằng request song song | vẫn một hồ sơ; vẫn bị 429 | `tests/http/inquiry.test.ts`, `tests/db/review-pr8.test.ts` |
| Mất mạng giữa chừng | khách mất phản hồi rồi gửi lại | `submission_id` cũ trả cùng mã | S-WEB-01 |
| Thời gian/múi giờ | `publish_at` tương lai; đổi slug; hạn xử lý +1 ngày làm việc (bỏ T7/CN, giờ VN) | chưa hiện; slug cũ 301; `due_at` đúng | `tests/db/cms.test.ts`, `tests/http/public-site.test.ts`, `tests/http/inquiry.test.ts` |
| Quyền | `sales`/`editor` đọc hồ sơ ứng viên; tác giả tự duyệt | 403; 409 | S-WEB-05, S-WEB-03 |
| Tiền/đơn vị | không áp dụng: website P0 không xử lý tiền; đơn vị duy nhất là kích thước tệp (byte) đã nêu ở giới hạn | — | — |

## Câu hỏi mở

- Đính kèm tệp ở form liên hệ công khai — Đã quyết: D-013 (hoãn sang P1 cùng hàng cách ly + quét tệp; P0 chỉ nhận tệp từ người dùng nội bộ).
- Thời hạn lưu hồ sơ liên hệ/ứng viên khi pháp chế chưa chốt — Đã quyết: D-016 (cấu hình mặc định thận trọng: liên hệ 24 tháng, ứng viên 12 tháng; pháp chế chốt ở F02).
- Dịch vụ ngoài (S3, email, push) — Đã quyết: D-005 (tự host, adapter có contract test).
