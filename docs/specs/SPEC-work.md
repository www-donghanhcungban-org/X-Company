---
title: SPEC-work
features: [F-007, F-008, F-009, F-010, F-012]
status: approved
approved_by: "autopilot D-006"
approved_at: 2026-10-18
updated: 2026-12-24
---

# SPEC — Dự án, công việc, nghiệm thu, tiến độ, giờ dự án, tệp, dashboard (F-007…F-010, F-012)

Trạng thái: Approved for implementation (D-006)

> Nguồn: kế hoạch §7, §8, §11. Nghiệm thu: AT09, AT10, AT11, AT02 (tệp). Cập nhật 2026-12-23.

## Mô hình
- `project` (chủ nhiệm, phạm vi, ngày bắt đầu, hạn, trạng thái) → `work_package` (hạng mục, cây) → `task`.
- `task`: `responsible_employee_id` (đúng **một**), `collaborators[]`, `reviewer_employee_id` (người nghiệm thu), `due_date`, `priority`, `estimate_minutes`, `acceptance_criteria` (bắt buộc khi `requires_acceptance`), `evidence_required` (bool), `weight` (chỉ ở hạng mục lá — xem tiến độ), `version` (khoá lạc quan).
- `milestone(project, name, due_date, baseline_due_date)`; `dependency(predecessor, successor, type='FS')`.
- `plan_baseline(project, version, approved_by, approved_at, snapshot JSONB)`: trọng số + hạn đã duyệt.

## Màn hình công việc
- Danh sách việc của tôi (`/app/tasks`, việc theo dự án ở `/app/du-an/:id`) và trang chi tiết (`/app/tasks/:id`): tiêu chí nghiệm thu, bằng chứng, việc đi trước, bình luận, lịch sử, thao tác.
- **Kiểu xem** (`?xem=`): danh sách (mặc định), bảng theo trạng thái (`bang`), lịch theo hạn (`lich`, `kieu=tuan|thang`, `ngay=YYYY-MM-DD`). Áp cho việc của tôi và việc của một dự án; ba kiểu xem dùng cùng điều kiện quyền và cùng tập việc. Chuyển kiểu, chuyển tuần/tháng bằng liên kết; tham số hỏng → về mặc định. Lịch tháng hiện đủ các tuần chứa tháng đó nên có thể gồm vài ngày của tháng liền kề.
- Bảng: mỗi cột tối đa 30 việc, lịch tối đa 200 việc mỗi khoảng; bị cắt thì trang ghi rõ đang hiện bao nhiêu. Lịch nói số việc chưa có hạn (không nằm trên lịch). Đổi trạng thái bằng nút, đúng các thao tác hợp lệ của danh sách/trang chi tiết; không kéo thả.

## Kế hoạch tuần (F-007, kế hoạch §7)
Không có bảng "kế hoạch tuần" riêng: kế hoạch của một tuần là các việc có hạn trong tuần, đọc cùng mốc, ca và nghỉ. Giao việc, đổi người/hạn/đầu ra đi qua đúng luồng việc (W2–W4). Tuần từ Thứ Hai đến Chủ nhật, giờ Việt Nam.
- **Của tôi** (`/app/ke-hoach-tuan`): việc mình thực hiện hoặc phối hợp, ở dự án mình còn đọc được, có hạn trong tuần, việc tồn (đang mở, hạn trước tuần hoặc chưa có hạn), ca và nghỉ đã duyệt của chính mình.
- **Của nhóm** (`/app/ke-hoach-tuan/nhom`): mở được khi có quyền `project.manage`, hoặc quản lý ít nhất một dự án chưa đóng, hoặc có cả `attendance.read` lẫn `project.read` ngoài phạm vi `self`; người khác → 404. Có:
  - mốc chưa đạt có hạn tới hết tuần và việc tồn, của các dự án người xem **đọc được** (cùng luật với danh sách dự án); chỉ dự án mình quản lý mới có biểu mẫu giao;
  - từng người: thành viên các dự án mình quản lý và nhân viên trong phạm vi `attendance.read`; việc có hạn trong tuần, tổng ước lượng;
  - việc mở có hạn trong tuần của người không thuộc danh sách trên (đã nghỉ việc, ngoài phạm vi) nằm ở khối riêng, không bị bỏ im lặng.
