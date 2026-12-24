---
title: SPEC-pwa
features: [F-011]
status: approved
approved_by: "autopilot D-006"
approved_at: 2026-10-18
updated: 2026-12-23
---

# SPEC — PWA, Hôm nay, ngoại tuyến, đăng xuất (F-011)

Trạng thái: Approved for implementation (D-006)

> Nguồn: kế hoạch §3 (PWA), §10. Nghiệm thu: AT05, AT12, AT13. Cập nhật 2026-12-23.

## Cài đặt & điều hướng
- `app/manifest.ts` (tên, `start_url=/app/today`, `scope=/app/`, `display=standalone`, biểu tượng 192/512 + maskable), HTTPS. Trang hướng dẫn cài `/app/cai-dat` (liên kết từ Cá nhân): Android, iPhone/iPad (Chia sẻ → Thêm vào MH chính), máy tính; phần của thiết bị đang dùng xếp đầu theo User-Agent.
- Điều hướng: Hôm nay, Công việc, Chấm công, Thông báo, Cá nhân; thêm Duyệt cho người duyệt và Quản lý khi có phân hệ. Vùng bấm ≥ 44×44 px; màu luôn kèm nhãn.
- Màn hình Hôm nay: ca hôm nay (giờ, địa điểm), nút Vào/Ra ca, việc ưu tiên (≤ 5), trở ngại, yêu cầu đang chờ, trạng thái đồng bộ (số bản chờ, lần đồng bộ cuối).

## Service worker
- Cache tĩnh (bản build có băm) cache-first; HTML `/app/**` network-first, fallback trang ngoại tuyến; **không cache** response API chứa dữ liệu cá nhân trong Cache Storage. Trang `/app/**` là `private, no-store` nên không có bản lưu: ca, công, việc **không** xem được khi mở app lúc mất mạng (chỉ xem được trên trang đang mở sẵn).
- Trang ngoại tuyến `/offline.html` + `/offline.js` (tĩnh, precache, ngoài bundle React, CSP `script-src 'self'`) tự chấm công được, không chứa HTML riêng tư nào — xem mục dưới. Đổi một trong các tệp này phải tăng `VERSION` ở `sw.js`.
- Nâng cấp SW không xoá hàng chờ: lược đồ IndexedDB có `schema_version`, nâng cấp chuyển đổi bản ghi chờ, không drop store.

## Thông báo đẩy và email (D-005)
- Kênh tắt khi máy chủ chưa có khoá (`VAPID_*`, `SMTP_*`); thông báo trong ứng dụng luôn đủ. Nội dung đẩy và email chung chung ("Bạn có thông báo mới"), bấm vào mở `/app/thong-bao`.
- Bật ở `/app/cai-dat`, chỉ xin quyền sau khi bấm; không có trên máy dùng chung. Đăng ký gắn với phiên: đăng xuất, đổi mật khẩu hay vô hiệu tài khoản là thôi gửi; đổi mật khẩu xong phải bật lại. Bấm Đăng xuất khi phiên đã hết hạn cũng thôi gửi. Người khác đăng nhập trên trình duyệt đó → đăng ký của người trước bị gỡ, không tự bật cho người mới.
- Giờ yên lặng 21:00–07:00 giờ Việt Nam: hoãn, sáng ra gộp một bản. Email cho một người cách nhau ít nhất 60 phút. Đã đọc hết trong ứng dụng thì không gửi.
- Máy chủ thư hoặc dịch vụ push hỏng tạm: thử lại trong vài giờ, vẫn một bản. Hộp thư bị từ chối hẳn: ngừng email cho người đó 7 ngày. Đăng ký push bị từ chối hẳn: xoá, trang cài đặt về "chưa bật" ở lần mở sau.

