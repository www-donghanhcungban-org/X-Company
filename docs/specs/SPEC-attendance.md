---
title: SPEC-attendance
features: [F-004, F-005, F-006]
status: approved
approved_by: "autopilot D-006"
approved_at: 2026-10-18
updated: 2026-12-24
---

# SPEC — Chấm công, nghỉ phép, OT, sửa công, kỳ công (F-004, F-005, F-006)

Trạng thái: Approved for implementation (D-006)

> Nguồn: kế hoạch §6, §10. Nghiệm thu: AT03, AT04, AT05, AT06, AT07, AT08. Cập nhật 2026-12-24.
> Quyết định làm rõ (tự duyệt, ghi ở đây và `docs/autopilot/DECISIONS.md`): các giá trị mặc định đánh dấu ⚙ là **cấu
> hình có ngày hiệu lực** — HR chốt ở F02 trước pilot; mã không hard-code chúng.
> **Đồng ý `geo_attendance`:** nhân viên tự cấp và rút ở trang Cá nhân (S-AT-82..84); thu toạ độ vẫn tắt chờ DPIA và pháp chế, và giao diện chấm công chưa gọi định vị.

## Ba lớp dữ liệu (§6)
1. **Sự kiện gốc** `attendance_event` (chỉ thêm): `id`, `idempotency_key` (duy nhất theo `employee_id`), `employee_id`, `company_id`, `kind` (`in|out|break_start|break_end`), `device_time`, `server_received_at`, `source` (`qr|gps|kiosk|manual_request`), `queued` (gửi từ hàng chờ ngoại tuyến), `worksite_id`, `shift_assignment_id` (null = chưa gán), `policy_id`, `geo_enc` (bản mã của lat, lng, accuracy_m, captured_at — chỉ lưu khi cờ GPS bật + có đồng ý riêng, xem S-AT-14..17; cột `geo_*` bản rõ chỉ còn dữ liệu cũ), `qr_nonce`, `status` (`accepted|needs_review|rejected`), `review_reason`.
2. **Tổng hợp** theo (nhân viên, ca nghiệp vụ): tính lúc đọc từ sự kiện, không lưu bảng riêng; số chốt của kỳ lưu ở `period_line`.
3. **Bảng công kỳ** `attendance_period` + `period_export` (khoá, có phiên bản).

## Ca
- `shift_template`: giờ bắt đầu/kết thúc theo giờ địa phương, `break_minutes`, `tz` (mặc định `Asia/Ho_Chi_Minh`). End ≤ start = **ca qua ngày** (§6, Frappe HR).
- `shift_assignment(employee, business_date, template, worksite)` — `business_date` là ngày bắt đầu ca. Ca 22:00–06:00 ngày 2026-10-18 là một ca nghiệp vụ `business_date=2026-10-18`.
- Lưu instant UTC (`timestamptz`); hiển thị/ngày nghiệp vụ theo `tz` của mẫu ca.
- Mẫu ca là danh mục của công ty (`shift.manage` cấp công ty), không xoá, chỉ ngừng dùng. Mẫu đã giao thì chỉ đổi tên và trạng thái: giờ ca tham gia tính công của ngày đã qua nên cần giờ khác phải tạo mẫu mới.
- Giao/bỏ ca (`shift.manage`: HR, trưởng nhóm) xét phạm vi theo phòng ban của nhân viên **ở từng ngày** của ca. Một lần giao tối đa 200 nhân viên × 62 ngày, tất cả hoặc không gì: ca y hệt đã có thì bỏ qua; chồng giờ với ca khác → 409 `SHIFT_OVERLAP`; ngày thuộc kỳ đã khoá → 409 `PERIOD_LOCKED`; ngày ngoài thời gian làm việc của nhân viên → 422.
- Bỏ ca bị chặn (409 `SHIFT_HAS_EVENTS`) khi có sự kiện công gắn với ca, sự kiện chưa gắn ca nào nằm trong cửa sổ của ca, hoặc bảng công tính ca đó khác vắng (cặp vào–ra vắt qua nhiều ca liền kề, C3c). Sự kiện cần xác minh, đơn thêm và đơn huỷ lần chấm đang chờ cũng được xét ở cả hai kết quả duyệt: duyệt chúng sau khi bỏ ca giữa thì công của ca đó mất.
- Không ai tự giao hoặc bỏ ca **của chính mình** từ hôm nay (giờ VN) trở về trước → 409 `SELF_APPROVAL`: ca đã qua quyết định dòng vắng và giờ công. Ca từ ngày mai thì được.

## Quy tắc tính (hàm thuần `computeShift`)
- C1. Ghép cặp vào/ra theo thứ tự `device_time` sau khi sắp xếp (sự kiện đến sai thứ tự vẫn đúng). Nhiều cặp vào/ra trong một ca → cộng các khoảng **không chồng lấn**; khoảng chồng giữa hai thiết bị chỉ tính một lần.
- C2. `present_minutes` = tổng khoảng có mặt (hợp các khoảng vào→ra) cắt vào cửa sổ `[start − early_grace⚙(60'), end + late_grace⚙(240')]`, trừ nghỉ: có sự kiện nghỉ (`break_start→break_end`) thì trừ đúng các khoảng nghỉ đã ghi (phần nằm trong khoảng có mặt); không có thì trừ `break_minutes` của mẫu ca khi có mặt > `break_minutes`. Thời điểm sự kiện cắt về phút nguyên (bỏ giây) trước khi tính, nên tổng và các đoạn theo ngày luôn khớp; không làm tròn khác ⚙. Nghỉ cố định tính vào ngày lịch chứa điểm giữa ca (ngày đó không đủ phút → ngày có nhiều phút nhất). Ghép cặp vào/ra theo từng thiết bị rồi hợp khoảng.
- C3. Thiếu `out` cuối → ngoại lệ `MISSING_CHECKOUT`; **không tự điền giờ ra**. Chưa có ước tính giờ ra.
- C3b. Ca chỉ có `out`, không có khoảng có mặt hợp lệ nào → `incomplete` với ngoại lệ `MISSING_CHECKIN` (không phải "đủ 0 phút"). `out` lạc bên cạnh một cặp hợp lệ thì ca vẫn `ok`.
- C3c. Ca liền kề của cùng nhân viên (cửa sổ C2 chạm/chồng nhau, cách nhau < 12 giờ): ghép cặp vào/ra trên sự kiện của **cả nhóm ca** trước, rồi mới chia khoảng có mặt. Lần vào thuộc ca có giờ bắt đầu gần nhất. Lần ra thuộc ca của lần vào còn mở mà nó khép (cùng thiết bị; không có → ca đầu có cửa sổ chứa nó), và chỉ sang ca kế khi muộn hơn giờ bắt đầu ca kế quá 30 phút (hoặc nửa ca kế nếu ca ngắn hơn 60 phút) — trong khoảng đó là ra muộn của ca trước; hai ca chồng giờ nhau thì theo giờ kết thúc gần nhất. Khoảng vắt nhiều ca cắt tại điểm giữa [giờ hết ca trước, giờ bắt đầu ca sau]. Một phút không bao giờ tính cho hai ca. Vào ca sau khi ca trước chưa ra → ca trước `MISSING_CHECKOUT`. Gán ca lúc ghi sự kiện dùng cùng luật.
- C4. Phân đoạn theo ngày lịch (cho báo cáo) giữ liên kết với cùng ca: trả `segments[{calendar_date, minutes}]`.
- C5. Đi sớm/về muộn **không tạo OT**; OT chỉ từ đơn OT được duyệt (§6). Đối chiếu ngày (F-009) tách `presentMinutes`, `otApprovedMinutes`, `projectApprovedMinutes`, `projectPendingMinutes`.
- C6. Lệch giờ thiết bị: `|device_time − server_received_at| > clock_skew_max⚙(5')` với nguồn trực tuyến → `needs_review` (`CLOCK_SKEW`). Sự kiện từ hàng chờ (`queued`) cho phép lệch tới thời điểm tạo trong hàng chờ nhưng không quá `offline_max_age⚙(72h)`.

## QR động (§6)
- Máy chủ phát token `qr = base64url(payload).sig`, payload `{worksite_id, issued_at, ttl⚙=60s, nonce}`, chữ ký HMAC-SHA256 khoá riêng QR (xoay vòng có `kid`).
- Quét: kiểm chữ ký, hạn (cho phép lệch 10 s), worksite có trong ca được giao. QR dùng chung: **không** vô hiệu sau lần quét đầu; chống lặp gắn (nhân viên, hành động, idempotency_key).
- Màn hình QR ở địa điểm (`/app/quan-ly/diem-qr/:worksiteId`, quyền `attendance.qr_display` phạm vi công ty/chi nhánh): hình SVG dựng ở server, tự đổi mã ở nửa thời hạn. Mất mạng/máy chủ lỗi: trang giữ nguyên, ẩn mã đã hết hạn, báo lỗi và thử lại 5 giây một lần tới khi có mã mới. Nội dung mã là URL mở thẳng ứng dụng, token ở **fragment** (`/app/cham-qr#qr=…`) nên không vào log máy chủ/proxy. Nhân viên quét bằng camera điện thoại → trang xác nhận Vào ca/Ra ca gửi `source=qr`, giờ chấm là giờ máy chủ; gửi thẳng, không qua hàng chờ (mã hết hạn → báo quét lại). Chưa đăng nhập thì đăng nhập xong quay lại trang xác nhận với cùng mã.
- Cờ chính sách `require_location_proof` (có ngày hiệu lực, **mặc định tắt**): khi bật, sự kiện không có mã QR hợp lệ và không có toạ độ được lưu → `needs_review` (`NO_LOCATION_PROOF`). `source` do client tự khai không phải bằng chứng; toạ độ bị cổng GPS bỏ (D-032) cũng không. Xét theo chính sách lúc máy chủ nhận.
- Không khẳng định chống chấm hộ tuyệt đối (W3C Geolocation không bảo đảm vị trí thật) — tín hiệu QR/vị trí/ca chỉ hỗ trợ đối soát.