- **Ca và nghỉ của người khác** xét theo từng ngày: có `attendance.read` trên phòng ban của người đó ở ngày đó → thấy ca và giờ nghỉ; chỉ quản lý dự án của họ → chỉ thấy "có nghỉ đã duyệt" theo ngày (cùng mức với `ASSIGNEE_ON_LEAVE`), không thấy ca (R4). Không bao giờ hiện loại nghỉ hay lý do nghỉ.
- **Cảnh báo quá tải** khi tổng ước lượng của việc mở trong tuần lớn hơn số phút ca, đã trừ nghỉ giữa ca và phần trùng đơn nghỉ đã duyệt (không biết giờ nghỉ giữa ca nên có thể trừ dư đúng khoảng đó); không thấy ca hoặc không có ca thì không kết luận. Ước lượng chỉ tính việc người đó **thực hiện**, không tính việc phối hợp, ở cả hai trang. Trang nhóm tính trên mọi dự án người xem đọc được; lọc theo dự án chỉ đổi danh sách hiện ra, không đổi tổng và cảnh báo. Trang nói rõ các điều này.
- **Phản hồi** (`POST /api/app/tasks/:id/feedback`): người thực hiện hoặc phối hợp báo `overload` (quá tải) hoặc `missing_condition` (thiếu điều kiện) kèm lý do, khi việc còn mở và đúng `version` đang xem. Ghi một dòng `task_history` (`feedback`), báo quản lý dự án; không đổi trạng thái, hạn hay `version`. Phản hồi còn "chờ xử lý" tới khi việc được sửa (hạn, người, đầu ra, mô tả…) sau đó; người làm báo phần trăm không tính, hoặc việc đóng (mở lại không làm phản hồi cũ chờ trở lại).

## Checklist trong công việc
- `task_checklist_item(task, seq, text, done, version)`, tối đa 50 mục mỗi việc. Thêm, tích, bỏ tích, lên, xuống, bỏ. Ai đọc được việc thì đọc được; người thực hiện, người phối hợp, quản lý dự án sửa được khi việc còn mở.
- Checklist là ghi nhớ của người làm: không thay tiêu chí nghiệm thu, không chặn hay mở thao tác nào, không đổi `reported_pct`, `accepted_pct`, trạng thái hay `version` của việc. Mỗi thay đổi có lịch sử và audit (chỉ id mục, không chép nội dung).
- Sửa/xoá/đổi chỗ kèm `version` của mục; lệch → 409. Mọi thao tác khoá dòng việc trước nên không trùng vị trí và không vượt trần.

## Trạng thái công việc (§7)
`todo → in_progress → awaiting_acceptance → done`; nhánh `blocked` (lý do bắt buộc), `returned` (từ nghiệm thu, lý do bắt buộc → về `in_progress`), `cancelled` (lý do), `reopened` (từ `done`, lý do → `in_progress`).
- W1. Vào `awaiting_acceptance` khi thiếu bằng chứng bắt buộc → 422 `EVIDENCE_REQUIRED` (AT09).
- W2. `done` chỉ qua quyết định nghiệm thu của `reviewer` ≠ `responsible` (việc `requires_acceptance=false` cấu hình "hoàn thành giản lược" — vẫn ghi lịch sử). Đổi người thực hiện khi đang chờ nghiệm thu → việc về `in_progress` để người mới gửi lại.
- W3. Mọi chuyển trạng thái, đổi hạn, đổi người chịu trách nhiệm, đổi phạm vi → `task_history` (trước/sau/lý do/người) + thông báo người bị ảnh hưởng (AT11): người thực hiện, người nghiệm thu, người phối hợp (cả cũ lẫn mới) và quản lý dự án; thông báo dẫn tới trang chi tiết của việc.
- W4. Cập nhật kèm `version` cũ → 409 `VERSION_CONFLICT` (không "bản cuối thắng" — §10).
- W5. `cancelled` không tính hoàn thành.
- W6. Dự án đã đóng không có việc mở và người của việc mở luôn là thành viên: áp cho cả đóng dự án, gỡ thành viên và mở lại việc.
- W7. Tạo dự án hoặc đổi quản lý dự án sang người có tài khoản còn mật khẩu tạm → 409 `PASSWORD_CHANGE_PENDING` (S-ID-18): người cấp mật khẩu còn biết nó. Sửa dự án mà giữ nguyên quản lý thì không xét.