## Chấm công từ trang ngoại tuyến
- **Dấu đăng nhập** ở `localStorage` (`xc-device`): `userId`, tên gọi (một từ), hạn tuyệt đối của phiên, phiên bản lược đồ, số bản chờ lần cuối biết, số bản đã mất, nháp biểu mẫu đơn. Chỉ trang nội bộ vừa được máy chủ dựng cho đúng phiên mới tạo dấu. Đăng xuất, xoá tài khoản, người khác đăng nhập, hoặc đăng nhập kiểu thiết bị dùng chung đều gỡ dấu.
- Không có dấu hoặc quá hạn phiên → không hiện nút, không nhận chấm công; dấu đọc lại ở từng lần bấm. Phiên hết hạn trượt (12 giờ) mà chưa quá hạn tuyệt đối (7 ngày) vẫn nhận: bản ghi chỉ gửi được sau khi **chính người đó** đăng nhập lại.
- Trang hiện tên gọi của người đang được chấm công, để người khác cầm máy không chấm nhầm; không hiện dữ liệu nào khác của họ ngoài lần chấm gần nhất và số bản chờ.
- Nút Vào ca và Ra ca cùng hiện, nút gợi ý theo lần chấm gần nhất trên thiết bị (20 giờ). Bấm lại cùng loại trong 60 giây không lưu thêm.
- Bản ghi giống hệt luồng thường (giờ thiết bị, `source=gps`, không toạ độ), nằm cùng IndexedDB. Trang không tự gửi: kết nối về thì mở lại trang đang xem và bộ đồng bộ của ứng dụng gửi. Biết kết nối về nhờ sự kiện `online`, và nhờ hỏi `/api/readyz` khi trang đang hiện (sau 5 giây, lùi gấp đôi tới 1 phút; hỏi ngay khi trở lại foreground) vì wifi không có Internet hay máy chủ gián đoạn không sinh sự kiện nào; máy chủ gắn `queued` và kiểm lệch giờ như mọi bản muộn.

## Hàng chờ ngoại tuyến
- Thao tác cho phép ngoại tuyến (P0): chấm công (trang đang mở sẵn và trang ngoại tuyến); người làm báo tiến độ việc của mình — Bắt đầu, Gửi nghiệm thu, Báo bị chặn, Tiếp tục — **từ trang Công việc đang mở sẵn**. **Không** ngoại tuyến: phê duyệt (gồm nghiệm thu, trả lại), đổi quyền, khoá kỳ, việc liên quan tiền. Gửi đơn (nghỉ, làm thêm, sửa công) cần kết nối; nội dung đang nhập được giữ làm nháp — mục dưới.
- Bản ghi việc mang `version` lúc bấm và dùng lại đúng `Idempotency-Key` của lần gửi trực tuyến vừa hỏng (mất phản hồi không chuyển hai lần). Mỗi việc nhiều nhất một thao tác chờ: các nút ẩn tới khi gửi xong. Việc đã bị người khác đổi → 409 → bị từ chối, nêu lý do ở mục Đồng bộ, màn tải dữ liệu mới, không ghi đè. Lịch sử việc ghi giờ máy chủ nhận.
- Mỗi lệnh: `{id (=idempotency_key, UUID), user_id, kind: attendance|task, payload, created_at (device), attempts, last_error, state: pending|sent|confirmed|rejected}`.
- Trạng thái hiển thị (§6): "Đã lưu trên thiết bị" (pending) → "Đã gửi" (sent, đã nhận 2xx) → "Đã xác nhận" (confirmed, server trả `accepted`); `needs_review` hiển thị "Chờ xác minh" + lý do bằng chữ do máy chủ gửi kèm mã (`reviewText`).
- Đồng bộ khi: mở app, trở lại foreground, sự kiện `online`, bấm Đồng bộ; Background Sync chỉ bổ sung nếu có. Thử lại lùi luỹ thừa (1 s → 5 phút), lỗi 4xx (trừ 408/429) = `rejected` không thử lại, hiển thị lý do.
- Server kiểm lại khi nhận bản muộn: tài khoản còn hiệu lực, phạm vi, phiên bản dữ liệu (`version`), trạng thái kỳ (AT05).