## Chống trùng (AT04)
- I1. Cùng `(employee_id, idempotency_key)` + cùng nội dung → trả **cùng kết quả** (200, cùng `event_id`), không tạo bản ghi mới.
- I2. Cùng khoá, khác nội dung → 409 `IDEMPOTENCY_CONFLICT`, ghi audit.
- I3. Lần `in` từ **thiết bị khác** trong cửa sổ trùng ⚙(2 phút) sau một `in` đã nhận còn mở → `needs_review` (`DUPLICATE_OPEN`), vẫn lưu để điều tra. Ngoài cửa sổ (đổi địa điểm, kiosk) → `accepted`; hợp khoảng (C1) bảo đảm không cộng trùng thời gian (D-011).
- I4. Ràng buộc DB: `UNIQUE(employee_id, idempotency_key)`.

## Chính sách có ngày hiệu lực
- Ngưỡng chấm công (`attendance_policy`) và hạn mức làm thêm (`ot_policy`) đặt bằng `period.manage` cấp công ty, ở `/app/quan-ly/chinh-sach-cong` và `/app/quan-ly/han-muc-lam-them`. Chỉ thêm phiên bản: bản đã có hiệu lực không sửa, không xoá được (trigger ở cơ sở dữ liệu); bản hẹn cho tương lai được thay bằng cách đặt lại đúng ngày đó.
- Ngưỡng chấm công có hiệu lực sớm nhất từ lúc lưu; hạn mức làm thêm xét theo ngày nghiệp vụ nên sớm nhất từ ngày mai. Ngày hiệu lực chạm kỳ đã khoá → 409 `PERIOD_LOCKED`. Biểu mẫu gửi lại dấu (`tag`) của lịch đã thấy; lịch đã đổi → 409 `VERSION_CONFLICT`.
- Mỗi phiên bản chính sách chấm công mang đủ bộ: các ngưỡng và cờ bằng chứng vị trí. Đổi một mức từ ngày D thì các bản hẹn sau D cũng nhận mức mới, dừng ở bản đầu tiên đã tự đổi mức đó; nếu không, bản hẹn sẽ âm thầm trả mức về như cũ. Áp dụng cho cả ngưỡng lẫn cờ, cả bật và tắt. Lưu xong màn hình nêu các ngày bị đổi theo, audit ghi `carriedTo`. Hạn mức làm thêm không lan: mỗi bản hẹn là một bộ do HR nhập kèm nguồn.
- Lần chấm xét theo chính sách lúc **máy chủ nhận**, không theo giờ thiết bị: lần chấm ngoại tuyến từ trước ngày hiệu lực mà gửi sau đó thì xét theo mức mới. Màn hình đặt ngưỡng nói rõ điều này.
- Hạn mức làm thêm không được cao hơn trần luật ở ngày hiệu lực (`rulesAt`; năm 300 giờ chỉ khi cờ ngành bật), tổng ngày không dưới một ngày làm bình thường, nguồn căn cứ bắt buộc.

## Nghỉ phép (F-005)
- `leave_ledger` sổ biến động: `+accrual`, `−taken`, `±adjustment` (lý do bắt buộc); số dư = tổng; **không có cột số dư sửa tay**.
- Đơn nghỉ trùng ca đã có đơn nghỉ được duyệt → 409 `LEAVE_OVERLAP` trước khi duyệt. Duyệt → ghi `−taken` trong cùng giao dịch.
- Loại nghỉ (`leave.type_manage`): không xoá, chỉ ngừng dùng; loại ngừng dùng không xin mới được, đơn đang chờ và sổ cũ giữ nguyên.
- Ghi sổ (`leave.adjust`): lý do bắt buộc, một lần tối đa 200 nhân viên, không tự ghi cho mình (409 `SELF_APPROVAL`), điều chỉnh không được làm số dư âm (422 `INSUFFICIENT_BALANCE`).
- Đơn của tôi: nhân viên xem số dư, trạng thái và ghi chú duyệt, huỷ đơn nghỉ/OT/sửa công **còn chờ**; đơn nghỉ đã duyệt do người duyệt trong phạm vi huỷ ở `/app/quan-ly/don-nghi`: lý do bắt buộc, hoàn phép bằng bút toán `reversal`, không huỷ đơn của mình hoặc do mình tạo, kỳ đã khoá thì chỉ `period.manage` và phát hành lại bảng công. Đơn nghỉ nhiều ngày là một đơn có ngày đầu và ngày cuối; số phút tính theo D-012.
- Duyệt/từ chối đơn nghỉ, OT, sửa công, công tác, giờ dự án → sự kiện outbox `request.approved|request.rejected` (huỷ đơn nghỉ đã duyệt: `request.cancelled`) cùng giao dịch → thông báo trong ứng dụng cho người lao động (chỉ id; lý do xem ở Đơn của tôi, giờ dự án xem ở trang Giờ dự án).
- Đơn mới (nghỉ, OT, sửa công, công tác) → trong khoảng một phút, mọi người **đang** duyệt được đơn đó nhận một thông báo dẫn tới hộp duyệt, trừ người tạo và chủ đơn; đơn đã xử lý xong trước đó thì không báo. OT tạo hộ còn thiếu đồng ý → báo người lao động trước, có đồng ý mới báo người duyệt.

## Tạo hộ
- Người có `attendance.approve` trên nhân viên gửi được đơn nghỉ, làm thêm, sửa công đứng tên nhân viên (`employee_id`), ở mục Tạo hộ nhân viên của `/app/approvals`. Người tạo không duyệt được (R5). Làm thêm tạo hộ chưa có đồng ý: chính nhân viên đồng ý ở Đơn của tôi.

## OT
- Đơn OT: `minutes`, `reason`, `employee_consent_at` (đồng ý của người lao động — ghi riêng, BLLĐ Điều 107), người duyệt.
- Đơn đã tạo mà chưa có đồng ý thì không duyệt được. Biểu mẫu web bắt buộc tích đồng ý khi gửi; đơn gửi qua API chưa có đồng ý thì chính chủ đồng ý sau ở Đơn của tôi, người khác không đồng ý thay được.
- Kiểm hạn mức **đồng thời** ngày/tháng/năm từ `ot_policy` có ngày hiệu lực và nguồn: mặc định⚙ ngày ≤ 4 giờ OT và tổng ngày ≤ 12 giờ, tháng ≤ 40 giờ, năm ≤ 200 giờ (HR/pháp chế xác nhận F02). Vượt → 422 `OT_LIMIT_<DAY|MONTH|YEAR>`; ngoại lệ cần cờ `exception_basis` ghi căn cứ và quyền `ot_exception` lúc duyệt. Nhân viên nêu căn cứ ở `/app/don-cua-toi/vuot-han-muc`; người duyệt thấy căn cứ ở hộp Phê duyệt; audit chỉ ghi có căn cứ hay không.

## Sửa công (AT06)
- `attendance_adjustment`: đề xuất thêm/huỷ hiệu lực sự kiện, `before`/`after`, `reason` bắt buộc, người đề nghị ≠ người duyệt (R5). Sự kiện gốc **không bị sửa/xoá**; adjustment tạo sự kiện mới `source=manual_request` hoặc đánh dấu `voided_by_adjustment_id`. Sự kiện thêm tay mang mã thiết bị của lần vào/ra còn hở mà nó khép lại (để ghép cặp theo C1). Mỗi sự kiện chỉ có một đề nghị huỷ đang chờ. Hộp Phê duyệt và Đơn của tôi nói rõ đề nghị là thêm hay huỷ, loại và giờ của lần chấm.

## Công tác và làm từ xa
- `attendance_trip`: hình thức (`business_trip` | `remote`), ngày đầu và ngày cuối (tối đa 31 ngày), lý do, người phụ trách bắt buộc và khác nhân viên. Gửi ở `/app/attendance`, hoặc tạo hộ ở `/app/approvals`; duyệt bằng `attendance.approve`. Hai đơn chờ hoặc đã duyệt của một người không chồng ngày (ràng buộc ở cơ sở dữ liệu).
- Đơn không đổi số công, không thay cho chấm vào, ra. Tác dụng duy nhất: lần chấm máy chủ nhận SAU khi duyệt và có ngày nghiệp vụ trong khoảng ngày thì không bị gắn `WORKSITE_MISMATCH`, `NO_LOCATION_PROOF`. Lần chấm đã nhận trước đó giữ nguyên trạng thái.
- Chưa có: huỷ đơn đã duyệt, thông báo trong ứng dụng khi đơn được duyệt hay từ chối (xem ở Đơn của tôi).