## Tiến độ (§7, AT10)
- Ba con số tách: `planned_pct` (theo baseline + ngày), `reported_pct` (người thực hiện báo), `accepted_pct` (đã nghiệm thu).
- `accepted_pct(project) = Σ(weight_leaf × accepted_ratio_leaf) / Σ weight_leaf` trên **hạng mục lá** của baseline đã duyệt; `accepted_ratio_leaf` = tỷ lệ trọng số task `done` trong hạng mục lá (task trong lá chia đều nếu không có trọng số riêng). Cha không có trọng số riêng → không cộng trùng.
- Ví dụ chuẩn: lá trọng số 20/30/50, nghiệm thu 100%/50%/0% → **35%**.
- Chia một task thành nhiều task nhỏ trong cùng lá **không** đổi trọng số lá → không tự tăng tiến độ.
- Đổi trọng số/phạm vi cần baseline mới được duyệt; baseline cũ giữ nguyên. Không duyệt được bản cũ hơn bản đã duyệt, hoặc bản có hạng mục không còn là lá.
- Việc chỉ gắn vào hạng mục lá; hạng mục đang có việc chưa huỷ không nhận hạng mục con. Việc ngoài hạng mục của baseline không vào phần trăm nên số việc này hiện cạnh ba con số.

## Giờ dự án (F-009)
- `timesheet_entry(employee, task, business_date, minutes, note)`; duyệt bởi PM/trưởng nhóm. Đối chiếu với `present_minutes` cùng ngày: chênh lệch > ngưỡng⚙(60') cần lý do; **không ép** hai tổng bằng nhau (§6). Không cộng trùng thời gian giữa hai dự án: tổng giờ dự án một ngày > present → cảnh báo `PROJECT_GT_PRESENT`.
- Duyệt/từ chối giờ → người khai nhận một thông báo trong ứng dụng (cùng cơ chế với đơn từ, S-AT-36), dẫn tới `/app/gio-du-an` nơi hiện lý do.
- Dòng giờ mới khai → quản lý dự án (người quản lý và grant `project.manage`) nhận một thông báo. Baseline mới đề xuất → người có `project.approve_baseline` nhận một thông báo dẫn tới trang kế hoạch dự án; người đề xuất không nhận.
- Nhắc hạn: việc chưa xong có hạn hôm nay hoặc ngày mai → người chịu trách nhiệm được nhắc "sắp đến hạn"; quá hạn (trong 7 ngày) → "quá hạn". Mỗi hạn, mỗi trạng thái, mỗi người một lần; dời hạn hoặc giao người khác thì nhắc lại. Dự án tạm dừng/đã đóng không nhắc.

## Tệp & bình luận (F-010)
- `file_object` private (lưu qua adapter, khoá ngẫu nhiên, sha256, mime đã dò từ nội dung, kích thước ≤ giới hạn⚙ 20 MB); `document` + `document_version`.
- Tải về chỉ qua route có xác thực `/api/app/files/:id` → kiểm quyền đối tượng chứa tệp mỗi lần (thu hồi có hiệu lực ngay — §12); không phát URL công khai.
- `comment(object_type, object_id, author, body, created_at)`; quyền đọc = quyền đọc đối tượng. Đơn nghỉ, làm thêm, sửa công chỉ nhận bình luận, không nhận tệp (SPEC-attendance S-AT-67).
- Trang việc liệt kê tài liệu của việc, mỗi tài liệu có lịch sử phiên bản (số bản, tên tệp, dung lượng, người tải, giờ) và liên kết tải từng bản; bản cũ không bị ghi đè. Phiên bản mới gửi `document_id` tới `/api/app/files`.
- Việc đã hoàn tất/huỷ không nhận tệp hay phiên bản mới (409 `INVALID_STATE`): hồ sơ đã nghiệm thu không đổi sau lưng người nghiệm thu. Tài liệu đang là bằng chứng chỉ người thực hiện/phối hợp thêm phiên bản được (403 với người khác), cùng luật với thêm bằng chứng. Thay tệp bằng chứng khi việc đang chờ nghiệm thu làm tăng `version` của việc và ghi lịch sử: nghiệm thu theo `version` cũ → 409, người nghiệm thu phải xem lại.

## Dashboard ngoại lệ (F-012)
- Mỗi cảnh báo có `owner` và `next_action`: việc quá hạn, mốc nguy cơ trễ (planned > accepted + ngưỡng⚙ 10 điểm % và hạn ≤ 7 ngày), việc `blocked` > 3 ngày⚙, công cần xử lý (ngoại lệ chấm công trong phạm vi).
- Bảng mốc bàn giao luôn hiển thị riêng, không bị % tổng che.

## Tìm kiếm
- `/app/tim-kiem` (liên kết ở đầu mọi trang nội bộ) và `GET /api/app/search?q=`: tìm việc, dự án (tên, mã), tiêu đề tài liệu; 2 đến 100 ký tự, khớp một phần, `%` và `_` khớp theo nghĩa đen. Phân biệt dấu tiếng Việt.
- Quyền lọc trong truy vấn, cùng điều kiện với danh sách dự án; tối đa 20 mục mỗi loại, còn nữa thì nói rõ. Từ khoá không ghi vào log của ứng dụng lẫn của reverse proxy (bộ lọc `log_format` trong `ops/caddy/Caddyfile`, thử bằng `npm run -s staging:drill`); proxy khác thì phải tự che tham số `q`.

## Kịch bản
- S-WK-01 (AT09): task `evidence_required`, chuyển `awaiting_acceptance` không tệp → 422.
- S-WK-02 (AT09): reviewer trả lại kèm lý do → `returned` → `in_progress`, lịch sử có 2 dòng; mở lại `done` → lịch sử có lý do.
- S-WK-03 (AT10): ví dụ 20/30/50 → 35%; tách task 30% thành 3 task, 1 task done → tỷ lệ lá theo số task done/tổng trong lá, không vượt trọng số lá.
- S-WK-04 (AT11): phân công cho nhân viên có đơn nghỉ đã duyệt trùng `due_date` → cảnh báo `ASSIGNEE_ON_LEAVE` (không chặn).
- S-WK-05 (AT02): nhân viên ngoài dự án tải tệp của task → 403; thành viên được chia sẻ → 200.
- S-WK-06: hai người sửa cùng task với cùng `version` → người thứ hai 409.
- S-WK-50: quản lý mở kế hoạch tuần của nhóm: mốc và việc tồn của dự án, ca/nghỉ và việc trong tuần của từng người; ước lượng vượt ca → cảnh báo quá tải.
- S-WK-51: quản lý dự án không có `attendance.read` chỉ thấy ngày nghỉ, không thấy ca/giờ/loại nghỉ; người không quản lý gì → 404; công ty khác không thấy dòng nào.
- S-WK-52: nhân viên xem kế hoạch tuần của mình: việc thực hiện + phối hợp, việc tồn, ca, nghỉ; không thấy việc của người khác.
- S-WK-53: người thực hiện phản hồi quá tải kèm lý do → lịch sử, quản lý dự án được báo, `version` giữ nguyên; quản lý đổi hạn → phản hồi hết chờ xử lý.
- S-WK-54: phản hồi thiếu lý do 400; người trong dự án nhưng không làm việc đó 403; ngoài dự án 404; `version` cũ hoặc việc đã đóng 409.
- S-WK-55: đổi hạn/người trong kế hoạch tuần → lịch sử trước/sau, báo người cũ, người mới, người phối hợp.
- S-WK-56: bảng Kanban: đúng tập việc của danh sách, cột theo trạng thái, chỉ có thao tác hợp lệ; cột quá 30 việc báo bị cắt.
- S-WK-57: lịch tuần/tháng theo hạn, qua ranh giới tháng/năm; việc chưa có hạn được đếm riêng; vượt trần thì báo bị cắt.
- S-WK-58: checklist: thêm, tích, đổi chỗ, bỏ; không đổi `version`, tiến độ hay trạng thái của việc.
- S-WK-59: checklist: người trong dự án không làm việc đó 403; ngoài dự án 404; việc đóng 409; quá 50 mục 422.
- S-WK-60: hai người cùng sửa một mục checklist → người sau 409; hai người cùng thêm mục cuối còn trống → đúng một mục được thêm.
- S-WK-61: tải phiên bản mới của tài liệu → lịch sử có đủ các bản, tải được từng bản theo quyền; người ngoài 404.
- S-WK-62: việc đã nghiệm thu không nhận phiên bản mới (409); người không làm việc không thay được tệp bằng chứng (403).
- S-WK-63: tải việc: lọc theo dự án không làm mất cảnh báo; việc phối hợp không tính ở cả hai trang; giờ ca trừ nghỉ đã duyệt.
- S-WK-64: việc mở hạn trong tuần của người đã nghỉ việc hoặc ngoài phạm vi vẫn hiện ở khối riêng.
- S-WK-65: nhân viên chuyển phòng giữa tuần → mỗi trưởng phòng chỉ thấy ca, nghỉ của những ngày người đó ở phòng mình.
- S-WK-66: mở lại việc không làm phản hồi cũ chờ trở lại; rời dự án → kế hoạch của mình không còn việc đã xong của dự án đó.
- S-WK-67: thêm hoặc thay bằng chứng khi chờ nghiệm thu → nghiệm thu theo `version` cũ 409.
- S-WK-80: mỗi cảnh báo ở bảng điều hành là liên kết tới nơi xử lý (việc, kế hoạch dự án, công cần xác minh, lịch ca đúng tuần); lời khuyên cho việc quá hạn chỉ nêu thao tác có thật.
- S-WK-81: bảng điều hành có tiến độ kế hoạch, người làm báo, đã nghiệm thu của từng dự án đang chạy mà người xem đọc được, cùng số với trang dự án.
- S-WK-82: quản lý dự án gỡ việc đi trước khỏi một việc → lịch sử và audit có việc bị gỡ; gỡ phụ thuộc không có hoặc đã gỡ → 404.
- S-WK-83: trang dự án có tài liệu (nhiều phiên bản) và bình luận của dự án: thành viên và quản lý thêm được tài liệu, người chỉ có quyền đọc thì bình luận được nhưng không thêm tài liệu, người ngoài 404.
- S-WK-84: tìm kiếm chỉ trả việc, dự án, tài liệu của dự án người gọi đọc được; người ngoài dự án, công ty khác không thấy gì; rời dự án thì hết thấy.
- S-WK-85: `%`, `_`, `\` trong từ khoá khớp theo nghĩa đen; từ khoá ngắn hơn 2 hoặc dài hơn 100 ký tự → 400; quá 20 mục thì cắt và báo còn nữa.
- S-WK-86: quản lý dự án đã nghỉ việc → người có `project.create` đọc được dự án đổi được quản lý ở trang dự án (chỉ đổi người, có lý do và audit), người mới quản lý được ngay; quản lý còn làm việc → 403; thành viên 403; người ngoài 404.
- Ca biên: dự án không có lá trọng số → `accepted_pct = null` (không phải 0); tổng trọng số 0 → null; reviewer = responsible → 409 `SELF_APPROVAL`.

## Tiêu chí chấp nhận

Mỗi tiêu chí `AC-<MIỀN>-NN` ánh xạ 1-1 tới một kịch bản `S-*` ở mục Kịch bản; test mang mã `S-*` trong `tests/` hoặc `e2e/` (script `npm run -s check:docs` đối chiếu AC → S-ID → test, WF-SDD-003). Loại: chuẩn · lỗi (ca lỗi) · biên.

| ID | Loại | Tiêu chí (Given/When/Then) | Kịch bản (S-ID) |
|---|---|---|---|
| AC-WK-01 | lỗi | Given task `evidence_required`, When chuyển `awaiting_acceptance` không tệp, Then 422 `EVIDENCE_REQUIRED` | S-WK-01 |
| AC-WK-02 | lỗi | Given reviewer trả lại kèm lý do, Then `returned` → `in_progress`, lịch sử 2 dòng; mở lại `done` có lý do | S-WK-02 |
| AC-WK-03 | chuẩn | Given lá trọng số 20/30/50 nghiệm thu 100%/50%/0%, Then `accepted_pct` = 35%; tách task trong lá không vượt trọng số lá | S-WK-03 |
| AC-WK-04 | biên | Given phân công cho nhân viên có đơn nghỉ đã duyệt trùng `due_date`, Then cảnh báo `ASSIGNEE_ON_LEAVE` (không chặn) | S-WK-04 |
| AC-WK-05 | lỗi | Given nhân viên ngoài dự án, When tải tệp của task, Then bị từ chối (hiện thực trả 404 theo API-CONTRACT; spec gốc ghi 403); thành viên được chia sẻ Then 200 | S-WK-05 |
| AC-WK-06 | lỗi | Given hai người sửa cùng task với cùng `version`, Then người thứ hai 409 `VERSION_CONFLICT` | S-WK-06 |
| AC-WK-50 | chuẩn | Given quản lý có dự án và phạm vi `attendance.read`, When mở kế hoạch tuần của nhóm, Then thấy mốc, việc tồn, ca, nghỉ đã duyệt, việc trong tuần từng người; ước lượng > ca → cảnh báo quá tải | S-WK-50 |
| AC-WK-51 | lỗi | Given chỉ quản lý dự án, Then thấy ngày nghỉ nhưng không thấy ca, giờ hay loại nghỉ; người không quản lý gì Then 404 | S-WK-51 |
| AC-WK-52 | chuẩn | Given nhân viên, When mở kế hoạch tuần của mình, Then chỉ thấy việc mình thực hiện/phối hợp, việc tồn, ca và nghỉ của mình | S-WK-52 |
| AC-WK-53 | chuẩn | Given người làm phản hồi kèm lý do, Then có lịch sử, quản lý dự án được báo, `version` không đổi; quản lý sửa việc Then phản hồi hết chờ xử lý | S-WK-53 |
| AC-WK-54 | lỗi | Given phản hồi thiếu lý do / không làm việc đó / ngoài dự án / `version` cũ hoặc việc đóng, Then 400 / 403 / 404 / 409 | S-WK-54 |
| AC-WK-55 | chuẩn | Given đổi hạn và người thực hiện, Then lịch sử có trước/sau; người cũ, người mới, người phối hợp được báo | S-WK-55 |
| AC-WK-56 | chuẩn | Given kiểu xem bảng, Then cùng tập việc với danh sách, chỉ hiện thao tác hợp lệ; cột quá trần Then báo bị cắt | S-WK-56 |
| AC-WK-57 | biên | Given kiểu xem lịch tháng qua năm, Then việc nằm đúng ngày hạn, việc không hạn đếm riêng, vượt trần thì báo | S-WK-57 |
| AC-WK-58 | chuẩn | Given thao tác checklist, Then thứ tự và dấu tích đúng; `version`, tiến độ, trạng thái của việc không đổi | S-WK-58 |
| AC-WK-59 | lỗi | Given người không làm việc / ngoài dự án / việc đóng / quá 50 mục, Then 403 / 404 / 409 / 422 | S-WK-59 |
| AC-WK-60 | lỗi | Given hai người cùng sửa một mục, Then người sau 409; cùng thêm vào chỗ cuối cùng Then chỉ một mục được thêm | S-WK-60 |
| AC-WK-61 | chuẩn | Given tài liệu có hai phiên bản, Then lịch sử hiện đủ và tải được từng bản; người ngoài Then 404 | S-WK-61 |
| AC-WK-62 | lỗi | Given việc đã nghiệm thu, When gửi phiên bản mới, Then 409; người không làm việc thay tệp bằng chứng Then 403 | S-WK-62 |
| AC-WK-63 | biên | Given người có việc ở hai dự án, When lọc theo một dự án, Then ước lượng và cảnh báo quá tải không đổi; giờ ca đã trừ nghỉ đã duyệt | S-WK-63 |
| AC-WK-64 | biên | Given việc mở hạn trong tuần của người đã nghỉ việc, Then việc hiện ở khối riêng và quản lý giao lại được | S-WK-64 |
| AC-WK-65 | lỗi | Given nhân viên chuyển phòng giữa tuần, Then trưởng phòng cũ không thấy ca, nghỉ từ ngày chuyển; trưởng phòng mới không thấy những ngày trước | S-WK-65 |
| AC-WK-66 | biên | Given phản hồi rồi việc đóng, When mở lại, Then phản hồi không chờ trở lại; Given đã rời dự án, Then không thấy việc của dự án đó | S-WK-66 |
| AC-WK-67 | lỗi | Given việc chờ nghiệm thu, When thêm bằng chứng hoặc tệp bằng chứng có bản mới, Then nghiệm thu theo `version` cũ → 409 | S-WK-67 |
| AC-WK-80 | chuẩn | Given có cảnh báo trong phạm vi người xem, Then mỗi cảnh báo có liên kết tới đúng đối tượng mà người xem mở được | S-WK-80 |
| AC-WK-81 | chuẩn | Given dự án có baseline đã duyệt, When mở bảng điều hành Then ba con số bằng trang dự án; người ngoài dự án Then không thấy dòng nào | S-WK-81 |
| AC-WK-82 | chuẩn | Given hai việc có phụ thuộc, When quản lý dự án gỡ Then phụ thuộc mất, có lịch sử và audit; thành viên thường Then 403, ngoài dự án hoặc gỡ lần hai Then 404 | S-WK-82 |
| AC-WK-83 | chuẩn | Given thành viên dự án, When thêm tài liệu và bình luận ở trang dự án Then hiện ở trang; người chỉ đọc tải tài liệu lên Then 403; người ngoài Then 404 | S-WK-83 |
| AC-WK-84 | lỗi | Given từ khoá khớp việc, dự án, tài liệu của một dự án, When người ngoài dự án tìm Then không có kết quả nào; thành viên Then thấy đủ | S-WK-84 |
| AC-WK-85 | biên | Given từ khoá có ký tự đại diện Then chỉ khớp đúng chữ đó; quá ngắn hoặc quá dài Then 400; quá 20 mục Then cắt và báo còn nữa | S-WK-85 |
| AC-WK-86 | chuẩn | Given quản lý dự án đã nghỉ, When lãnh đạo chọn quản lý mới Then người đó quản lý được dự án; quản lý chưa nghỉ Then 403; hai người đổi cùng lúc Then một lần thắng | S-WK-86 |

## Ca biên

Nhóm theo PM-SPEC-003 (8 nhóm). "Phủ bởi" nêu test đã có; "chưa có test" là nợ ghi rõ, không phải đã phủ.

| Nhóm | Ca biên | Hành vi mong đợi | Phủ bởi |
|---|---|---|---|
| Rỗng/null | dự án không có lá trọng số; tổng trọng số 0 | `accepted_pct` = null (không phải 0) | `tests/unit/progress.test.ts` |
| Cực đại | ngày dự án, mốc, việc, giờ dự án ngoài năm 1900–2100 (kể cả năm 0000) | 400 lỗi nhập, không 500 | `tests/http/date-range.test.ts` |
| Cực đại | tệp vượt 20 MB; tổng giờ dự án một ngày vượt 24 giờ | 413; bị từ chối | `tests/http/files.test.ts`, `tests/db/timesheet.test.ts` |
| Trùng lặp/idempotency | tách một task thành nhiều task nhỏ trong cùng lá | trọng số lá không đổi, tiến độ không tự tăng | `tests/unit/progress.test.ts` |
| Song song | hai người sửa cùng `version` | người thứ hai 409 (không "bản cuối thắng") | S-WK-06 |
| Song song | hai người sửa checklist, tải phiên bản, phản hồi trên cùng việc | nối tiếp theo khoá dòng việc; không 500, không trùng vị trí | S-WK-60, `tests/http/lock-order.test.ts` |
| Mất mạng giữa chừng | không áp dụng: ngoại tuyến và gửi lại thuộc SPEC-pwa (hàng chờ + `version` kiểm khi nhận muộn) | — | — |
| Thời gian/múi giờ | `due_date` theo giờ VN trùng đơn nghỉ | cảnh báo `ASSIGNEE_ON_LEAVE` | `tests/db/assign-warning.test.ts` |
| Quyền | reviewer = responsible; người ngoài dự án tải tệp; PM xem đối chiếu giờ (R4) | 409 `SELF_APPROVAL`; 404; 403 | `tests/db/tasks.test.ts`, `tests/http/files.test.ts`, `tests/db/timesheet.test.ts` |
| Tiền/đơn vị | thời lượng là phút số nguyên (`estimate_minutes`, giờ dự án); chi phí/tiền thuộc P1 | không float; tách có mặt / OT duyệt / giờ dự án | `tests/db/timesheet.test.ts` |

## Câu hỏi mở

- Spec chưa có câu hỏi mở nào còn treo — các giá trị ⚙ (ngưỡng 60', 10 điểm %, 3 ngày, 20 MB) là cấu hình, HR/chủ sản phẩm chốt ở F02 (xem D-007).