## Nháp biểu mẫu đơn
- Ba biểu mẫu ở trang Chấm công (nghỉ, làm thêm, sửa công) tự lưu nháp ở mỗi lần sửa và điền lại khi mở trang. Nháp chỉ ở trên máy và không bao giờ tự gửi.
- Nháp nằm trong dấu đăng nhập `xc-device`, nên mất cùng dấu: đăng xuất, xoá tài khoản, người khác đăng nhập, đăng nhập kiểu thiết bị dùng chung. Không có dấu của đúng người thì không ghi (tab còn mở sau khi đăng xuất, thiết bị dùng chung).
- Chỉ lưu ô trong danh sách cho phép: loại, ngày, giờ, số phút, và lý do của đơn làm thêm và sửa công. **Không** lưu lý do nghỉ (máy chủ lưu mã hoá), ô đồng ý làm thêm, mật khẩu, mã TOTP, toạ độ, tệp.
- Hết hạn 72 giờ sau lần sửa cuối của từng đơn; nháp quá hạn không được điền lại và bị xoá khỏi máy ở lần mở ứng dụng kế tiếp, kể cả khi chỉ mở trang đăng nhập. Trong lúc không ai mở ứng dụng thì không có gì chạy để xoá.
- Ô người dùng đã sửa trước khi trang tải xong mã thì nháp không ghi đè, kể cả ô chọn. Mọi ô về giá trị ban đầu thì nháp bị xoá.
- Gửi được thì xoá nháp của đơn đó; gửi lỗi thì nháp còn. `Idempotency-Key` và nội dung đã gửi được ghi cùng nháp trước khi gửi, chỉ quên khi rõ kết quả: tải lại trang rồi gửi đúng nội dung ấy thì máy chủ trả kết quả cũ, không ghi đơn thứ hai (máy chủ nhớ khoá 24 giờ). Lần gửi chưa rõ kết quả thì form nhắc đơn có thể đã được gửi và chỉ tới Xem đơn của tôi. Lý do nghỉ không nằm trong nháp nên gõ lại khác là khác nội dung: máy chủ trả 422, form nhắc như trên; bấm gửi lần nữa mới là đơn mới.
- Gửi xong thì mọi form của đơn đó đang mở trên thiết bị (tab khác, hoặc rời trang rồi quay lại) mà nội dung vẫn là bản vừa gửi tự trống và báo đã gửi.
- Đăng xuất khi còn nháp: hộp thoại xoá nêu "Nháp đơn chưa gửi" và phải xác nhận.

## Đăng xuất & thiết bị dùng chung (AT12)
- Đăng xuất: nếu còn bản `pending` → hộp thoại hiển thị số bản, chọn "Đồng bộ rồi đăng xuất" hoặc "Xoá và đăng xuất" (xác nhận lần 2). Trang buộc đổi mật khẩu tạm (máy chủ chưa nhận đồng bộ): luôn hỏi "Xoá và đăng xuất" hay "Ở lại", không đếm số bản. Sau đăng xuất, ở cả hai trang: gỡ dấu đăng nhập (cùng nháp) và xoá IndexedDB của người dùng, không dựa vào trình duyệt có hỗ trợ header hay không; máy chủ gửi thêm `Clear-Site-Data: "cache", "storage"` cho `/app`.
- IndexedDB đặt tên theo `user_id`; khởi động với phiên của người khác → không đọc DB cũ, xoá DB không thuộc phiên hiện tại.
- Tuỳ chọn "Đây là thiết bị dùng chung" khi đăng nhập: phiên hết hạn trượt 30 phút, tuyệt đối 8 giờ (`lib/identity/session.ts`); hàng chờ chỉ nằm trong bộ nhớ của trang, giao diện nói rõ là chưa lưu; không có dấu đăng nhập nên trang ngoại tuyến không nhận chấm công; bản chờ còn trên đĩa từ lần đăng nhập thường trước của chính người đó được gửi nốt rồi xoá database. Báo tiến độ việc khi mất mạng thì báo lỗi, không xếp hàng.
- Trình duyệt thu hồi IndexedDB: dấu đăng nhập ghi lần trước còn bản chờ mà kho nay trống trơn → cảnh báo nêu số bản (mục Đồng bộ và trang ngoại tuyến) tới khi bấm Đã hiểu. Giới hạn: trình duyệt xoá **cả** `localStorage` (người dùng xoá dữ liệu trang, Safari dọn sau 7 ngày không dùng với trang chưa cài) thì không còn gì để so, không cảnh báo được.