## Bình luận trên đơn
- **Ngày xét phạm vi**: dữ liệu của một ngày công thuộc người quản lý phòng ban của nhân viên ở **ngày đó**: làm thêm, sửa công (`scope_date`, xác định một lần lúc gửi), lần chấm cần xác minh, đối chiếu và giải trình giờ, cảnh báo ở Tổng quan. Đơn nghỉ, công tác và xác nhận bảng công của kỳ theo phòng ban **hôm nay**: đơn trải nhiều ngày và việc xác nhận cả kỳ cần đúng một người chịu trách nhiệm.
- **Hạn xử lý đơn** ⚙ (giờ đồng hồ, tính từ lúc gửi; làm thêm từ lúc người lao động đồng ý): nghỉ 48, làm thêm 24, sửa công 72, giờ dự án 168, công tác 48. Nghỉ hoặc công tác bắt đầu sớm hơn thì hạn là lúc bắt đầu. Hộp Phê duyệt xếp hạn gần nhất trước và gắn nhãn; Tổng quan có một cảnh báo gộp; người duyệt được nhắc khi quá hạn rồi mỗi 3 ngày, tối đa 4 lần. Hệ thống **không** tự duyệt hay tự từ chối.
- Mỗi nhân viên có tối đa 50 đơn chờ (nghỉ, làm thêm, sửa công, công tác, tính cả đơn tạo hộ) → quá thì 409 `TOO_MANY_PENDING`.
- `/app/approvals/da-xu-ly`: lịch sử quyết định trong phạm vi người duyệt, gồm người quyết, lúc quyết, ghi chú; không gồm đơn của chính người xem.
- Đơn nghỉ, làm thêm, sửa công nhận bình luận ở `/app/don-cua-toi` và `/app/approvals`, ở mọi trạng thái của đơn; không nhận tệp. Quyền xét lại mỗi lần đọc, viết. Ngày xét phạm vi người duyệt giống hộp Phê duyệt (làm thêm và sửa công theo ngày công, đơn khác theo hôm nay).
- Chưa có: bình luận trên đơn công tác và giờ dự án, thông báo khi có bình luận mới.

## Xác minh lần chấm
- Lần chấm `needs_review` do người có `attendance.approve` trên nhân viên xử lý ở `/app/approvals#can-xac-minh`, kèm căn cứ: chấp nhận thì tính vào công và xoá `review_reason` (lý do cũ ghi ở audit); bác thì `rejected`, giữ lý do, không tính. Mỗi lần chấm xử lý một lần; muốn bỏ lần đã chấp nhận thì đi đường sửa công.
- Ngày nghiệp vụ thuộc kỳ đã khoá → cả hai việc cần `period.manage`; chấp nhận phát hành phiên bản mới, bác thì không (số không đổi). Chỉ ca liền kề thuộc kỳ đã khoá bị đổi số → chỉ việc chấp nhận cần `period.manage`; trang ẩn đúng nút không dùng được.
- Gửi lặp lần chấm đã bị bác → trả `rejected` kèm câu báo không được tính; hàng chờ trên thiết bị giữ nó ở trạng thái Bị từ chối tới khi người dùng bấm Đã hiểu.

## Kỳ công (F-006)
- Trạng thái: `open → employee_review → manager_confirmed → hr_closed → locked`. Chỉ đi tới; mở lại kỳ khoá không có — thay đổi sau khoá đi qua adjustment `post_lock=true` cần HR duyệt và tạo **phiên bản xuất mới** (`reason` chỉ ghi mã đề nghị, không chép lý do của nhân viên).
- Khoá chỉ khi không còn ngoại lệ trọng yếu (`MISSING_CHECKOUT`, `MISSING_CHECKIN`, `needs_review`, đơn chờ) hoặc từng ngoại lệ có giải trình. Sự kiện cần xác minh và đơn sửa công chờ thuộc kỳ theo **ngày nghiệp vụ**, tính lúc kiểm (không theo kỳ lưu lúc gửi).
- Mở bước nhân viên rà soát phải kèm **hạn đối chiếu** (`review_deadline`, từ hôm nay). Hạn chỉ để thông báo và đánh dấu quá hạn, không chặn ai và không tự chuyển bước. Kỳ đã mở đối chiếu trước khi có hạn thì lấy ngày chuyển sang bước quản lý làm hạn.
- **Nhân viên đối chiếu** ở `/app/bang-cong` (từ trang Cá nhân): thấy dòng công và ngoại lệ của chính mình, xác nhận đúng hoặc báo sai (ghi chú bắt buộc), chỉ khi kỳ ở bước rà soát; kỳ sau đó chỉ đọc, kỳ khoá hiện số đã chốt. Mỗi lần xác nhận là một dòng mới (chỉ thêm), dòng mới nhất thắng, kèm dấu SHA-256 của các dòng công (ngày, ca, có mặt, nghỉ, muộn, sớm, làm thêm, phép, trạng thái); số liệu đổi thì xác nhận cũ thành **cần xác nhận lại**. Ghi chú không chép vào nhật ký kiểm toán.
- **Quản lý xác nhận** ở chi tiết kỳ công, từ lúc mở đối chiếu tới trước khi khoá: người có `attendance.approve` trên nhân viên đó (nơi làm việc hôm nay), không tự xác nhận cho mình. Sang bước quản lý đã xác nhận, và khoá kỳ, chỉ được khi mọi người **có ngoại lệ (kể cả đã giải trình) hoặc đang báo sai** đã có xác nhận quản lý đúng số liệu hiện hành và gồm mọi ngoại lệ hiện có (lần chấm cần xác minh, đơn chờ phát sinh sau thì phải xác nhận lại; bớt ngoại lệ thì không); báo sai thì xác nhận phải đến sau và có ghi chú trả lời; quản lý báo còn sai cũng chặn. Thiếu → 409 `PERIOD_NOT_CONFIRMED` nêu mã nhân viên. Nhân viên không phản hồi không chặn, màn hình hiện số lượng. Kỳ đã qua bước đối chiếu trước khi có quy tắc này (không có hạn đối chiếu) thì khoá chỉ xét báo sai.
- **Lịch nghỉ lễ** do HR nhập (`/app/quan-ly/ngay-le`), mặc định rỗng, ứng dụng không cài sẵn ngày nào. Ca trùng ngày lễ mà không chấm công vẫn có trạng thái `absent` và thêm loại ngày `holiday`: giao diện ghi Nghỉ lễ, không phải ngoại lệ, ca vẫn bỏ được. Có chấm công thì tính như ngày thường. Loại ngày chốt vào `period_line` lúc khoá; ngày thuộc kỳ đã khoá thì không thêm, không bỏ được. Lịch này không đổi hệ số trả lương.
- Giải trình chỉ ghi được cho ngoại lệ đang có của kỳ chưa khoá, kèm nội dung đang thấy để không ghi đè bản của người khác (409 `VERSION_CONFLICT`). Kỳ dài tối đa 62 ngày.
- Sự kiện đến muộn thuộc kỳ đã khoá → lưu `needs_review` (`LATE_FOR_LOCKED_PERIOD`), **không** đổi tổng chính thức (AT06). Sự kiện của kỳ đang mở mà làm đổi số của ca liền kề thuộc kỳ đã khoá (cặp vào–ra vắt qua ranh kỳ) cũng vậy; không đổi số thì nhận bình thường.
- Dòng bảng công: mỗi ca được giao một dòng; ngày có phép mà không ca → `leave_only`; ngày có OT đã duyệt mà không ca, không phép → `ot_only` (không mất OT ngày nghỉ). OT và phép đã duyệt từ ngày nghỉ việc trở đi không tính (SPEC-identity-org, Nghỉ việc). Phút phép của một đơn tính vào ngày (giờ VN) bắt đầu đơn và kỳ chứa ngày đó (D-012).
- Mọi thao tác duyệt làm đổi số liệu (điều chỉnh, OT, nghỉ, huỷ nghỉ) xác định kỳ **lúc duyệt** theo ngày nghiệp vụ của ca (ca qua đêm thuộc ngày bắt đầu), dưới khoá kỳ; kỳ đã khoá → chỉ `period.manage` và phát hành phiên bản số liệu + xuất mới; phiên bản mới chỉ thay dòng ở ngày của chính thay đổi (luôn thay, kể cả khi số tính trước và sau giống nhau) và ngày mà thay đổi đó làm đổi kết quả của nhân viên đó, ngày khác giữ nguyên số đã chốt. Điều chỉnh làm đổi số của kỳ bên cạnh đã khoá (cặp vào–ra vắt hai ca qua ranh kỳ) → cũng cần `period.manage` và phát hành lại kỳ đó. Log đến muộn cũng xét kỳ theo ngày nghiệp vụ.
- Tải bản xuất cần đọc được kỳ (`period.manage` hoặc `period.read_locked`) **và** `export.sensitive` (R6), mỗi lần tải ghi audit. Kế toán chỉ thấy kỳ đã khoá.
- Kế toán (người tải được bản xuất) xác nhận **đã nhận đúng phiên bản**: gửi số phiên bản và mã kiểm, lệch → 409. Mỗi người một lần cho mỗi phiên bản, chỉ thêm, có audit. Phiên bản phát hành sau điều chỉnh hiện là chưa nhận.
- Xuất: CSV UTF-8 có BOM, cột cố định (từ 2026-12-24 thêm `loai_ngay` ở cuối, `holiday` hoặc trống; bản phát hành trước giữ nguyên); tệp kèm `period_code`, `version`, `generated_at`, `generated_by`, `row_count`, `checksum` (SHA-256 nội dung). Cấu hình mới không tính lại kỳ đã khoá (số đã chốt lưu ở `period_line` theo phiên bản).