## Kịch bản
- S-PWA-01 (AT05): mất mạng, bấm Vào ca → bản ghi `pending`, giao diện "Đã lưu trên thiết bị"; có mạng → `confirmed`, server có đúng 1 sự kiện dù client gửi 2 lần do timeout.
- S-PWA-02 (AT12): người A đăng xuất, người B đăng nhập cùng trình duyệt → không thấy dữ liệu/hàng chờ của A.
- S-PWA-03: server trả 403 cho bản chờ (quyền bị thu hồi) → `rejected`, hiển thị lý do, không thử lại. Tài khoản bị vô hiệu hoặc đã tới ngày nghỉ việc → 401 cả lô: không ghi gì, bản chờ ở lại thiết bị tới khi đăng xuất xoá.
- S-PWA-04: manifest hợp lệ (Lighthouse installable), SW đăng ký thành công trên `/app`.
- S-PWA-05: mở app khi mất mạng → trang ngoại tuyến nhận Vào/Ra ca cho người đang đăng nhập, mở lại vẫn còn; có mạng → tự gửi, kể cả khi thiết bị vẫn báo có mạng suốt lúc máy chủ không với tới được, và khi URL có mã QR (`/app/cham-qr#qr=…`: trang tải lại, giữ nguyên mã). Đã đăng xuất (kể cả ở tab khác) → không nhận.
- S-PWA-06: báo tiến độ việc khi mất mạng → "đã lưu trên thiết bị", có mạng → tự gửi đúng một lần; việc đã bị đổi trong lúc đó → "Bị từ chối" kèm lý do, trạng thái mới giữ nguyên.
- S-PWA-07: đăng nhập với "thiết bị dùng chung" (tích cả khi trang chưa tải xong mã) → mất mạng bấm Vào ca: không có gì trên đĩa, giao diện nói chưa gửi; có mạng thì gửi; phiên hết hạn sau 30 phút không dùng, tối đa 8 giờ.
- S-PWA-08: IndexedDB bị trình duyệt thu hồi khi còn bản chờ → cảnh báo mất dữ liệu cục bộ chưa gửi (số bản lần cuối biết), tắt khi bấm Đã hiểu.
- S-PWA-09: bật thông báo đẩy ở trang cài đặt → chỉ xin quyền sau khi bấm; tải lại vẫn bật; tắt thì máy chủ xoá đăng ký; người dùng chặn quyền → nêu cách mở lại.
- S-PWA-10: nhập dở đơn rồi tải lại trang → các ô được điền lại, trừ lý do nghỉ và ô đồng ý; gửi xong, đăng xuất, người khác đăng nhập, hoặc mở lại ứng dụng (cả trang đăng nhập) sau 72 giờ → nháp không còn trên máy; thiết bị dùng chung → không lưu nháp.
- S-PWA-11: máy chủ đã ghi đơn mà phản hồi mất hoặc về sau khi rời trang → gửi lại từ nháp vẫn một đơn; form đang mở tự trống và báo đã gửi; lý do nghỉ gõ lại khác → nhắc xem đơn của tôi, chưa tạo đơn thứ hai.
- Ca biên: quota đầy → lỗi rõ ràng, không im lặng.

## Tiêu chí chấp nhận

Mỗi tiêu chí `AC-<MIỀN>-NN` ánh xạ 1-1 tới một kịch bản `S-*` ở mục Kịch bản; test mang mã `S-*` trong `tests/` hoặc `e2e/` (script `npm run -s check:docs` đối chiếu AC → S-ID → test, WF-SDD-003). Loại: chuẩn · lỗi (ca lỗi) · biên.