## Kịch bản
- S-AT-01 (AT03): ca 22:00–06:00 `business_date`=D, vào 21:55, nghỉ ghi 02:00–02:30 (D+1), ra 06:05 → có mặt 490' − nghỉ 30' = `present=460'`; `segments` = D: 125' (21:55–24:00), D+1: 335' (00:00–06:05 trừ 30' nghỉ); một ca nghiệp vụ.
- S-AT-02 (AT03): hai cặp vào/ra 08:00–12:00 và 11:30–17:00 từ hai thiết bị → hợp các khoảng 540' (khoảng chồng 30' tính một lần); ca 08:00–17:00 `break_minutes`=60, không ghi nghỉ → `present=480'`.
- S-AT-03 (AT04): gửi `in` 3 lần cùng khoá → 1 bản ghi, 3 phản hồi cùng `event_id`.
- S-AT-04 (AT04): cùng khoá khác `kind` → 409.
- S-AT-05 (AT05): sự kiện offline `device_time` 70 giờ trước → nhận `accepted`; 80 giờ → `needs_review` (`OFFLINE_TOO_OLD`).
- S-AT-06 (AT05): nhân viên đã bị thu hồi quyền đồng bộ hàng chờ → 401 (tài khoản vô hiệu hoặc đã tới ngày nghỉ việc) hoặc 403 (không gắn hồ sơ), sự kiện không áp dụng.
- S-AT-07 (AT06): kỳ đã khoá, sự kiện muộn → `needs_review`, xuất phiên bản 1 không đổi checksum.
- S-AT-08 (AT07): đơn OT 5 giờ ngày thường → 422 `OT_LIMIT_DAY`; người tạo tự duyệt → 409 `SELF_APPROVAL`.
- S-AT-10 (RK-001, D-031): trần OT theo luật — OT ≤ 50% giờ bình thường/ngày (4 giờ), tổng ≤ 12 giờ/ngày, ≤ 40 giờ/tháng, ≤ 200 giờ/năm (300 giờ chỉ khi cờ ngành); đúng trần ok, vượt 1 phút → vi phạm kèm mã; kiểm đồng thời, đã duyệt + đề nghị cộng dồn (`tests/unit/labor-rules.test.ts`).
- S-AT-11 (D-031): hệ số trả lương số nguyên %: thường 100, đêm 130, OT 150/200/300, OT đêm = OT + 30 + 20.
- S-AT-12 (D-031): cảnh báo (không chặn) nghỉ giữa ca 30' (ca đêm 45', chỉ ca ≥ 6 giờ), nghỉ ≥ 12 giờ giữa hai ca, nghỉ tuần ≥ 24 giờ liên tục. Hiện khi giao ca, ở màn Ca làm việc và chi tiết kỳ công (S-AT-58); tính lúc đọc, không lưu.
- S-AT-13 (D-007, D-031): quy tắc có ngày hiệu lực, tra theo ngày nghiệp vụ; kỳ cũ giữ bản cũ.
- S-AT-14 (T-051, D-032): cờ `GEO_CAPTURE_ENABLED` tắt (mặc định) → toạ độ gửi lên bị bỏ (không lưu, không lỗi), phản hồi `geo_stored: false`, audit `geoDropped=flag_off` không có toạ độ.
- S-AT-15 (T-051): cờ bật nhưng nhân viên không có đồng ý riêng `geo_attendance` còn hiệu lực → bỏ toạ độ, audit `geoDropped=no_consent`.
- S-AT-16 (T-051): cờ bật + có đồng ý → toạ độ lưu MÃ HOÁ (`geo_enc`; cột bản rõ NULL), đọc giải mã đúng; gửi lặp giữ `geo_stored`.
- S-AT-17 (T-051): rút đồng ý (hoặc bị hạn chế xử lý) → lần gửi kế tiếp bỏ toạ độ; cấp lại → thu lại.
- S-AT-18: một ngày hai ca (08:00–12:00, 13:00–17:00) → chấm đủ 240' + 240'; về 15:50 → 240' + 170'; vào 08:00 ra 17:00 không chấm giữa → 270' + 270'; quên ra ca sáng → ca sáng `incomplete`. Ca 22:00–06:00 nối ca 06:00–14:00 qua ranh kỳ → 480' mỗi ca.
- S-AT-19: chỉ có giờ ra → `incomplete`, `present`=0, ngoại lệ `MISSING_CHECKIN`; ra lạc trước một cặp hợp lệ → vẫn `ok`.
- S-AT-20: đơn sửa công gửi khi chưa có kỳ → vẫn chặn khoá kỳ chứa ngày nghiệp vụ của sự kiện.
- S-AT-21: sự kiện gửi trong lúc `lockPeriod` chưa commit → chờ, rồi `needs_review` (`LATE_FOR_LOCKED_PERIOD`).
- S-AT-22: vào từ thiết bị `dev-1`, quên ra; duyệt sửa công thêm giờ ra → ca `ok`.
- S-AT-23: ca đêm ngày cuối kỳ có sự kiện cần xác minh sau 00:00 → chặn kỳ của ca, không chặn kỳ sau.
- S-AT-24: 01:00, ca đêm hôm qua đang làm → dashboard không báo `MISSING_CHECKOUT`, màn Hôm nay hiện ca; quá `end + late_grace` → báo, và ca không còn hiện.
- S-AT-25: loại phép không tồn tại; `add_event` kèm `target_event_id`; `void_event` thiếu sự kiện hoặc kèm loại/thời điểm mới → 422 `VALIDATION`.
- S-AT-26: điều chỉnh sau khoá → phiên bản mới chỉ thay dòng của ngày bị ảnh hưởng.
- S-AT-27: ca 08:00–12:00 và 13:00–17:00: vào 13:00, ra 14:15 → giờ ra thuộc ca hai (không `WORKSITE_MISMATCH` theo địa điểm ca một); ra 12:00 rồi quên vào, ra 14:20 → ca hai `MISSING_CHECKIN`; vào 08:00 ra 14:29 → 270' + 119', ra 13:30 → 330' và ca hai vắng.
- S-AT-28: ca đêm 31/7 đã đủ cặp, vào ca sáng 1/8, đơn thêm giờ ra 06:20 → thuộc kỳ tháng 8; kỳ tháng 7 khoá được và không phát hành lại.
- S-AT-29: số đã chốt lệch số tính hiện tại, điều chỉnh đúng ngày đó → dòng được thay.
- S-AT-30: vào 22:00 ngày 30/9, duyệt thêm giờ ra 14:00 ngày 1/10 → cả hai kỳ đã khoá có phiên bản mới; người không có `period.manage` → 403.
- S-AT-31: trưởng nhóm giao ca cho nhân viên phòng mình cả tuần → tạo đủ ca, gửi lại thì bỏ qua; nhân viên phòng khác, hoặc chuyển sang phòng khác giữa khoảng → 403, không tạo ca nào.
- S-AT-32: giao hoặc bỏ ca ở ngày thuộc kỳ đã khoá → 409 `PERIOD_LOCKED`; ca đêm hôm trước chồng giờ ca sáng → 409 `SHIFT_OVERLAP`.
- S-AT-33: bỏ ca đã có sự kiện công (gắn ca, chấm trước khi giao ca, hoặc ca giữa của một cặp vào–ra vắt ba ca) → 409 `SHIFT_HAS_EVENTS`, không ca nào bị bỏ. Trưởng nhóm tự bỏ ca đã qua hoặc hôm nay của mình → 409 `SELF_APPROVAL`, dòng vắng còn nguyên, kể cả khi gửi mã nhân viên viết HOA; bỏ ca ngày mai của mình thì được.
- S-AT-34: HR cộng 960', trừ 1.000' → 422; loại nghỉ có quản số dư sau khi cộng thì duyệt được; HR tự cộng cho mình → 409.
- S-AT-35: nhân viên huỷ đơn chờ → `cancelled`, không còn trong hộp duyệt; đơn của người khác → 404; đơn đã duyệt → 409.
- S-AT-36: duyệt/từ chối đơn hoặc giờ dự án → đúng nhân viên đó có một thông báo, trang Đơn của tôi hiện lý do từ chối.
- S-AT-40: HR mở kỳ → ngoại lệ phân trang → khoá bị chặn → giải trình → khoá → kế toán có `export.sensitive` tải CSV đúng checksum, ô bắt đầu bằng `=` bị vô hiệu công thức.
- S-AT-41: hai đề nghị huỷ cùng một sự kiện gửi đồng thời → một đơn chờ, đơn kia 409; sự kiện của người khác → 404.
- S-AT-42: mã QR sinh ở server khớp véc-tơ ISO/IEC 18004 và bộ sinh độc lập.
- S-AT-43: chấm từ trang quét QR không gửi giờ → giờ máy chủ; gửi lại cùng khoá → cùng sự kiện; bản ghi hàng chờ thiếu giờ → 400.
- S-AT-44: cờ bằng chứng vị trí tắt → `accepted`; bật từ ngày hiệu lực → chỉ QR hợp lệ được nhận ngay, nguồn khác `needs_review` (`NO_LOCATION_PROOF`).
- S-AT-50: HR đặt hạn mã QR 45 giây từ hôm nay, rồi hẹn ngày mai 90 giây → thêm phiên bản, bản cũ giữ nguyên, sự kiện đã chấm vẫn trỏ bản cũ; đặt lại đúng ngày đã hẹn thì thay bản hẹn; bản hẹn muộn hơn chưa tự đổi ngưỡng nào thì nhận giá trị mới của ngưỡng đó.
- S-AT-51: ngày hiệu lực đã qua, hoặc ngưỡng ngoài khoảng → 422/400; ngày chạm kỳ đã khoá → 409 `PERIOD_LOCKED`; dấu lịch cũ hoặc hai HR lưu cùng lúc → một bên 409 `VERSION_CONFLICT`; sửa, xoá tay phiên bản đã có hiệu lực → cơ sở dữ liệu từ chối.
- S-AT-52: HR đặt hạn mức làm thêm 120 phút/ngày từ ngày mai, có nguồn căn cứ → đơn 150 phút ngày mai bị từ chối, đơn hôm nay vẫn theo mức cũ.
- S-AT-53: hạn mức cao hơn trần luật 1 phút (ngày, tổng ngày, tháng hoặc năm) → 422 `OT_POLICY_OVER_LAW`; tổng ngày dưới 480 phút, hiệu lực hôm nay → 422; thiếu nguồn → 400; đúng trần thì được.
- S-AT-54: trưởng nhóm huỷ đơn nghỉ đã duyệt của nhân viên phòng mình, có lý do → `cancelled`, phép hoàn đủ một lần, nhân viên có thông báo và thấy lý do.
- S-AT-55: huỷ đơn đã duyệt: thiếu lý do → 400; đơn của mình → 409 `SELF_APPROVAL`; phòng khác → 403, công ty khác → 404; huỷ hai lần cùng lúc → một bên 409; kỳ đã khoá → trưởng nhóm 403, HR huỷ được và phát hành phiên bản mới.
- S-AT-56: đơn làm thêm gửi chưa có đồng ý → chưa duyệt được; chính chủ bấm đồng ý ở Đơn của tôi → duyệt được; người khác, bấm lần hai hoặc đơn đã xử lý → 404.
- S-AT-57: đơn 300 phút: thiếu căn cứ → 422 `OT_LIMIT_DAY`; có căn cứ → nhận đơn, căn cứ hiện ở hộp Phê duyệt và không vào audit; trưởng nhóm duyệt → 403, HR (`attendance.ot_exception`) duyệt được.
- S-AT-58: giao ca 22:00–06:00 rồi ca 08:00 cùng ngày kết thúc → vẫn giao, phản hồi nêu cảnh báo nghỉ giữa hai ca; màn Ca làm việc và kỳ công liệt kê cùng cảnh báo, chỉ với nhân viên trong phạm vi, kể cả khi ca kia nằm ngoài tuần đang xem; đúng bảy ngày liền đều có ca, hoặc giao từng tuần nối nhau → cảnh báo nghỉ tuần.
- S-AT-59: đã hẹn ngưỡng từ ngày +5, bật (hoặc tắt) cờ bằng chứng vị trí từ hôm nay → ngày +5 vẫn bật (tắt), ngưỡng đã hẹn giữ nguyên; bản hẹn đã tự đổi cờ thì không bị đè; ngày chạm kỳ đã khoá → 409 `PERIOD_LOCKED`.
- S-AT-60: ca đêm ngày cuối kỳ đã khoá còn thiếu giờ ra, nối ca sáng của kỳ đang mở; ra 14:00 → `needs_review` (`LATE_FOR_LOCKED_PERIOD`), số của kỳ khoá không đổi, gửi lặp trả cùng trạng thái; ca đêm đã đủ cặp thì vào, ra ca sáng được nhận ngay.
- S-AT-61: ca 08:00–12:00, 12:00–17:00, 17:00–21:00; vào 08:00 đã nhận, ra 21:00 cần xác minh hoặc đang chờ ở đơn sửa công → bỏ ca giữa: 409 `SHIFT_HAS_EVENTS`; cũng vậy khi giờ ra bấm nhầm 12:00 đang chờ đơn huỷ; giờ ra đã bị bác hoặc đơn đã huỷ → bỏ được; hàng nghìn lần chấm chờ xác minh không làm chậm việc bỏ ca.
- S-AT-62: hộp Phê duyệt: đơn làm thêm chưa được đồng ý, đơn vượt hạn mức lúc xem mà không có căn cứ, đơn vượt có căn cứ mà người xem thiếu `attendance.ot_exception`, đơn nghỉ thiếu số dư hoặc trùng đơn đã duyệt, đơn đổi số của kỳ đã khoá mà người xem thiếu `period.manage` → nêu lý do, không có nút Duyệt, vẫn từ chối được; HR thì duyệt được đơn vượt hạn mức có căn cứ và đơn của kỳ đã khoá. Đơn có căn cứ nhưng không vượt hạn mức thì trưởng nhóm duyệt được. Mở hộp duyệt không thêm truy vấn theo số đơn, trừ đơn sửa công sát kỳ đã khoá.
- S-AT-63: lần chấm `needs_review`: trưởng nhóm trong phạm vi hoặc HR chấp nhận (`accepted`, tính vào công, lý do cũ ghi ở audit) hoặc bác (`rejected`, giữ lý do), căn cứ bắt buộc; lần hai, đã huỷ → 409; giờ ở tương lai → không chấp nhận được (422); lần chấm của mình → 409 `SELF_APPROVAL`; ngày thuộc kỳ đã khoá (hoặc chấp nhận làm đổi số kỳ khoá liền kề) → trưởng nhóm 403, HR được và chấp nhận thì phát hành phiên bản mới.
- S-AT-64: trưởng nhóm tạo hộ đơn nghỉ, làm thêm, sửa công cho nhân viên phòng mình → đơn chờ đứng tên nhân viên; người tạo tự duyệt → 409 `SELF_APPROVAL`, HR duyệt được; làm thêm phải chờ chính nhân viên đồng ý, tạo hộ kèm đồng ý → 422; nhân viên gửi mã người khác hoặc nhân viên ngoài phạm vi → 403, không tạo đơn.
- S-AT-65: nhân viên gửi đơn công tác hoặc làm từ xa (tối đa 31 ngày, lý do, người phụ trách khác mình và đang làm việc) → trưởng nhóm duyệt ở hộp Phê duyệt, đơn hiện ở Đơn của tôi, huỷ được khi còn chờ; chồng ngày đơn chờ hoặc đã duyệt → 409 `TRIP_OVERLAP`, kể cả gửi cùng lúc; ngày thuộc kỳ đã khoá → 422 `PERIOD_LOCKED`; gửi hộ cần quyền duyệt trên nhân viên và người gửi hộ không duyệt được.
- S-AT-66: đơn đã duyệt trước lúc máy chủ nhận lần chấm và phủ ngày nghiệp vụ (cả ngày đầu, ngày cuối, lần ra sáng hôm sau của ca đêm) → không `WORKSITE_MISMATCH`, `NO_LOCATION_PROOF`; lý do khác vẫn giữ; đơn chờ, bị từ chối, đã huỷ hoặc duyệt sau → không có tác dụng.
- S-AT-67: bình luận trên đơn nghỉ, làm thêm, sửa công: chủ đơn và người có `attendance.approve` trên chủ đơn đọc, viết được; người khác, công ty khác, id sai loại → 404; tải tệp lên đơn → 422; nội dung không vào log hay nhật ký kiểm toán; có trong bản xuất của chủ đơn và bị xoá khi hết hạn giữ.
- S-AT-68: mở đối chiếu thiếu hạn → 400, hạn đã qua → 422, hạn đúng hôm nay thì được; quá hạn kỳ vẫn ở bước cũ và hiện nhãn quá hạn.
- S-AT-69: kỳ mở đối chiếu → nhân viên thấy đúng dòng công, đi muộn 7 phút, về sớm 10 phút và ngoại lệ của mình; báo sai không ghi chú → 400; xác nhận rồi có giờ ra mới → cần xác nhận lại, gửi dấu cũ → 409 `VERSION_CONFLICT`; kỳ chưa mở hoặc đã khoá → 409 `INVALID_STATE`; xác nhận hộ người khác → 403, kỳ công ty khác → 404.
- S-AT-70: kỳ có người thiếu giờ ra → chuyển bước 409 `PERIOD_NOT_CONFIRMED` nêu mã; trưởng nhóm xác nhận → qua; nhân viên báo sai → chặn tới khi quản lý trả lời có ghi chú, báo sai lại thì trả lời lại; số liệu đổi sau xác nhận, hoặc phát sinh ngoại lệ quản lý chưa thấy (lần chấm cần xác minh, đơn chờ) → chuyển bước và khoá bị chặn tới khi xác nhận lại, bớt ngoại lệ thì không; xác nhận người ngoài phạm vi → 403, công của mình → 409 `SELF_APPROVAL`; báo sai và chuyển bước cùng lúc → không lọt; kỳ đã qua đối chiếu lúc nâng cấp → không đòi hồi tố.
- S-AT-71: kế toán xác nhận nhận phiên bản 1 đúng mã kiểm → một dòng nhận dù gửi đồng thời hay gửi lại; sai mã kiểm → 409 `CHECKSUM_MISMATCH`; kỳ chưa khoá → 409 (kế toán: 404); điều chỉnh sau khoá → phiên bản 2 chưa nhận.
- S-AT-72: HR thêm ngày lễ → ca không chấm công hôm đó vẫn `absent`, loại ngày `holiday`, bỏ ca được; ca có chấm công tính đủ phút; khoá kỳ → loại ngày vào số chốt và cột cuối của CSV; ngày thuộc kỳ khoá → 409 `PERIOD_LOCKED`; hai HR thêm cùng ngày → một bên 409.
- S-AT-73: ca từ 6 giờ có chấm nghỉ 59 phút, mẫu ca 60 phút → cảnh báo ở chi tiết kỳ công, số phút công giữ nguyên, khoá kỳ vẫn được; đủ 60 phút, không chấm nghỉ, hoặc ca dưới 6 giờ → không cảnh báo.
- S-AT-74: đơn chờ có hạn theo loại; quá hạn → nhãn ở hộp duyệt, một cảnh báo gộp ở Tổng quan, nhắc đúng người duyệt được khi quá hạn rồi mỗi 3 ngày, tối đa 4 lần, hai worker không trùng; đơn đã quá hạn từ trước khi có tính năng thì tính từ ngày nâng cấp; trạng thái đơn không tự đổi; làm thêm chưa có đồng ý thì chưa có hạn.
- S-AT-75: nhân viên chuyển phòng ngày D → sửa công, lần chấm cần xác minh, đối chiếu và giải trình giờ, cảnh báo của ngày trước D thuộc trưởng nhóm cũ, từ D thuộc trưởng nhóm mới; người còn lại nhận 403 hoặc không thấy; chính chủ và HR thấy đủ.
- S-AT-76: người duyệt xem lại đơn đã quyết trong phạm vi: kết quả, người quyết, lúc quyết, ghi chú; lọc theo loại, khoảng ngày; đơn đã duyệt rồi bị huỷ hiện người, lúc và lý do huỷ, tách khỏi người và lúc duyệt, lọc ngày theo lúc huỷ; nhân viên thường và công ty khác không thấy gì.
- S-AT-77: người duyệt thấy lý do làm thêm trong câu tóm tắt đơn, ở trang và ở API.
- S-AT-78: 150 đơn chờ của 150 người → Hôm nay, Tổng quan, hộp duyệt không tăng số câu SQL theo số đơn; người không có quyền duyệt không tải về dòng nào của người khác.
- S-AT-79: người đã nghỉ quên chấm ra ở ngày làm cuối → nhân sự hoặc trưởng nhóm chọn được họ (tối đa 62 ngày sau ngày nghỉ) và đề nghị sửa công hộ, người khác duyệt, dòng công đủ.
- S-AT-80: route ghi có trần mỗi phút theo người, đơn từ và phản hồi chung một bộ đếm → quá thì 429; quá 50 đơn chờ của một nhân viên → 409 `TOO_MANY_PENDING`, đúng cả khi gửi cùng lúc.
- S-AT-81: giải trình một ngoại lệ chỉ tính lại công của nhân viên đó; mã ngoại lệ lạ hoặc của công ty khác → 404.
- S-AT-82: cờ thu vị trí tắt → không nhận đồng ý mới (409 `GEO_DISABLED`), rút vẫn được; không ghi bản ghi đồng ý.
- S-AT-83: nhân viên cấp đồng ý → cổng GPS nhận toạ độ; rút → bỏ ngay; cấp hay rút lại cùng trạng thái không thêm dòng; mỗi lần đổi có audit.
- S-AT-84: chủ thể của cấp/rút luôn là người gọi, kể cả khi thân yêu cầu mang id người khác.
- S-AT-85: cấp đồng thời chỉ ghi một dòng; mỗi lần cấp/rút đổi dấu trạng thái mà màn hình gửi kèm, nên rút lại sau khi cấp lại không bị phát lại câu trả lời cũ.
- S-AT-86: đổi văn bản đồng ý thì đổi phiên bản; người đồng ý bản cũ được mời đồng ý lại và vẫn rút được. Cổng GPS hiện vẫn nhận đồng ý bản cũ: trước lần đổi chữ đầu tiên phải quyết có còn nhận không.
- Cấp đồng ý luôn qua hộp xác nhận, để bấm hai lần vào nút rút không cấp lại.
- S-AT-87: yêu cầu `withdraw_consent` của nhân viên đã tự rút vẫn hoàn tất, ghi là đã rút trước.
- S-AT-09: QR hết hạn 75 s → 422 `QR_EXPIRED`; chữ ký sai → 422 `QR_INVALID`.
- Ca biên: ca không có sự kiện → `ABSENT` (không phải 0 giờ có mặt mà là trạng thái riêng); `device_time` tương lai > 5' → `needs_review`; DST không có ở VN nhưng mã dùng instant UTC nên đúng với múi giờ có DST.

## Tiêu chí chấp nhận

Mỗi tiêu chí `AC-<MIỀN>-NN` ánh xạ 1-1 tới một kịch bản `S-*` ở mục Kịch bản; test mang mã `S-*` trong `tests/` hoặc `e2e/` (script `npm run -s check:docs` đối chiếu AC → S-ID → test, WF-SDD-003). Loại: chuẩn · lỗi (ca lỗi) · biên.

| ID | Loại | Tiêu chí (Given/When/Then) | Kịch bản (S-ID) |
|---|---|---|---|
| AC-AT-01 | chuẩn | Given ca 22:00–06:00 `business_date`=D, When vào 21:55, nghỉ ghi 02:00–02:30, ra 06:05, Then `present`=460', segments D 125' và D+1 335' | S-AT-01 |
| AC-AT-02 | chuẩn | Given hai thiết bị vào/ra 08:00–12:00 và 11:30–17:00, ca `break_minutes`=60 không ghi nghỉ, Then hợp 540' và `present`=480' | S-AT-02 |
| AC-AT-03 | chuẩn | Given gửi `in` 3 lần cùng khoá, Then 1 bản ghi, 3 phản hồi cùng `event_id` | S-AT-03 |
| AC-AT-04 | lỗi | Given cùng khoá khác nội dung, Then 409 `IDEMPOTENCY_CONFLICT` và audit `denied` | S-AT-04 |
| AC-AT-05 | biên | Given sự kiện offline 70 giờ trước Then `accepted`; 80 giờ Then `needs_review` (`OFFLINE_TOO_OLD`) | S-AT-05 |
| AC-AT-06 | lỗi | Given nhân viên đã bị thu hồi quyền, When đồng bộ hàng chờ, Then bị từ chối, sự kiện không áp dụng | S-AT-06 |
| AC-AT-07 | lỗi | Given kỳ đã khoá, When sự kiện muộn, Then `needs_review`, xuất phiên bản 1 không đổi checksum | S-AT-07 |
| AC-AT-08 | lỗi | Given đơn OT 5 giờ ngày thường Then 422 `OT_LIMIT_DAY`; người tạo tự duyệt Then 409 `SELF_APPROVAL` | S-AT-08 |
| AC-AT-09 | lỗi | Given QR hết hạn 75 s Then 422 `QR_EXPIRED`; chữ ký sai Then 422 `QR_INVALID` | S-AT-09 |
| AC-AT-10 | biên | Given OT đã duyệt + đề nghị đúng 4 giờ/ngày, 40 giờ/tháng, 200 giờ/năm Then ok; vượt 1 phút Then vi phạm `OT_LIMIT_*` (năm 300 giờ chỉ khi cờ ngành bật) | S-AT-10 |
| AC-AT-11 | chuẩn | Given giờ thường/đêm/OT ngày thường, nghỉ tuần, lễ Then hệ số 100/130/150/200/300 và OT đêm cộng 30 + 20 (số nguyên %) | S-AT-11 |
| AC-AT-12 | biên | Given nghỉ giữa ca 29' (đêm 44'), hai ca cách 11 giờ 59, 7 ngày liền không nghỉ Then cảnh báo không chặn; đúng ngưỡng Then không cảnh báo | S-AT-12 |
| AC-AT-13 | biên | Given hai phiên bản quy tắc, Then ngày trước hiệu lực dùng bản cũ, đúng ngày hiệu lực dùng bản mới | S-AT-13 |
| AC-AT-14 | lỗi | Given cờ GPS tắt, When client gửi `geo`, Then 201, toạ độ không được lưu, `geo_stored`=false, audit không chứa toạ độ | S-AT-14 |
| AC-AT-15 | lỗi | Given cờ bật nhưng không có đồng ý riêng còn hiệu lực, When gửi `geo`, Then bỏ toạ độ, audit `geoDropped=no_consent` | S-AT-15 |
| AC-AT-16 | chuẩn | Given cờ bật + đồng ý riêng, When gửi `geo`, Then lưu dạng mã hoá, bản rõ NULL, đọc giải mã đúng | S-AT-16 |
| AC-AT-17 | biên | Given đã có đồng ý rồi rút (hoặc bị hạn chế xử lý), When gửi `geo`, Then bỏ toạ độ ngay; cấp lại thì thu lại | S-AT-17 |
| AC-AT-18 | chuẩn | Given một ngày có ca 08:00–12:00 và 13:00–17:00, When chấm đủ, chấm liền không ra giữa hai ca, hoặc ca đêm nối ca sáng, Then mỗi phút tính cho đúng một ca và không có ngoại lệ giả; quên ra ca trước Then ca đó `incomplete` | S-AT-18 |
| AC-AT-19 | lỗi | Given chỉ có giờ ra, Then `incomplete` + `MISSING_CHECKIN`, chặn khoá kỳ và cảnh báo dashboard | S-AT-19 |
| AC-AT-20 | biên | Given đơn sửa công gửi trước khi tạo kỳ, When khoá kỳ, Then bị chặn `PENDING_REQUEST` theo ngày nghiệp vụ | S-AT-20 |
| AC-AT-21 | biên | Given giao dịch khoá kỳ chưa commit, When gửi sự kiện thuộc kỳ, Then chờ rồi lưu `needs_review` (`LATE_FOR_LOCKED_PERIOD`) | S-AT-21 |
| AC-AT-22 | chuẩn | Given lần vào có mã thiết bị, When duyệt thêm giờ ra (hoặc ngược lại), Then ghép được cặp và ca `ok` | S-AT-22 |
| AC-AT-23 | biên | Given sự kiện cần xác minh sau nửa đêm của ca đêm ngày cuối kỳ, Then chặn khoá kỳ của ca, không chặn kỳ sau | S-AT-23 |
| AC-AT-24 | biên | Given ca đêm hôm qua còn trong cửa sổ, Then dashboard chưa báo thiếu giờ ra và màn Hôm nay vẫn hiện ca; hết cửa sổ Then ngược lại | S-AT-24 |
| AC-AT-25 | lỗi | Given loại phép không tồn tại, hoặc sửa công thừa/thiếu trường theo thao tác, Then 422 `VALIDATION` | S-AT-25 |
| AC-AT-26 | biên | Given kỳ đã khoá và mẫu ca đổi sau đó, When HR duyệt điều chỉnh một ngày, Then bản mới chỉ đổi ngày đó | S-AT-26 |
| AC-AT-27 | biên | Given hai ca một ngày, When về sớm ở ca hai (có, thiếu, hoặc không chấm lần vào ca hai), Then giờ ra thuộc ca hai; ra trong 30' đầu ca hai mà không vào ca hai Then vẫn là ca một | S-AT-27 |
| AC-AT-28 | biên | Given ca đêm cuối kỳ nối ca sáng đầu kỳ sau, When đề nghị thêm giờ ra của ca sáng, Then chỉ kỳ sau bị chặn khoá và bị đổi số | S-AT-28 |
| AC-AT-29 | biên | Given số đã chốt sai mà số tính hiện tại đã đúng, When HR duyệt điều chỉnh đúng ngày đó, Then bản mới thay dòng của ngày đó | S-AT-29 |
| AC-AT-30 | lỗi | Given điều chỉnh đổi số của hai kỳ, When có kỳ đã khoá, Then người không có `period.manage` nhận 403 và không ghi gì; HR duyệt Then mỗi kỳ đã khoá có phiên bản mới | S-AT-30 |
| AC-AT-31 | chuẩn | Given trưởng nhóm và nhân viên trong/ngoài phòng, When giao ca nhiều ngày, Then tạo đủ ca trong phạm vi; có người hoặc ngày ngoài phạm vi Then 403 và không tạo ca nào | S-AT-31 |
| AC-AT-32 | lỗi | Given kỳ đã khoá hoặc ca khác chồng giờ, When giao/bỏ ca, Then 409 và không đổi gì | S-AT-32 |
| AC-AT-33 | lỗi | Given ca đã có sự kiện công, When bỏ ca (một hoặc hàng loạt), Then 409 `SHIFT_HAS_EVENTS` | S-AT-33 |
| AC-AT-34 | chuẩn | Given loại nghỉ có quản số dư, When HR cộng phép, Then đơn nghỉ duyệt được; trừ quá số dư Then 422; tự ghi cho mình Then 409 | S-AT-34 |
| AC-AT-35 | chuẩn | Given đơn còn chờ của mình, When huỷ, Then `cancelled`; đơn người khác Then 404; đơn đã xử lý Then 409 | S-AT-35 |
| AC-AT-36 | chuẩn | Given đơn được duyệt hoặc từ chối, Then nhân viên nhận một thông báo và xem được ghi chú của người duyệt | S-AT-36 |
| AC-AT-40 | chuẩn | Given kỳ có ngoại lệ, When HR giải trình đủ rồi khoá và kế toán tải bản xuất, Then CSV đúng checksum, có audit; sửa giải trình từ trang cũ Then 409 | S-AT-40 |
| AC-AT-41 | biên | Given một lần chấm, When gửi hai đề nghị huỷ cùng lúc, Then chỉ một đơn chờ | S-AT-41 |
| AC-AT-42 | chuẩn | Given URL chứa token, When dựng mã QR, Then ma trận khớp chuẩn ISO/IEC 18004 | S-AT-42 |
| AC-AT-43 | biên | Given trang quét QR, When chấm, Then giờ chấm là giờ máy chủ và gửi lại không tạo thêm sự kiện | S-AT-43 |
| AC-AT-44 | lỗi | Given cờ bằng chứng vị trí đã hiệu lực, When chấm không QR và không toạ độ được lưu, Then `needs_review` (`NO_LOCATION_PROOF`) | S-AT-44 |
| AC-AT-50 | chuẩn | Given lịch ngưỡng chấm công, When HR đặt mức mới từ hôm nay hoặc ngày sau, Then thêm phiên bản, bản đã có hiệu lực không đổi, cờ bằng chứng vị trí giữ nguyên | S-AT-50 |
| AC-AT-51 | lỗi | Given ngày đã qua, kỳ đã khoá, dấu lịch cũ hoặc bản đã có hiệu lực, When đặt hoặc sửa chính sách, Then bị từ chối và không đổi gì | S-AT-51 |
| AC-AT-52 | chuẩn | Given hạn mức mới có ngày hiệu lực và nguồn, When gửi đơn làm thêm, Then xét theo hạn mức của ngày làm thêm | S-AT-52 |
| AC-AT-53 | lỗi | Given hạn mức vượt trần luật, hiệu lực hôm nay hoặc thiếu nguồn, When lưu, Then bị từ chối; đúng trần Then được nhận | S-AT-53 |
| AC-AT-54 | chuẩn | Given đơn nghỉ đã duyệt, When người duyệt trong phạm vi huỷ có lý do, Then hoàn phép đúng một lần và báo nhân viên | S-AT-54 |
| AC-AT-55 | lỗi | Given thiếu lý do, ngoài phạm vi, đơn của mình, đơn đã huỷ hoặc kỳ đã khoá, When huỷ đơn đã duyệt, Then bị từ chối và sổ phép không đổi | S-AT-55 |
| AC-AT-56 | chuẩn | Given đơn làm thêm chờ đồng ý, When chính chủ đồng ý, Then ghi thời điểm và đơn duyệt được; người khác Then 404 | S-AT-56 |
| AC-AT-57 | chuẩn | Given đơn vượt hạn mức có căn cứ, When duyệt, Then chỉ người có quyền ngoại lệ duyệt được; thiếu căn cứ Then không nhận đơn | S-AT-57 |
| AC-AT-58 | biên | Given ca giao không đủ thời gian nghỉ theo luật, When giao ca hoặc xem màn ca, kỳ công, Then có cảnh báo trong phạm vi quản lý và ca vẫn được giao | S-AT-58 |
| AC-AT-59 | biên | Given đã có bản hẹn muộn hơn, When bật hoặc tắt cờ bằng chứng vị trí, Then bản hẹn chưa tự đổi cờ nhận cờ mới và giữ ngưỡng của nó | S-AT-59 |
| AC-AT-60 | biên | Given kỳ đã khoá có ca nối sang kỳ đang mở, When sự kiện của kỳ đang mở làm đổi số của ca đã khoá, Then `needs_review` và kỳ khoá giữ nguyên; không đổi số Then `accepted` | S-AT-60 |
| AC-AT-61 | lỗi | Given một đầu cặp vào–ra còn chờ xác minh hoặc chờ duyệt, When bỏ ca nằm giữa, Then 409 `SHIFT_HAS_EVENTS` | S-AT-61 |
| AC-AT-62 | lỗi | Given đơn mà người xem bấm Duyệt sẽ bị từ chối, When mở hộp Phê duyệt, Then thấy lý do thay cho nút Duyệt; máy chủ vẫn là nơi quyết | S-AT-62 |
| AC-AT-63 | chuẩn | Given lần chấm cần xác minh trong phạm vi, When người quản lý chấp nhận hoặc bác kèm căn cứ, Then trạng thái đổi đúng một lần, có audit, kỳ đã khoá chỉ đổi qua phiên bản mới của HR | S-AT-63 |
| AC-AT-64 | chuẩn | Given người có `attendance.approve` trên nhân viên, When tạo hộ đơn, Then đơn chờ đứng tên nhân viên và người khác duyệt; ngoài phạm vi Then 403 | S-AT-64 |
| AC-AT-65 | chuẩn | Given đơn công tác hoặc làm từ xa hợp lệ, When người có quyền duyệt (không phải người tạo) quyết định, Then đơn đổi trạng thái đúng một lần, có audit; chồng ngày Then 409 | S-AT-65 |
| AC-AT-66 | biên | Given đơn đã duyệt phủ ngày nghiệp vụ của ca, When chấm công khác địa điểm hoặc không có bằng chứng vị trí, Then được nhận; ngoài khoảng ngày hoặc duyệt sau Then vẫn cần xác minh | S-AT-66 |
| AC-AT-67 | chuẩn | Given một đơn nghỉ, làm thêm hoặc sửa công, When chủ đơn hoặc người duyệt bình luận, Then hai bên đọc được; người khác Then 404 | S-AT-67 |
| AC-AT-68 | chuẩn | Given kỳ đang mở, When HR mở đối chiếu, Then phải có hạn từ hôm nay; quá hạn Then kỳ không tự chuyển bước | S-AT-68 |
| AC-AT-69 | chuẩn | Given kỳ ở bước nhân viên rà soát, When nhân viên xác nhận hoặc báo sai công của mình, Then ghi thêm một dòng gắn với đúng số liệu đang xem; số liệu đổi Then phải xác nhận lại | S-AT-69 |
| AC-AT-70 | lỗi | Given người có ngoại lệ hoặc báo sai chưa được quản lý xác nhận đúng số liệu hiện hành, When HR chuyển sang bước quản lý đã xác nhận hoặc khoá, Then 409 nêu mã nhân viên và kỳ không đổi | S-AT-70 |
| AC-AT-71 | chuẩn | Given kỳ đã khoá, When kế toán xác nhận nhận bản xuất đúng mã kiểm, Then ghi người và thời điểm một lần; sai mã kiểm Then 409; phiên bản mới Then chưa nhận | S-AT-71 |
| AC-AT-72 | chuẩn | Given lịch nghỉ lễ do HR nhập, When có ca trùng ngày lễ không chấm công, Then ghi nghỉ lễ, không phải ngoại lệ, và loại ngày được chốt khi khoá; kỳ đã khoá Then không đổi được lịch | S-AT-72 |
| AC-AT-73 | biên | Given ca từ 6 giờ có chấm nghỉ, When nghỉ ghi được ngắn hơn phút nghỉ của mẫu ca, Then chi tiết kỳ công cảnh báo và không chặn khoá | S-AT-73 |
| AC-AT-74 | chuẩn | Given đơn chờ quá hạn theo loại, When người duyệt mở hộp duyệt, Tổng quan hoặc worker quét Then thấy nhãn, cảnh báo, lời nhắc (tối đa 4) và đơn vẫn chờ | S-AT-74 |
| AC-AT-75 | biên | Given nhân viên đã chuyển phòng, When xem hoặc quyết dữ liệu của một ngày công Then chỉ người quản lý phòng ban ở ngày đó làm được | S-AT-75 |
| AC-AT-76 | chuẩn | Given đơn đã quyết, When người duyệt mở Đơn đã xử lý Then thấy đủ kết quả, người, lúc, ghi chú trong phạm vi của mình | S-AT-76 |
| AC-AT-77 | chuẩn | Given đơn làm thêm có lý do, When mở hộp duyệt Then thấy lý do | S-AT-77 |
| AC-AT-78 | biên | Given 150 đơn chờ, When mở Hôm nay, Tổng quan, hộp duyệt Then số câu SQL không tăng theo số đơn | S-AT-78 |
| AC-AT-79 | biên | Given người đã nghỉ thiếu giờ ra ngày cuối, When nhân sự đề nghị hộ và người khác duyệt Then dòng công đủ | S-AT-79 |
| AC-AT-80 | lỗi | Given gửi quá trần mỗi phút Then 429; Given đã có 50 đơn chờ, When gửi thêm (cả đồng thời) Then 409 | S-AT-80 |
| AC-AT-81 | biên | Given kỳ nhiều nhân viên, When giải trình một ngoại lệ Then chỉ công của người đó được tính lại | S-AT-81 |
| AC-AT-82 | lỗi | Given cờ thu vị trí tắt, When nhân viên gửi đồng ý Then 409 và không có bản ghi; rút vẫn 200 | S-AT-82 |
| AC-AT-83 | chính | Given cờ bật, When cấp rồi rút Then cổng GPS đổi theo, hai bản ghi đồng ý và hai audit | S-AT-83 |
| AC-AT-84 | quyền | Given thân mang id người khác, When cấp Then chỉ hồ sơ của người gọi đổi | S-AT-84 |
| AC-AT-85 | đồng thời | Given 8 lượt cấp cùng lúc Then một dòng đồng ý | S-AT-85 |
| AC-AT-86 | biên | Given đồng ý bản cũ, When đồng ý lại Then ghi phiên bản hiện hành | S-AT-86 |
| AC-AT-87 | biên | Given đã tự rút, When HR hoàn tất yêu cầu rút Then `done` | S-AT-87 |