| ID | Loại | Tiêu chí (Given/When/Then) | Kịch bản (S-ID) |
|---|---|---|---|
| AC-PWA-01 | chuẩn | Given mất mạng, When bấm Vào ca, Then bản ghi `pending` hiển thị "Đã lưu trên thiết bị"; có mạng Then `confirmed`, server đúng 1 sự kiện dù client gửi 2 lần | S-PWA-01 |
| AC-PWA-02 | lỗi | Given người A đăng xuất, người B đăng nhập cùng trình duyệt, Then B không thấy dữ liệu/hàng chờ của A | S-PWA-02 |
| AC-PWA-03 | lỗi | Given server trả 403 cho bản chờ (quyền bị thu hồi), Then `rejected`, hiển thị lý do, không thử lại | S-PWA-03 |
| AC-PWA-04 | chuẩn | Given manifest và service worker, Then manifest hợp lệ (installable), SW phạm vi `/app/` | S-PWA-04 |
| AC-PWA-05 | chuẩn | Given đã đăng nhập, mất mạng rồi mở app, When bấm Vào ca ở trang ngoại tuyến, Then bản ghi vào hàng chờ của đúng người đó và tự gửi khi có mạng; đã đăng xuất Then không nhận chấm công | S-PWA-05 |
| AC-PWA-06 | lỗi | Given thao tác việc đang chờ gửi, When người khác đổi việc trước, Then bản chờ `rejected` kèm lý do, không ghi đè; không ai đổi Then chuyển đúng một lần | S-PWA-06 |
| AC-PWA-07 | chuẩn | Given đăng nhập chọn thiết bị dùng chung, Then không ghi hàng chờ xuống đĩa, phiên trượt 30 phút, tuyệt đối 8 giờ | S-PWA-07 |
| AC-PWA-08 | biên | Given còn bản chờ, When trình duyệt thu hồi IndexedDB, Then cảnh báo số bản đã mất tới khi người dùng xác nhận đã đọc | S-PWA-08 |
| AC-PWA-09 | chuẩn | Given máy chủ có khoá VAPID và không phải máy dùng chung, When bấm bật, Then trình duyệt đăng ký được lưu theo phiên; đăng xuất Then đăng ký mất | S-PWA-09 |
| AC-PWA-10 | chuẩn | Given đang nhập dở đơn, When tải lại trang, Then ô được điền lại trừ lý do nghỉ và ô đồng ý; gửi xong, đăng xuất hoặc đổi người Then nháp bị xoá; thiết bị dùng chung Then không lưu | S-PWA-10 |
| AC-PWA-11 | lỗi | Given máy chủ đã ghi đơn mà trình duyệt chưa nhận phản hồi, When tải lại trang và gửi từ nháp, Then vẫn đúng một đơn | S-PWA-11 |

## Ca biên

Nhóm theo PM-SPEC-003 (8 nhóm). "Phủ bởi" nêu test đã có; "chưa có test" là nợ ghi rõ, không phải đã phủ.

| Nhóm | Ca biên | Hành vi mong đợi | Phủ bởi |
|---|---|---|---|
| Rỗng/null | lô đồng bộ rỗng hoặc sai kiểu; đăng xuất khi không còn bản chờ | 400; thoát ngay không hộp thoại | `tests/http/sync.test.ts`, `tests/unit/device-data.test.ts` |
| Cực đại | lô quá 50 bản; IndexedDB đầy quota | 400, chia lô 50; quota đầy: lỗi rõ ràng, không im lặng | `tests/http/sync.test.ts`, `tests/unit/offline-queue.test.ts`; quota đầy: chưa có test |
| Trùng lặp/idempotency | client gửi lại do timeout; gửi lại đơn từ nháp | `id` = `Idempotency-Key`, server đúng 1 sự kiện; khoá đi cùng nháp, đúng 1 đơn | S-PWA-01, S-PWA-11 |
| Song song | hai lần đồng bộ cùng lúc cùng `id`; thao tác việc trùng khoá đang chạy | server vẫn một sự kiện (khoá `idempotency_key`); 409 kèm `Retry-After` → thử lại, không từ chối | `tests/http/attendance-events.test.ts`, `tests/unit/offline-queue.test.ts` |
| Mất mạng giữa chừng | mất phản hồi sau khi server đã ghi; nâng cấp SW giữa lúc còn bản chờ | gửi lại cùng id → `confirmed`; hàng chờ còn nguyên | S-PWA-01, `tests/unit/manifest.test.ts` |
| Thời gian/múi giờ | bản chờ quá 72 giờ; phiên hết hạn khi đồng bộ | `needs_review`; 401 cả lô, client giữ `pending` | `tests/http/sync.test.ts` |
| Quyền | quyền bị thu hồi khi bản đang chờ | 403 → `rejected` | S-PWA-03 |
| Tiền/đơn vị | không áp dụng: việc liên quan tiền không cho ngoại tuyến (P0 không xử lý tiền) | — | — |

## Câu hỏi mở

- Dịch vụ Web Push — Đã quyết: D-005 (VAPID tự host).
- Chạy trên thiết bị thật (AT13, Q02) cần người; ngoài phạm vi spec này.