## Ca biên

Nhóm theo PM-SPEC-003 (8 nhóm). "Phủ bởi" nêu test đã có; "chưa có test" là nợ ghi rõ, không phải đã phủ.

| Nhóm | Ca biên | Hành vi mong đợi | Phủ bởi |
|---|---|---|---|
| Rỗng/null | ca không có sự kiện; thiếu `out` cuối | `ABSENT` với `present_minutes` null (không phải 0); `MISSING_CHECKOUT`, không tự điền giờ ra | `tests/unit/compute-shift.test.ts` |
| Cực đại | ngày/giờ trong đơn từ, ca, kỳ công, `device_time` ngoài năm 1900–2100 (kể cả năm 0000) | 400 lỗi nhập, không 500; đồng bộ trả `VALIDATION`, không thử lại | `tests/http/date-range.test.ts` |
| Cực đại | hàng chờ quá 72 giờ; OT vượt hạn ngày/tháng/năm | `OFFLINE_TOO_OLD`; `OT_LIMIT_<DAY|MONTH|YEAR>`, trả mọi hạn mức vượt | `tests/http/attendance-events.test.ts`, `tests/db/leave-ot.test.ts` |
| Trùng lặp/idempotency | cùng khoá 3 lần; cùng khoá khác nội dung; `in` từ hai thiết bị trong 2 phút | một bản ghi; 409; `DUPLICATE_OPEN` (D-011) | `tests/http/attendance-events.test.ts` |
| Song song | gửi đồng thời cùng khoá; đơn nghỉ trùng đồng thời | vẫn một bản ghi; DB chặn `LEAVE_OVERLAP` | `tests/http/attendance-events.test.ts`, `tests/db/leave-ot.test.ts` |
| Mất mạng giữa chừng | đồng bộ muộn từ hàng chờ; QR hết hạn trong hàng chờ; sự kiện muộn của kỳ khoá | lưu `needs_review`, không đổi tổng chính thức | `tests/http/attendance-events.test.ts`, `tests/db/period.test.ts` |
| Thời gian/múi giờ | ca qua đêm; lệch giờ thiết bị > 5'; `device_time` tương lai; múi giờ có DST | `CLOCK_SKEW`/`FUTURE_TIME` → `needs_review`; tính theo instant UTC | `tests/unit/compute-shift.test.ts`, `tests/http/attendance-events.test.ts` |
| Quyền | tự duyệt OT; tài khoản bị vô hiệu/nghỉ việc khi đồng bộ | 409 `SELF_APPROVAL`; 401/403 | S-AT-06, S-AT-08 |
| Tiền/đơn vị | phút là số nguyên (bỏ giây trước khi tính); giờ OT quy ra phút; không có tiền ở P0 (bảng công xuất cho hệ lương khác) | tổng và các đoạn theo ngày luôn khớp; không float | `tests/unit/compute-shift.test.ts` |

## Câu hỏi mở

- Giá trị quy tắc ca/OT/nghỉ chưa được HR chốt (F02) — Đã quyết: D-007 (cấu hình có ngày hiệu lực, mặc định ⚙; HR chốt trước pilot).
- I3 (vào lần 2 khi có ca mở) mâu thuẫn S-AT-02 — Đã quyết: D-011 (chỉ cửa sổ trùng ⚙2 phút từ thiết bị khác).
- Phút nghỉ phép của đơn nhiều ngày / qua hai kỳ — Đã quyết: D-012 (tính vào ngày bắt đầu đơn và kỳ chứa ngày đó).
- Ca gãy (hai ca trong cùng một ngày, ví dụ 08:00–12:00 và 13:00–17:00) hiện bị cảnh báo nghỉ dưới 12 giờ giữa hai ca như hai ca khác ngày — Chờ HR xác nhận có miễn cảnh báo này không; trước đó giữ cách hiểu chặt, chỉ cảnh báo.
