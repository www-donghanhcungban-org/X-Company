---
title: RUNBOOK — X-Company
updated: 2026-12-23
owner: www-donghanhcungban-org
last_drilled: chưa diễn tập
status: nháp — chưa có môi trường production thật; lệnh PM2/psql là mẫu chưa chạy trên hạ tầng thật
---

# RUNBOOK — X-Company · cập nhật 2026-12-23 · chủ: www-donghanhcungban-org

> Luật: mọi bước là lệnh chép-chạy được; **không ghi giá trị bí mật** (chỉ ghi nơi lấy). Chỗ cần người điền: `<chủ dự án điền>`.
> `last_drilled: chưa diễn tập` — chưa có bước nào ở đây đã chạy trên production; diễn tập đầu tiên do người **không phải tác giả** thực hiện (OPS-DR-008), ghi tên và ngày vào bảng cuối tài liệu. Quá 6 tháng kể từ `last_drilled` thì `npm run -s check:docs` cảnh báo/đỏ.
> Việc xảy ra sự cố: [INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md). Khôi phục: [runbooks/restore-db.md](runbooks/restore-db.md), [runbooks/restore-files.md](runbooks/restore-files.md). Rò rỉ dữ liệu cá nhân: [runbooks/data-breach.md](runbooks/data-breach.md).

## 0. Thông tin nhanh
| Mục | Giá trị |
|---|---|
| Môi trường | dev: máy cá nhân (`npm run dev`) · staging: `<chủ dự án điền>` · production: `<chủ dự án điền>` (tự host, PM2 — ADR-0001) |
| Repo / nhánh phát hành | <https://github.com/www-donghanhcungban-org/X-Company> · `main` (squash merge, ruleset ở `.github/rulesets/main.json`) |
| Hạ tầng | máy chủ/nhà cung cấp: `<chủ dự án điền>` · IaC: chưa có |
| Dashboard / log / trace | log JSON một dòng ra stdout (`lib/nen/log.ts`, xem bằng `pm2 logs`), có `request_id`/`trace_id` · metric Prometheus ở `GET /api/metrics` (cần `METRICS_TOKEN`) · dashboard và nơi gom log/trace tập trung: chưa có |
| Kho bí mật | `<chủ dự án điền: tên kho/đường dẫn>` — KHÔNG ghi giá trị ở đây; biến môi trường mẫu ở `.env.example` |
| Trang trạng thái / kênh người dùng | `<chủ dự án điền>` |
| Người trực | `<chủ dự án điền: tên, kênh liên lạc>` — mặc định chủ dự án (@www-donghanhcungban-org) |

Biến môi trường mà mã đọc (tên thật trong mã; giá trị không ghi ở đây): `DATABASE_URL` (ứng dụng, role không phải owner) · `MIGRATE_DATABASE_URL` (chỉ migration, role owner) ·
`SESSION_SECRET` (≥ 32 byte) · `QR_SIGNING_KEYS` (`kid1:khoá1,kid2:khoá2`; kid đầu dùng để ký) · `APP_ORIGIN` (production **phải `https://`**; `http` chỉ nhận cho localhost/127.0.0.1/[::1] của harness) · `TRUST_PROXY` hoặc `TRUST_PROXY_HOPS` (production **bắt buộc khai một trong hai**, `0` = không có proxy; thiếu thì khởi động thất bại) ·
`SITE_COMPANY_ID` · `FILE_STORAGE_DIR` · `DB_POOL_MAX` · `NEXT_TELEMETRY_DISABLED=1` · `METRICS_TOKEN` (tuỳ chọn, bí mật, ≥ 16 byte; đặt thì `GET /api/metrics` với `Authorization: Bearer …` trả metric Prometheus, không đặt thì 404 — chỉ mở cho Prometheus nội bộ).

## 1. Lệnh vận hành (mẫu — chưa chạy trên production)

### Kiểm tra sức khoẻ
```bash
curl -fsS "$APP_ORIGIN/api/healthz"    # 200 {"status":"ok"} = tiến trình web sống (không chạm DB)
curl -fsS "$APP_ORIGIN/api/readyz"     # 200 = DB trả lời; 503 `db_unavailable` (DB lỗi/quá 2 s) hoặc `shutting_down`
pm2 status                             # x-company (web) VÀ x-company-worker đều `online`
psql "$DATABASE_URL" -c 'select 1'                                    # DB nhận kết nối bằng role ứng dụng
```

### Deploy (một bản phát hành = một SHA/tag đã qua CI trên `main`)
```bash
set -euo pipefail
cd /srv/x-company                      # <chủ dự án điền: thư mục cài>
git fetch --tags origin && git checkout <SHA-hoặc-tag>
npm ci --include=dev                   # build, migrate và worker cần gói dev (typescript, tsx); npm bỏ gói dev khi NODE_ENV=production
npm run build
MIGRATE_DATABASE_URL="<lấy từ kho bí mật>" npm run db:migrate   # migration append-only; xem mục Rollback về dữ liệu
# LẦN ĐẦU: làm mục "Lần cài đầu tiên" bên dưới trước khi khởi động tiến trình.
# Worker TRƯỚC, web SAU: worker mới xử lý được mọi loại việc cũ, còn worker cũ đẩy thẳng vào `dead` loại việc nó chưa biết.
pm2 reload x-company-worker || pm2 start npm --name x-company-worker -- run worker   # worker: outbox, thông báo trong ứng dụng, xoá blob
pm2 reload x-company || pm2 start npm --name x-company -- run start                  # web
curl -fsS --retry 10 --retry-delay 2 --retry-all-errors "$APP_ORIGIN/api/readyz"   # chờ web khởi động xong
psql "$DATABASE_URL" -c "select topic, count(*) from outbox_event where status = 'dead' and last_error like 'không có handler%' group by 1"   # phải rỗng; có hàng → redrive theo mục DLQ
```
Web và worker chạy cùng một bản mã, cùng biến môi trường (`DATABASE_URL`, `FILE_STORAGE`/`S3_*`, khoá mã hoá). Thiếu worker thì web vẫn chạy nhưng `outbox_event` tồn ở `pending`: không có thông báo trong ứng dụng, blob đã yêu cầu xoá không bị xoá.

Trước deploy: CI `quality` xanh trên SHA; `docs/ops/RPO-RTO.md` có bản sao lưu mới nhất; migration mới đã đọc kỹ (không phá vỡ, có đường lùi).

Lần deploy có migration 0056: **sau khi web đã lên bản mới**, chạy lại câu `UPDATE leave_request …` trong `migrations/0056_approval_followup.sql` bằng `psql "$DATABASE_URL"`. Từ lúc migrate tới lúc đổi web, bản cũ vẫn huỷ đơn nghỉ đã duyệt mà không ghi người và lúc huỷ; câu này lấy lại từ `audit_event`, chạy nhiều lần vẫn ra một kết quả.

Nếu `db:migrate` dừng giữa 0056 và 0057 (thường do `lock_timeout` 5 giây): bản web cũ vẫn chạy được, chạy lại `npm run db:migrate` là chỉ áp 0057. Chưa có 0057 thì **không** reload hay restart web và worker: mã mới đã build tại chỗ nên tiến trình khởi động lại sẽ chạy mã mới trên schema thiếu.

### Tag bản phát hành
**Hiện chưa có cách tạo tag có chú thích cho bản kế tiếp, kể cả bằng tay.** release-please chạy ngay khi Release PR được merge vào `main` và tự gắn **tag nhẹ** (`git cat-file -t v0.3.0` in `commit`); trước lúc merge thì commit phát hành chưa tồn tại trên `main`. Muốn có tag có chú thích phải nối `scripts/release-tag.mjs` vào `.github/workflows/release.yml`, chạy trước bước release-please; việc này chưa làm.

Tới khi đó script chỉ dùng để kiểm:
```bash
git fetch --tags origin                                   # kho shallow: chạy thêm `git fetch --unshallow`, script từ chối kho thiếu lịch sử
node scripts/release-tag.mjs --ref origin/main            # chỉ kiểm: phiên bản, CHANGELOG, commit đã ở main, tag đã công bố chưa
node scripts/release-tag.mjs --check <tag>                # đúng tag có chú thích, đúng commit phát hành, giống tag trên origin
```
`--check` báo đỏ với v0.2.0, v0.2.1, v0.3.0 vì đó là tag nhẹ. Giữ nguyên chúng: không dời, không xoá tag đã công bố.

### Lần cài đầu tiên — quản trị viên đầu tiên (`admin:create`)
Không có tài khoản hay mật khẩu mặc định. Chạy **một lần**, sau `db:migrate` và trước khi khởi động web:
```bash
export DATABASE_URL="<lấy từ kho bí mật>"      # role ứng dụng
ADMIN_EMAIL="<email>" ADMIN_NAME="<họ tên>" COMPANY_NAME="<tên công ty>" npm run admin:create
# mật khẩu nhập ở dấu nhắc (ẩn). In "Đã tạo quản trị viên … (user <uuid>, công ty <uuid>)".
```
- Đặt `SITE_COMPANY_ID=<uuid công ty vừa in>` trong môi trường của web: thiếu thì trang công khai và biểu mẫu liên hệ/ứng tuyển lỗi.
- Lệnh tạo công ty nếu CSDL chưa có, cấp vai trò `sysadmin` phạm vi công ty và ghi audit `admin.bootstrap`. Exit 1 và không ghi gì khi đã có `sysadmin` còn hiệu lực (`ADMIN_EXISTS`), mật khẩu yếu, hoặc có nhiều công ty mà thiếu `COMPANY_ID`; exit 2 khi thiếu `ADMIN_EMAIL`/`ADMIN_NAME`.
- Quản trị viên mất thiết bị xác thực hai bước: `npm run mfa:reset` (cách dùng ở đầu `scripts/mfa-reset.ts`).

### Nhập dữ liệu ban đầu từ CSV
Sau khi có chi nhánh, phòng ban và tài khoản HR. Nhập theo thứ tự `employee`, `assignment`, `leave_balance` (người chạy là HR), `project`, `task` (người chạy là quản lý dự án). Cột và quy ước ở đầu `scripts/import-initial.ts`; cần cùng biến môi trường với web.
```bash
node --import tsx scripts/import-initial.ts --kind employee --file nhan-vien.csv --batch nv-2026-01 --actor "<email HR>"           # chạy thử, không ghi
node --import tsx scripts/import-initial.ts --kind employee --file nhan-vien.csv --batch nv-2026-01 --actor "<email HR>" --apply   # ghi thật
```
- Một dòng lỗi thì cả lô không ghi gì (exit 1, nêu số dòng và cột). Sửa tệp rồi chạy lại cùng mã lô.
- Chạy lại lô đã ghi: không làm gì. Dòng đã có (theo mã nhân viên, mã dự án, tên việc trong dự án…) được bỏ qua, **không** cập nhật.
- Mỗi lô tối đa 2.000 dòng và giữ khoá ghi nhật ký của công ty tới khi xong, **kể cả chạy thử**: mọi thao tác ghi khác (chấm công, đăng nhập, duyệt đơn…) phải chờ. Chạy cả hai lệnh ngoài giờ làm việc.
- Lệnh không tạo tài khoản đăng nhập. Tệp CSV có dữ liệu cá nhân: để ở máy chủ trong thư mục chỉ người chạy đọc được, xoá sau khi nhập xong.

### Rollback (mã) — mục tiêu ≤ 5 phút, **chưa diễn tập**
```bash
# Đọc "Lùi về bản trước migration …" bên dưới TRƯỚC: có việc phải làm khi bản mới còn chạy.
git checkout <SHA-bản-trước>
npm ci --include=dev && npm run build
pm2 reload x-company                   # web lùi TRƯỚC (ngược với Deploy): từ đây web không sinh thêm loại việc mới
curl -fsS --retry 10 --retry-delay 2 --retry-all-errors "$APP_ORIGIN/api/readyz"   # chờ web khởi động xong
# Chờ worker MỚI (tiến trình đang chạy còn mã mới) xử lý hết việc, tối đa 5 phút. Đừng khởi động lại worker trong lúc chờ.
# Không chờ bản gộp email/push: chúng có thể nằm chờ tới 07:00 hoặc tới khi kênh có khoá.
for i in $(seq 60); do
  n="$(psql "$DATABASE_URL" -Atc "select count(*) from outbox_event where status in ('pending','processing') and topic not like 'notify.digest_%'")"
  [ "$n" = 0 ] && break
  sleep 5
done
psql "$DATABASE_URL" -c "select topic, status, count(*), max(attempts), min(next_attempt_at) from outbox_event where status in ('pending','processing') group by 1, 2"
if [ "$n" = 0 ]; then
  # Worker mới tự quét đơn chờ duyệt, việc tới hạn và gom bản gộp MỖI PHÚT nên phải dừng hẳn, đóng phần nó vừa sinh ra, rồi mới chạy bản cũ.
  # Lùi về bản đã có migration 0055 thì bỏ câu update.
  pm2 stop x-company-worker
  psql "$DATABASE_URL" -c "update outbox_event set status = 'done', processed_at = now(), locked_until = null where status in ('pending','processing') and (topic like 'notify.digest_%' or topic like 'approval.%' or topic in ('task.due_soon','task.overdue'))"
  pm2 restart x-company-worker
else echo "CÒN VIỆC trong outbox: chưa lùi worker, đọc đoạn dưới"; fi
```
Bảng còn hàng của loại việc bản cũ không biết thì sửa nguyên nhân (kho tệp, kênh gửi) hoặc chờ thêm; lùi worker lúc đó là đẩy chúng vào `dead`.
Chỉ còn loại việc bản cũ đã biết thì chạy tay ba lệnh trong nhánh `if` (dừng, đóng, chạy lại), worker cũ xử lý tiếp.
Câu `update` không làm mất thông báo trong ứng dụng đã có; phần bị đóng là email/push chưa gửi và lời báo của lượt quét cuối (đơn vẫn nằm trong hộp duyệt).

**Trong lúc build tại chỗ, người đang mở trang bị ảnh hưởng.** `npm run build` thay thư mục `.next` mà web đang chạy phục vụ, nên tệp JavaScript của trang đã mở có thể trả lỗi cho tới khi web khởi động lại; thời gian lỗi **chưa đo**. Mục Deploy ở trên cũng build tại chỗ nên có cùng rủi ro. Làm ngoài giờ cao điểm và chạy `pm2 reload` ngay khi build xong.

**Lùi về v0.3.0 là chạy lại Next.js 16.4.2**, bản có 7 lỗ hổng mức trung bình đã công bố (`npm audit --omit=dev`, 2026-12-24; bản hiện hành không có). Chỉ ở bản đó tới khi sửa xong lỗi, rồi lên lại.

Rollback **mã** không lùi **dữ liệu**: migration đã áp là append-only (runner so checksum, không sửa tệp đã áp). Vì vậy migration viết theo kiểu mở rộng
trước/thu hẹp sau (thêm cột nullable, chưa xoá cột cũ) để bản mã cũ vẫn chạy được; muốn lùi dữ liệu thật sự thì viết migration mới hoặc khôi phục từ sao lưu
([restore-db.md](runbooks/restore-db.md)) — thao tác này theo mục "Trước khi chạy lệnh lên dữ liệu" của [INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md).

**Lùi về bản có `scripts/backup.sh` cũ (≤ v0.3.0, AUD-DATA-011):** bản đó đặt tên bản sao lưu bằng `date …%3NZ`; trên máy dùng
coreutils viết lại bằng Rust (uutils — mặc định từ Ubuntu 26.04) tên không tăng đơn điệu và bước giữ `BACKUP_KEEP` bản có thể xoá
nhầm bản mới nhất. Kiểm trước khi lùi: `date --version | head -1` — nếu không phải GNU coreutils thì giữ `scripts/backup.sh` của bản
hiện hành (chỉ là script vận hành, không phụ thuộc schema; có `EPOCHREALTIME`) cho cron sao lưu, hoặc đặt `BACKUP_KEEP` đủ lớn tới khi
lên lại bản mới.

**Lùi về bản trước migration 0036–0055 (≤ v0.3.0):** schema tương thích nhưng bản cũ hiểu dữ liệu khác. Trước khi lùi:
1. Yêu cầu rút đồng ý theo mục đích: bản cũ bỏ qua `purposes` và sẽ rút MỌI đồng ý, dừng cả hồ sơ. HR hoàn tất hoặc từ chối hết các yêu cầu
   này trước: `select id from data_subject_request where purposes is not null and closed_at is null`.
2. Trang website xuất bản lại sau khi gỡ: bản cũ coi `archived_at` là cờ ẩn nên trang đang hiện thành 404. Bỏ mốc gỡ của các trang đó:
   `update cms_page p set archived_at = null where archived_at is not null and exists (select 1 from cms_revision r where r.page_id = p.id and r.status = 'published' and r.publish_at > p.archived_at and r.publish_at <= now())`.
   Trang chỉ có bản hẹn giờ ở tương lai thì giữ nguyên mốc (bỏ mốc sẽ làm nội dung đã gỡ hiện lại); bản hẹn đó không tự lên khi đang chạy bản cũ.
3. Mật khẩu tạm (0040): bản cũ không đọc `must_change_password` và không có trang đổi mật khẩu, nên mật khẩu tạm mà HR còn biết sẽ mở được mọi trang.
   `select id, email from app_user where must_change_password and disabled_at is null`: chờ từng người đổi mật khẩu, hoặc vô hiệu tài khoản ở
   trang Quản lý → Tài khoản. **Chạy lại câu này sau khi web đã lùi** (tài khoản có thể vừa được tạo); còn hàng thì chép danh sách id vào biên bản rồi khoá:
   `with u as (update app_user set disabled_at = now(), auth_version = auth_version + 1 where must_change_password and disabled_at is null returning id) delete from session where user_id in (select id from u)`.
4. Outbox: bản cũ không biết `request.approved`, `request.rejected`, `request.cancelled`, `inquiry.received`, `files.blob_delete`, `approval.*`, `task.due_soon`, `task.overdue`, `notify.digest_*`. Lùi worker khi còn những việc này
   thì người lao động mất thông báo duyệt đơn, liên hệ chưa có người phụ trách không được báo, và **tệp của người đã yêu cầu xoá còn nằm trong kho**.
   Làm đúng thứ tự ở khối lệnh Rollback: web, chờ hết việc, dừng worker mới, đóng việc do worker tự quét, rồi chạy worker cũ.
5. Nghỉ việc (0049): bản cũ không chặn đăng nhập theo ngày nghỉ việc và worker cũ không đóng tài khoản khi tới ngày. **Sau khi web và worker đã lùi**, khoá
   mọi người đã tới ngày: `with u as (update app_user a set disabled_at = now(), auth_version = auth_version + 1 from employee e where e.id = a.employee_id and e.terminated_on <= (now() at time zone 'Asia/Ho_Chi_Minh')::date and a.disabled_at is null returning a.id) delete from session where user_id in (select id from u)`.
   Còn người có `terminated_on` ở tương lai thì chạy lại câu này mỗi ngày tới khi lên lại bản mới.

Hệ quả khi đang chạy bản cũ (không phải làm gì, cần báo người dùng):
- Chấm công: thiết bị gửi lại một lần chấm mà bản mới đã ghi sẽ nhận 409 và hiện "Bị từ chối"; sự kiện gốc vẫn còn trên máy chủ, không cần nhập lại.
- Loại nghỉ đã ngừng dùng (0041) hiện lại trong danh sách chọn khi gửi đơn.
- Chính sách "cần bằng chứng vị trí" (0043) coi như tắt: lần chấm không có mã QR và toạ độ được nhận thẳng, không vào diện cần xác minh.
- Thông báo kết quả duyệt đơn và giờ dự án (0042, 0046) hiện câu chung, không có liên kết.
- Đăng ký thông báo đẩy và email bản gộp (0055) nằm yên, không gửi; thông báo dẫn tới dự án hiện câu chung.
- Checklist của công việc (0050) không hiện; dữ liệu còn nguyên và hiện lại khi lên bản mới.
- Đơn công tác, làm từ xa và bình luận trên đơn (0052) không hiện; lần chấm trong những ngày đó lại vào diện cần xác minh vì khác địa điểm.
- Kỳ công (0053): chuyển bước và khoá không đòi quản lý xác nhận, lịch nghỉ lễ không có tác dụng. Đừng khoá kỳ khi đang chạy bản cũ.
- Chi nhánh, phòng ban đã ngừng dùng (0054) hiện lại trong ô chọn; ảnh của trang công khai trả 404.
- 0044, 0045, 0047 và 0051 không cần xử lý: bản cũ không đọc cột phiên bản của dự án, mốc; 0045 và 0047 chỉ đổi chú thích cột, 0051 chỉ thêm index.

Khi **lên lại** bản mới:
- Mở lại các tài khoản đã khoá ở bước 3 (`update app_user set disabled_at = null where id in (…)`); cờ còn nguyên nên họ vẫn bị buộc đổi mật khẩu.
- Redrive hàng `dead` của các loại việc ở bước 4: `select id, topic from outbox_event where status = 'dead' and last_error like 'không có handler%'` rồi làm theo mục DLQ.
- Chạy lại câu `UPDATE` trong `migrations/0039_cms_unschedule_archived.sql` (migration không tự chạy lần hai): bản cũ lưu trữ
  trang mà không huỷ bản hẹn giờ, nội dung đã gỡ sẽ tự hiện khi tới hạn.
- Chạy lại câu `UPDATE leave_request …` trong `migrations/0056_approval_followup.sql`: bản cũ huỷ đơn nghỉ đã duyệt mà không ghi người và
  lúc huỷ, trang Đơn đã xử lý để trống hai chỗ đó. Câu này lấy lại từ `audit_event`, chạy nhiều lần vẫn ra một kết quả.

### Chẩn đoán
```bash
pm2 logs x-company --lines 200 --nostream     # log JSON của web; bí mật và email che theo tên trường và theo mẫu; SĐT, toạ độ chỉ che theo tên trường (nằm trong chuỗi tự do thì còn nguyên); họ tên không che → coi log là dữ liệu hạn chế
pm2 logs x-company-worker --lines 200 --nostream   # log worker (`[worker] …`)
pm2 describe x-company                         # số lần khởi động lại, bộ nhớ (tương tự x-company-worker)
npm run audit:verify                           # cần DATABASE_URL; exit 1 và in id hàng đầu tiên sai nếu chuỗi audit bị sửa (S-ID-08)
psql "$DATABASE_URL" -c "select count(*) filter (where processed_at is null) as chua_xu_ly, max(attempts) from outbox_event"
psql "$DATABASE_URL" -c "select count(*) from session where absolute_expires_at > now()"   # phiên còn hiệu lực
```

### DLQ / redrive
Worker (`npm run worker`, tiến trình pm2 `x-company-worker` — khởi động ở mục Deploy; nhiều bản cùng chạy được — `SKIP LOCKED`) thử tối đa `WORKER_MAX_ATTEMPTS` (mặc định 5) lần với backoff mũ có jitter (10 s → trần 15 phút).
Việc vào DLQ = `outbox_event.status = 'dead'` (giữ nguyên `payload`, `last_error`, `attempts`, `dead_at`) khi: hết lần thử · payload sai schema · không có handler cho topic · lỗi vĩnh viễn. Kênh tắt **không** vào DLQ (giữ `pending`).
Topic `files.blob_delete` (T-125): blob của chủ thể đã yêu cầu xoá, xoá ở kho tệp SAU commit (payload chỉ `{"storageKey": "xx/<40 hex>"}`). Hàng `dead` của topic này = **blob còn nằm trong kho** (đĩa/S3) dù hồ sơ đã ẩn danh — sửa kết nối/quyền kho rồi redrive (xoá lũy đẳng: blob đã mất vẫn `done`). Worker phải chạy cùng `FILE_STORAGE`/`S3_*` với web (`scripts/worker.ts` gọi `registerStorage()`), nếu không sẽ xoá nhầm kho. Kho S3 trả 404 mà không có mã `NoSuchKey` (proxy/endpoint sai) → coi là lỗi, thử lại rồi vào DLQ — không coi là đã xoá.
Chạy nhiều worker: mỗi lượt lấy việc có `lease_id` riêng; worker quá hạn thuê không ghi đè được kết quả của worker lấy lại việc (log `việc outbox đã mất quyền thuê`). Dòng này lặp lại nhiều nghĩa là kho tệp/kênh gửi đang chậm hơn thời gian thuê 60 s.
Cảnh báo: số hàng `dead` > 0 quá 15 phút (gauge `outbox_dead_total` ở `/api/metrics`; rule mẫu `XCOutboxDeadLetter` ở `ops/prometheus/alerts.yml`, chưa nối Prometheus thật — tạm nhìn tay bằng truy vấn dưới).
```bash
psql "$DATABASE_URL" -c "select id, topic, attempts, dead_at, left(last_error, 120) from outbox_event where status = 'dead' order by dead_at"
# Sửa nguyên nhân (mã/cấu hình/payload) TRƯỚC, rồi redrive: đưa về pending, attempts = 0. Xử lý lại vẫn được khử trùng bằng processed_message.
psql "$DATABASE_URL" -c "update outbox_event set status='pending', attempts=0, dead_at=NULL, next_attempt_at=now() where status='dead' and id in (<id>,<id>)"
```
Dead lâu hơn `RETENTION_OUTBOX_DONE_DAYS` vẫn **không** bị retention xoá (chỉ `done` bị xoá) — dọn tay sau khi điều tra: `delete from outbox_event where status='dead' and id = <id>`.

### Email và Web Push (D-005) — tắt cho tới khi đặt khoá
Chỉ worker gửi; web cần `VAPID_PUBLIC_KEY` và `VAPID_PRIVATE_KEY` để hiện nút bật ở `/app/cai-dat`. Đặt cùng giá trị cho cả hai rồi `pm2 reload`; log khởi động của worker
có dòng `kênh gửi ra ngoài` nêu kênh nào đang bật. Đặt một nửa cặp thì tiến trình không khởi động và nêu tên biến thiếu.
- `SMTP_URL`: `smtp://người-dùng:mật-khẩu@máy-chủ:587` (bắt buộc có STARTTLS) hoặc `smtps://…:465`; ký tự đặc biệt trong mật khẩu viết dạng `%40`. `SMTP_FROM`: chỉ địa chỉ.
- Sinh cặp VAPID một lần, cất vào kho bí mật (in ra dòng công khai rồi dòng riêng):
```bash
node -e 'const k=require("node:crypto").generateKeyPairSync("ec",{namedCurve:"P-256"}).privateKey.export({format:"jwk"});const b=s=>Buffer.from(s,"base64url");console.log(Buffer.concat([Buffer.from([4]),b(k.x),b(k.y)]).toString("base64url")+"\n"+k.d)'
```
- Đổi khoá VAPID: đăng ký cũ hết dùng được; dịch vụ push trả 403 thì worker tự xoá dần. Nên xoá ngay (`delete from push_subscription`) và báo nhân viên bật lại.
- Lần đầu bật kênh: mỗi người nhận một bản cho phần chưa đọc trong 3 ngày gần nhất. Lỗi tạm được thử lại khoảng 3 đến 6 giờ rồi mới vào DLQ với topic `notify.digest_mail`/`notify.digest_push`; `last_error` chỉ có mã trả lời.
- Lỗi của riêng một người không vào DLQ: hộp thư bị từ chối (audit `mail.reject`) thì ngừng gửi email cho người đó 7 ngày, đăng ký push bị từ chối thì bị xoá (audit `push.expire`).
  Sửa xong hộp thư thì cho gửi lại ngay: `update app_user set mail_rejected_at = null where id = '<uuid>'`.
- RCPT bị trả mã 5.7.x (vd "relay access denied") và push trả 401 là lỗi cấu hình phía mình (tài khoản SMTP, khoá VAPID, đồng hồ máy chủ): vào DLQ ngay, sửa rồi redrive.
- Worker phải ra được Internet cổng 443 (Web Push) và cổng SMTP. Endpoint phân giải ra địa chỉ nội bộ bị từ chối.

### Lưu giữ dữ liệu
Thời hạn là cấu hình (`.env`; mặc định thận trọng theo D-016 — số chính thức do HR/pháp chế chốt ở F02): `RETENTION_INQUIRY_DAYS` 730 · `RETENTION_APPLICATION_DAYS` 365 · `RETENTION_SESSION_DAYS` 30 (tính từ hết hạn tuyệt đối) · `RETENTION_LOGIN_ATTEMPT_DAYS` 90 · `RETENTION_OUTBOX_DONE_DAYS` 30 · `RETENTION_IDEMPOTENCY_HOURS` 24 · `RETENTION_GEO_DAYS` 90 (toạ độ GPS chấm công, xoá qua hàm `attendance_event_erase_geo` — migration 0029, D-056; audit `retention.geo_erase`) · `RETENTION_RUM_DAYS` 30 (mẫu `rum_sample`; job cũng xoá `public_rate_event` và `api_rate_window` quá 1 ngày — bảng đếm tần suất biểu mẫu/RUM và API theo người dùng, không còn tăng mãi) · `RETENTION_ERROR_DAYS` 30 (nhóm lỗi `error_group` không gặp lại, tính từ `last_seen_at`; T-122).
Liên hệ/ứng viên quá hạn được **ẩn danh** (tên, email, SĐT, nội dung, thư xin việc, `ip_hash`; giữ mã, trạng thái, thời điểm để thống kê; đặt `anonymized_at`) và ghi audit `retention.anonymize` (chỉ số đếm). Session hết hạn, `login_attempt`, outbox `done` cũ, `idempotency_record` cũ, `rum_sample` quá hạn, `public_rate_event` và `api_rate_window` quá 1 ngày bị **xoá** (audit `retention.purge`, chỉ số đếm).
Job lỗi (exit 1): mỗi nhóm lỗi có một dòng log `nhóm retention lỗi` (`group` = tên nhóm, kèm lỗi SQL gốc); dòng cuối `[retention] lỗi` kèm `report` — số đếm các nhóm khác đã chạy xong. Sửa nguyên nhân rồi chạy lại (idempotent).
Chạy theo lịch hằng ngày (đề xuất 03:00 UTC): `0 3 * * * cd /srv/x-company && npm run -s retention:run` (cron/systemd timer; chủ dự án điền). Tắt khẩn cấp: `RETENTION_ENABLED=false` (đường lùi D-016) — lệnh thoát 0 và không đụng dữ liệu; ẩn danh không hoàn tác được (khôi phục từ sao lưu).
Hồ sơ người đã nghỉ việc: xoá liên hệ sau `RETENTION_EMPLOYEE_TERMINATED_DAYS` 0 ngày, ẩn danh họ tên sau `RETENTION_TIMESHEET_YEARS` 10 năm. Ứng viên không trúng tuyển: ẩn danh sau `RETENTION_APPLICATION_DECIDED_DAYS` 30 ngày, hoặc `RETENTION_TALENT_POOL_DAYS` 365 ngày khi còn đồng ý vào kho nhân tài.
Chưa phủ: ảnh chấm công, tệp đính kèm hồ sơ ứng viên, log/sao lưu (chờ DPIA và pháp chế — kế hoạch §12).

### Dữ liệu staging/preview (WF-ENV-010)
- Staging, preview, e2e, DAST, đo tải **chỉ dùng dữ liệu tổng hợp** sinh bởi `scripts/seed-*.ts` (công ty, người dùng, ca, việc giả; email/URL ở tên miền dành riêng `.test`/`example.com`). **Không** khôi phục bản sao lưu production, không `pg_dump` production sang môi trường khác, không sao chép tệp tải lên của người dùng thật.
- Cần dữ liệu giống thật để tái hiện lỗi: dùng seed mới (thêm vào script seed qua PR), không dùng bản ghi thật. Nếu một ngày buộc phải dùng bản sao production, phải có quy trình ẩn danh hoá có kiểm (quét PII = 0) **được duyệt trước** (DPIA) — chưa có, nên hiện là cấm.
- Diễn tập khôi phục sao lưu thật chạy vào CSDL tạm trên **chính máy production** rồi xoá (`restore-drill.sh`), không chuyển sang staging.
- Kiểm máy: `npm run -s check:docs` đỏ khi một script seed import gói ngoài `node:fs`/`pg`, gọi mạng, đọc tệp khác `e2e/.seed.json`, đọc biến môi trường khác `DATABASE_URL`, hay chứa URL ngoài tên miền dành riêng (`scripts/lib/seed-policy.mjs`). Quét PII trên staging thật = 0: việc người khi có staging.

### Sao lưu và khôi phục thử cục bộ
Nhãn bằng chứng: **faithful-fixture** — chạy thật trên máy phát triển với PostgreSQL thật, KHÔNG phải production; chưa có sao lưu ngoài máy, khoá KMS, diễn tập trên production (xem [RPO-RTO.md](RPO-RTO.md) mục "Chưa chứng minh").
```bash
# Sao lưu (pg_dump -Fc + sha256 + manifest JSON). Biến: DATABASE_URL (bắt buộc), BACKUP_DIR (mặc định .data/backups),
# BACKUP_KEEP (mặc định 7 bản gần nhất), BACKUP_PASSPHRASE (≥ 16 ký tự → mã hoá AES-256), BACKUP_REQUIRE_ENCRYPTION=1 (thiếu khoá thì từ chối chạy).
npm run -s backup
# Diễn tập khôi phục vào CSDL tạm rồi đối chiếu (số dòng mọi bảng, đầu chuỗi audit, phiên bản migration, `audit:verify`);
# in JSON gồm rto_seconds (đo thật) và rpo_seconds (tuổi bản sao lưu). --compare-live: nêu bảng nào DB đang chạy lệch so với bản sao lưu.
npm run -s backup:drill -- --compare-live --report /tmp/drill.json
# exit 0 khớp · 1 lệch dữ liệu/chuỗi audit/vượt DRILL_RPO_SECONDS|DRILL_RTO_SECONDS · 2 cấu hình/khoá sai · 3 bản sao lưu hỏng (checksum)
```
Lịch: chạy `npm run -s backup` hằng ngày (cron/systemd timer — chưa cấu hình trên máy chủ thật; `<chủ dự án điền>`), ví dụ `15 2 * * * cd /srv/x-company && npm run -s backup && npm run -s backup:drill`. Cảnh báo `XCLocalBackupStale` bắn khi bản sao lưu hoàn chỉnh mới nhất cũ hơn 25 giờ.
**Bản "tương lai"** (đồng hồ máy từng chạy nhanh rồi lùi lại): `backup.sh` từ chối chạy (exit 1, nêu tên bản) và bộ cảnh báo bỏ qua bản có `created_at_utc` quá hiện tại 5 phút (log `mốc thời gian sao lưu nằm ở tương lai`), nên `XCLocalBackupStale` bắn đúng hạn. Xử lý: sửa đồng hồ (`timedatectl`), rồi dời bản đó ra khỏi `BACKUP_DIR` (không xoá — dữ liệu bên trong vẫn dùng được): `mkdir -p "$BACKUP_DIR/tuong-lai" && mv "$BACKUP_DIR"/<tên-bản>.* "$BACKUP_DIR/tuong-lai/"`, chạy lại `npm run -s backup`. `offsite-status.json`/`offsite-drill.json` có mốc tương lai: chạy lại `backup:offsite`/`backup:offsite:drill` để ghi mốc mới.
Khôi phục thật (không phải diễn tập): làm theo [runbooks/restore-db.md](runbooks/restore-db.md) mục A với tệp từ `BACKUP_DIR` (giải mã trước nếu là `.dump.enc`: `openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:BACKUP_PASSPHRASE -in <tệp>.dump.enc -out <tệp>.dump`; khoá nằm trong biến môi trường, KHÔNG dán lên dòng lệnh).
Mất khoá `BACKUP_PASSPHRASE` = mất mọi bản mã hoá đã tạo; hiện khoá chưa có bản sao/escrow ngoài máy (OPS-DR-004 còn mở).

### Sao lưu off-site (restic)
Nhãn bằng chứng: **faithful-fixture** — restic 0.19.1 THẬT (ghim sha256, `node scripts/tools/install-tool.mjs install restic`), kho ở thư mục khác trên CÙNG máy dev. Công cụ: [tools.md](tools.md). Quyết định: D-040.
```bash
export RESTIC_REPOSITORY=/mnt/o-khac/xc-kho        # hoặc sftp:user@host:/duong/dan · s3:https://host/bucket · rest:https://host/repo
export RESTIC_PASSWORD_FILE=/etc/xc/restic.pw      # mật khẩu kho do NGƯỜI giữ riêng (không phải máy chủ); hoặc RESTIC_PASSWORD / RESTIC_PASSWORD_COMMAND
npm run -s backup && npm run -s backup:offsite     # restic backup → restic check (+ --read-data-subset) → forget --prune → offsite-status.json
npm run -s backup:offsite:drill                    # restic check --read-data → restore → restore-drill.sh trên bản khôi phục → RTO off-site
```
- Chính sách giữ: `BACKUP_OFFSITE_KEEP_LAST|DAILY|WEEKLY|MONTHLY` (mặc định 7/7/4/6). `BACKUP_OFFSITE_CHECK_SUBSET` mặc định `10%` khi đẩy (nhanh), drill luôn đọc toàn bộ dữ liệu.
- Exit `backup-offsite.sh`: 0 xong · 1 lỗi/`restic check` đỏ · 2 cấu hình sai hoặc thiếu mật khẩu (không bao giờ hỏi tương tác). `restore-offsite-drill.sh`: 0 khớp · 1 lệch · 2 cấu hình · 3 kho hỏng/không mở được.
- URL kho KHÔNG được nhúng khoá/mật khẩu (script từ chối, exit 2); khoá S3/SFTP đi qua biến môi trường của nhà cung cấp hoặc ssh-agent. Log chỉ in URL đã che userinfo.
- Bảng 3-2-1 ở `BACKUP_DIR/offsite-status.json` (`three_two_one`): `meets_321` chỉ `true` khi đích là dịch vụ ngoài (sftp/s3/rest) VÀ ≥ 2 bản trên ≥ 2 hệ thống — đích đường dẫn cục bộ luôn `false`.
- Cảnh báo: `XCLocalOffsiteBackupStale` (25 giờ), `XCLocalOffsiteDrillStale` (31 ngày) đọc `offsite-status.json`/`offsite-drill.json` (chỉ ghi khi thành công).
- **Mất mật khẩu kho = mất mọi bản off-site** (restic không có cửa sau). Lưu mật khẩu kho ở nơi tách khỏi máy chủ (người giữ riêng, bản sao giấy/kho bí mật khác); `restic key add` thêm khoá thứ hai cho người thứ hai.
- Khôi phục thật: `restic restore latest --tag xc-db --target <thư mục>` rồi làm theo [runbooks/restore-db.md](runbooks/restore-db.md) với tệp khôi phục.
- Chưa chứng minh: đích thật khác nhà cung cấp/khu vực (3-2-1 thật), lịch tự động trên máy chủ thật (cron/timer `15 3 * * *`), quyền ghi-chỉ-thêm/immutable ở đích (OPS-DR-007: restic `--append-only` qua rest-server hoặc object lock S3), khoá kho do người giữ riêng.

### Sao lưu kho tệp S3 (`FILE_STORAGE=s3`, T-126)
Nhãn: **faithful-fixture** — S3 tự host `rclone serve s3` + restic THẬT, cùng máy dev (không phải nhà cung cấp production — D-005, D-073). Kho đĩa (`FILE_STORAGE=disk`) không đi đường này: [runbooks/restore-files.md](runbooks/restore-files.md) §A.
```bash
# chạy với CÙNG env của ứng dụng (FILE_STORAGE=s3, S3_*, DATA_ENCRYPTION_KEYS hoặc KMS_*) + RESTIC_REPOSITORY/RESTIC_PASSWORD_FILE như mục trên
npm run -s backup:files          # ListObjectsV2 → chụp bản MÃ mọi đối tượng + files-manifest.json (giải mã thử từng tệp) → restic backup --tag xc-files → check → forget
npm run -s backup:files:drill    # restic check --read-data → restore bản chụp mới nhất vào thư mục tạm → đọc lại qua objectStorage.get, sha256 bản rõ khớp manifest
```
- Exit `backup-files.sh`: 0 xong · 1 lỗi (đối tượng lạ/không giải mã được, S3 lỗi, restic lỗi/check đỏ) · 2 cấu hình (FILE_STORAGE khác s3, thiếu mật khẩu kho/công cụ). `restore-files-drill.sh`: 0 khớp · 1 lệch/không đọc được · 2 cấu hình · 3 kho hỏng/không mở/không có bản `xc-files`.
- **Đối tượng lạ** (khoá không dạng `xx/<40 hex>` hoặc thiếu đầu mã hoá `XCFILE`) → sao lưu DỪNG, nêu khoá; không âm thầm bỏ qua. Chuyển đối tượng đó ra bucket khác rồi chạy lại.
- Trạng thái: `BACKUP_DIR/files-offsite-status.json` (khi đẩy xong), `files-offsite-drill.json` (khi diễn tập đạt). Giữ: `BACKUP_FILES_KEEP_LAST|DAILY|WEEKLY|MONTHLY` (mặc định 7/7/4/6), nhóm riêng với `xc-db`.
- Bản chụp chỉ chứa bản mã — đọc lại cần khoá chủ (env/KMS) **của thời điểm chụp**: sau xoay khoá, GIỮ khoá cũ (tách khỏi cấu hình đang chạy, trong kho bí mật) cho tới khi mọi bản chụp/bản CSDL cũ hơn lần xoay hết hạn giữ; gỡ khoá cũ khỏi kho bí mật trước đó = bản sao lưu cũ không đọc được.
- **Quyền khoá S3**: ứng dụng (web + worker) chỉ cần `GetObject`/`PutObject`/`DeleteObject` trên `<bucket>/*`. Khoá VẬN HÀNH (`backup:files`, `crypto:rotate`, `files-s3.ts restore`) cần thêm `ListBucket` trên chính bucket (không phải `/*`) để liệt kê đối tượng (ListObjectsV2) — thiếu thì lệnh dừng với `ListObjectsV2 thất bại (HTTP 403, AccessDenied)`. Dùng khoá riêng cho vận hành, không cấp thêm quyền cho khoá của ứng dụng. Thiếu `ListBucket` còn làm AWS S3 trả 403 thay vì 404 cho đối tượng không tồn tại (tải tệp đã mất báo lỗi quyền).
- Khôi phục thật: [runbooks/restore-files.md](runbooks/restore-files.md) §B (S3). Chưa chứng minh: nhà cung cấp S3 thật, lịch tự động, cảnh báo riêng cho tuổi `files-offsite-status.json` (chưa có luật trong `alerts.json`).

### Vận hành KMS (OpenBao Transit) — khi `KMS_PROVIDER=transit`
Nhãn: **faithful-fixture** (OpenBao 2.7.1 thật cục bộ qua `scripts/kms-dev.sh`; KHÔNG HSM, KHÔNG hạ tầng thật). Cấu hình mẫu production: [kms-deploy.md](kms-deploy.md); thiết kế: [../security/encryption-at-rest.md](../security/encryption-at-rest.md).
- **Mở niêm phong (unseal)**: sau mỗi lần khởi động/khởi động lại, OpenBao ở trạng thái niêm phong → ứng dụng ghi/đọc dữ liệu mã hoá đều lỗi `KMS_UNAVAILABLE` (fail-closed, KHÔNG rơi về khoá env). Mở bằng ngưỡng khoá chia (`bao operator unseal` — nhập từng phần, mỗi người một phần; khoá KHÔNG dán lên dòng lệnh dùng chung). Dev: `scripts/kms-dev.sh unseal`.
- **Sao lưu khoá**: (1) các phần khoá unseal + root token ban đầu: chia cho ≥ 3 người giữ riêng, ngưỡng ≥ 2; (2) dữ liệu OpenBao (raft snapshot: `bao operator raft snapshot save` — chứa khoá chủ đã mã hoá bởi barrier, vô dụng nếu thiếu khoá unseal) sao lưu CÙNG cách với CSDL nhưng tách khỏi nơi giữ khoá unseal. Thiếu một trong hai = không khôi phục được.
- **Mất khoá/mất KMS**: dữ liệu mã hoá bằng khoá chủ đó KHÔNG đọc được (kể cả từ sao lưu CSDL). Quy trình: (a) dừng ghi (ứng dụng đã tự lỗi); (b) khôi phục raft snapshot + unseal; (c) nếu không còn snapshot/khoá unseal → dữ liệu cột mã hoá coi như mất (crypto-shredding ngoài ý muốn): khôi phục từ nguồn gốc khác (người dùng nhập lại), ghi sự cố theo [INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md). Phong bì v1 (khoá env) cũ không bị ảnh hưởng nếu còn `DATA_ENCRYPTION_KEYS`.
- **Xoay khoá chủ**: `KMS_TRANSIT_TOKEN="$(cat ops.token)" npm run -s crypto:rotate -- --kms-rotate` (token vận hành có quyền rotate; token ứng dụng KHÔNG có). Việc: `rotate` tạo phiên bản mới → `rewrap` mọi DEK cũ (không đọc dữ liệu rõ) → `stale` phải 0 → mới được đặt `min_decryption_version` lên (thu hồi phiên bản cũ). Diễn tập + ghi thời lượng: `npm run -s kms:drill` → [../security/rotation-log.md](../security/rotation-log.md).
- **Token ứng dụng**: policy tối thiểu `xc-app` (encrypt/decrypt/rewrap + đọc siêu dữ liệu khoá). Hết hạn/sai → `KMS_AUTH`: cấp token mới, đặt `KMS_TRANSIT_TOKEN`, khởi động lại.
- **Chuyển env → KMS**: giữ `DATA_ENCRYPTION_KEYS` cũ, đặt `KMS_PROVIDER=transit`, chạy `npm run -s crypto:rotate` (mã hoá lại phong bì v1 bằng KMS, bọc lại khoá tệp) → `stale` 0 → mới bỏ khoá env. Đường lùi: đặt `KMS_PROVIDER=env` CHỈ đọc được dữ liệu v1; dữ liệu v2 cần KMS.

### Khôi phục sao lưu
Xem [runbooks/restore-db.md](runbooks/restore-db.md) và [runbooks/restore-files.md](runbooks/restore-files.md). Diễn tập tự động cục bộ gần nhất: 2026-10-19, xem [restore-drills.md](restore-drills.md) (đo RTO thật trên máy dev); diễn tập do người không phải tác giả trên hạ tầng thật: chưa có.

### Tài khoản: tạo, vô hiệu, đặt lại mật khẩu, thu hồi quyền (hiệu lực ngay ở request kế tiếp, R8)
Làm trong ứng dụng, không dùng SQL tay: mọi thao tác đi qua kiểm quyền, chốt "quản trị hệ thống cuối cùng" (`LAST_SYSADMIN`) và nhật ký kiểm toán.
- **Nghỉ việc**: Quản lý → Nhân viên → chọn người → *Cho nghỉ việc*. Ô ngày là ngày đầu tiên không còn làm việc, không sớm hơn 90 ngày trước hôm nay. Từ 0 giờ ngày đó (giờ Việt Nam) người này không vào được nữa kể cả khi worker đang dừng; worker vô hiệu tài khoản, thu hồi vai trò và bỏ ca trong vòng một phút. Kiểm người tới ngày mà chưa đóng (worker dừng hoặc lỗi): `select id, terminated_on from employee where offboarded_at is null and terminated_on <= (now() at time zone 'Asia/Ho_Chi_Minh')::date`; còn hàng thì xem log worker rồi khởi động lại worker. Huỷ được trước ngày đó; sau ngày đó chưa có chức năng mở lại.
- **Vô hiệu tài khoản** (nghi bị chiếm, tạm khoá): Quản lý → Tài khoản → chọn người → *Vô hiệu tài khoản*, nhập lý do. Phiên và thử thách TOTP đang chờ bị xoá trong cùng giao dịch. HR làm được trong phạm vi của mình, trừ tài khoản có vai trò quản trị hệ thống. Màn hình chưa có chức năng mở lại.
- **Thu hồi vai trò**: cùng trang, *Thu hồi* trên dòng vai trò (chỉ quản trị hệ thống).
- **Quên hoặc lộ mật khẩu**: cùng trang, *Đặt lại mật khẩu*. Người thao tác nhập mật khẩu của chính mình (và mã TOTP khi đã bật); mật khẩu tạm chỉ hiện một lần, đưa trực tiếp cho đúng người; họ phải đổi ở lần đăng nhập kế. HR chỉ đặt lại được cho tài khoản mang vai trò Nhân viên/Trưởng nhóm trong phạm vi HR quản lý; trưởng nhóm của chi nhánh khác thì quản trị hệ thống làm. Người đang là quản lý của bất kỳ dự án nào, kể cả dự án đã đóng, HR cũng không đặt lại được (biểu mẫu không hiện): quản trị hệ thống làm, hoặc chuyển mọi dự án đó cho người khác trước. Người dùng tự đổi ở trang Cá nhân.
- **Tài khoản mới**: Quản lý → Nhân viên → chọn hồ sơ → *Tạo tài khoản* (HR), hoặc Quản lý → Tài khoản (người không có hồ sơ nhân viên). Nhân viên đang quản lý dự án (kể cả đã đóng) thì quản trị hệ thống tạo. Người còn mật khẩu tạm chưa nhận được vai trò quản lý dự án (`PASSWORD_CHANGE_PENDING`): đăng nhập và đổi mật khẩu trước. Sau `admin:create`, quản trị hệ thống tạo chi nhánh, phòng ban, rồi tài khoản HR đầu tiên; HR đăng nhập và đổi mật khẩu tạm xong mới nhận được vai trò Nhân sự (`PASSWORD_CHANGE_PENDING`).
- **Kiểm sau khi làm**: `select action, actor_user_id, object_id, occurred_at from audit_event where action in ('user.create', 'user.disable', 'auth.set_password', 'grant.create', 'grant.revoke') order by seq desc limit 20;`
- **Không còn quản trị hệ thống nào đăng nhập được**: mất thiết bị TOTP → `npm run -s mfa:reset -- <email>`; quên mật khẩu của người quản trị duy nhất thì chưa có lệnh vận hành — giữ ít nhất hai quản trị hệ thống.

## 2. Xoay bí mật

### `SESSION_SECRET` (khoá ký CSRF; phiên lưu băm trong bảng `session`)
`SESSION_SECRET` ký token CSRF (`HMAC(SESSION_SECRET, "csrf:"+token phiên)`); đổi giá trị làm **mọi token CSRF cũ mất hiệu lực** — người dùng đang mở trang sẽ bị từ chối ghi cho tới khi tải lại. Hash request của lớp idempotency cũng có khoá dẫn từ `SESSION_SECRET`: request **gửi lại** với `Idempotency-Key` đã dùng trước khi xoay (≤ 24 h) nhận 422 `IDEMPOTENCY_KEY_REUSED` thay vì bản phát lại — client bỏ khoá; người dùng thao tác lại sinh khoá mới. Xoay ngoài giờ cao điểm. Cùng hiệu ứng một lần khi nâng lên bản dùng hash HMAC (PR #100). Vân tay sự kiện chấm công (`attendance_event.request_hash`) cũng có khoá dẫn từ `SESSION_SECRET`: sự kiện đã ghi trước khi xoay mà hàng chờ ngoại tuyến **gửi lại** sẽ nhận 409 `IDEMPOTENCY_CONFLICT` — sự kiện gốc vẫn còn, không mất công; xoay khi hàng chờ đã đồng bộ. Riêng dòng ghi bằng hash cũ (trước AUD-SEC-016) vẫn được nhận ra khi gửi lại.
```bash
openssl rand -base64 48            # sinh giá trị mới (≥ 32 byte); lưu vào kho bí mật, KHÔNG dán vào chat/commit
# đặt SESSION_SECRET mới trong môi trường của PM2, rồi:
pm2 restart x-company --update-env
# nếu nghi lộ token phiên (không chỉ khoá ký): ép đăng xuất toàn bộ
psql "$MIGRATE_DATABASE_URL" -c 'delete from session'
```

### `QR_SIGNING_KEYS` — nhiều kid, xoay không gián đoạn
Định dạng `kid1:khoá1,kid2:khoá2`; **kid đầu tiên dùng để ký**, các kid còn lại chỉ để kiểm (xem `lib/attendance/qr.ts`). QR có TTL 60 s (+ lệch cho phép 10 s) nên cửa sổ chuyển ngắn.
1. Sinh khoá mới: `openssl rand -base64 32` (kid mới, vd `k2026b`).
2. Đặt `QR_SIGNING_KEYS="k2026b:<khoá-mới>,k2026a:<khoá-cũ>"` (mới đứng đầu) → `pm2 restart x-company --update-env`. QR đã in/hiển thị bằng khoá cũ còn kiểm được.
3. Sau ≥ 5 phút (QR cũ hết TTL; bản chờ ngoại tuyến quá hạn QR thì vào `needs_review`) bỏ kid cũ: `QR_SIGNING_KEYS="k2026b:<khoá-mới>"` → restart.
4. **Nếu khoá bị lộ**: bỏ kid lộ ngay (bước 3 không chờ), chấp nhận QR đang hiển thị mất hiệu lực; rà `attendance_event` có `qr_nonce` trong khoảng lộ (mục "Lộ bí mật").

### `DATA_ENCRYPTION_KEYS` / `DATA_INDEX_KEY` — mã hoá dữ liệu lúc lưu (T-048)
Chi tiết, phạm vi và cảnh báo mất khoá: [../security/encryption-at-rest.md](../security/encryption-at-rest.md). **Mất mọi khoá = mất dữ liệu đã mã hoá** — sao lưu khoá riêng, tách khỏi sao lưu CSDL.
1. Sinh khoá: `openssl rand -base64 32`. Thêm khoá MỚI lên ĐẦU: `DATA_ENCRYPTION_KEYS="d2:<khoá-mới>,d1:<khoá-cũ>"` → restart.
2. Chạy `npm run -s crypto:rotate` (cột PII + bọc lại khoá tệp; idempotent, theo lô, chạy lại được). Xong khi mọi dòng `còn khoá cũ 0`, exit 0. Với `FILE_STORAGE=s3` (T-126): script liệt kê cả bucket, bọc lại đầu từng đối tượng (một PUT ghi đè — S3 lỗi giữa chừng thì chạy lại, đối tượng đã xoay rơi vào `đã hiện hành`), rồi đọc thử MỌI đối tượng (`đọc kiểm được N`); đối tượng lạ hoặc không đọc được → exit 1, KHÔNG sang bước 3. Kho đĩa cũng đọc thử mọi tệp: tệp hỏng → exit 1 và nêu khoá tệp. Blob bị xoá theo yêu cầu chủ thể (`files.blob_delete`) trong lúc xoay có thể được ghi lại — lệnh tự áp lại các lần xoá đó khi xong hoặc khi lỗi (`áp lại N lệnh xoá blob`); tiến trình bị kill giữa chừng thì cho worker xoá lại: `update outbox_event set status='pending', attempts=0, next_attempt_at=now() where topic='files.blob_delete' and status='done'` (xoá lũy đẳng, khoá không dùng lại nên áp thừa vô hại).
3. Chỉ sau đó mới bỏ khoá cũ khỏi cấu hình → restart. Kiểm: `npm run -s crypto:rotate` vẫn xanh (không `KEY_UNKNOWN`).
4. Nghi lộ khoá: làm bước 1–3 NGAY (không chờ), rồi coi dữ liệu mã hoá bằng khoá lộ trong các bản sao lưu cũ là đã lộ → [data-breach.md](runbooks/data-breach.md). `DATA_INDEX_KEY` đổi → `npm run -s crypto:backfill -- --reindex`.
5. Dữ liệu cũ chưa mã hoá: `npm run -s crypto:backfill` (kiểm số dòng), sau khi đọc kiểm xong mới `-- --scrub` (xoá bản rõ — mất đường lùi "bản trước đọc cột rõ").
6. Lùi bản ứng dụng: schema mới chạy được với bản trước (cột mới cho phép NULL); dòng ghi bởi bản mới có cột bản rõ NULL — không hạ bản khi đã có dữ liệu mới nếu chưa có công cụ giải mã ngược.

### Mật khẩu DB
Hai role đăng nhập tách vai trò: role ứng dụng (thành viên `xc_app_rw`, dùng trong `DATABASE_URL`) và role migration owner (`MIGRATE_DATABASE_URL`). Tên role đăng nhập: `<chủ dự án điền>`.
```bash
openssl rand -base64 32
psql "$MIGRATE_DATABASE_URL" -c "alter role <role-ứng-dụng> with password '<mật-khẩu-mới>'"   # chạy bằng role đủ quyền, không dán lịch sử shell
# cập nhật DATABASE_URL trong kho bí mật + môi trường PM2, rồi (web và worker cùng dùng DATABASE_URL):
pm2 restart x-company x-company-worker --update-env
psql "$DATABASE_URL" -c 'select 1'     # xác nhận kết nối bằng mật khẩu mới
```
Role migration: làm tương tự, cập nhật `MIGRATE_DATABASE_URL` trong kho bí mật (không để trên máy chạy ứng dụng).

## 3. Lộ bí mật (SEC-SECRET-011)
Nguyên tắc: **thu hồi trước, điều tra sau**; xoá commit không đủ (gitleaks quét cả lịch sử; coi bí mật đã lộ là đã bị dùng). Mỗi vụ lộ = sự cố bảo mật SEV1 ([INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md), nhánh bảo mật) và có post-mortem.

| Loại | Thu hồi / xoay ngay | Rà log khoảng lộ |
|---|---|---|
| `SESSION_SECRET` | mục 2 (xoay + `delete from session`) | log truy cập; `audit_event` hành động ghi trong khoảng lộ |
| `QR_SIGNING_KEYS` | mục 2 (bỏ kid lộ ngay) | `attendance_event` có `qr_nonce` trong khoảng lộ: `source='qr'` bất thường, `needs_review` |
| `DATA_ENCRYPTION_KEYS` / `DATA_INDEX_KEY` | mục 2 (thêm khoá mới lên đầu + `crypto:rotate`, rồi bỏ khoá lộ) | truy cập kho bí mật; bản sao lưu CSDL tạo trong khoảng lộ coi như lộ dữ liệu mã hoá bằng khoá đó |
| Mật khẩu role ứng dụng | `alter role … password` (mục 2) + restart | log kết nối PostgreSQL (`log_connections`) và `pg_stat_activity` nếu bật |
| Mật khẩu role migration | `alter role … password`; kiểm không có migration lạ: `select * from schema_migrations` | tệp migration đã áp có checksum khớp repo |
| Token GitHub (PAT, token Actions, `GITLEAKS_LICENSE`) | thu hồi ở GitHub Settings → Developer settings / Secrets → tạo lại | GitHub audit log, lịch sử workflow |
| Khoá/SMTP/VAPID/S3 (khi có — D-005) | thu hồi ở nhà cung cấp, cấp khoá mới, cập nhật kho bí mật | log của nhà cung cấp |
| Mật khẩu một người dùng | Quản lý → Tài khoản → *Đặt lại mật khẩu* (huỷ mọi phiên, buộc đổi mật khẩu tạm); nghi bị chiếm thì *Vô hiệu tài khoản* trước (mục 1) | `login_attempt`, `session` của user |
| Bản sao lưu/máy lộ | xoay mọi bí mật trên máy đó; coi dữ liệu trong sao lưu là đã lộ → [data-breach.md](runbooks/data-breach.md) | — |

Sau khi xoay: chạy `npm run -s gitleaks` (tự cài bản ghim nếu thiếu), ghi incident (timeline có mốc "đã thu hồi" trước mốc "tìm nguyên nhân"), rà `.github/workflows` xem có bước in biến môi trường.

## 4. Cảnh báo → playbook
Rule mẫu ở `ops/prometheus/alerts.yml` (kiểm cấu trúc bằng `npm run -s check:alerts`, chạy thử trên Prometheus/Alertmanager cục bộ bằng `npm run -s ops:stack:drill`); **chưa có Prometheus/Alertmanager production** nên chưa cảnh báo tự động. Mỗi cảnh báo trong cấu hình phải có dòng ở đây (BASE-DOC-004):

| Rule | Mức | Nghĩa là gì | Bước xử lý |
|---|---|---|---|
| `XCWebDown` | page | Prometheus không scrape được `/api/metrics` quá 2 phút, hoặc không còn đích nào tên job `x-company` | mục "Web sập hoặc mất metric" ngay dưới |
| `XCAvailabilityFastBurn` / `XCAvailabilitySlowBurn` | page / ticket | tỷ lệ 5xx đốt ngân sách khả dụng (SLO.md SLI-1) | `pm2 logs`, tìm `trace_id` lỗi 500; nếu vừa deploy thì rollback mục 1 |
| `XCAttendanceLatencyFastBurn` | ticket | ghi chấm công chậm hơn 1 s quá ngân sách (SLI-2) | kiểm DB (`pg_stat_activity`), tải worker, bản deploy gần nhất |
| `XCOutboxDeadLetter` | ticket | `outbox_dead_total > 0` quá 15 phút | mục "DLQ / redrive" |
| `XCRumLcpSlow` / `XCRumInpSlow` / `XCRumClsHigh` | ticket | p75 24 giờ của LCP > 2,5 s / INP > 0,2 s / CLS > 0,1 trên một trang, quá 30 phút (người dùng thật) | mục "RUM / chỉ số web" ngay dưới |

### Web sập hoặc mất metric
1. Người dùng còn vào được không: `curl -fsS "$APP_ORIGIN/api/healthz"` và `curl -fsS "$APP_ORIGIN/api/readyz"` (từ máy khác máy chủ web).
2. Cả hai lỗi → web sập: `pm2 status`, `pm2 logs x-company --lines 200 --nostream`. Tiến trình `stopped`/`errored` thì `pm2 restart x-company`; vừa deploy thì rollback (mục 1). `healthz` 200 mà `readyz` 503 → lỗi CSDL: `psql "$DATABASE_URL" -c 'select 1'`.
3. Cả hai 200 → web còn sống, chỉ mất metric. Trên máy chạy Prometheus: `curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $(cat /etc/prometheus/metrics_token)" http://127.0.0.1:3000/api/metrics`. 401 → tệp token khác `METRICS_TOKEN` của web; 404 → web chưa đặt `METRICS_TOKEN`; không nối được → sai `targets` hoặc tường lửa.
4. Cảnh báo không có nhãn `instance` → không còn đích nào: kiểm `scrape_configs` trong `ops/prometheus/prometheus.yml` (`job_name: x-company`).
Khi rule này đang bắn, các rule tỷ lệ lỗi và độ trễ không có số liệu nên im lặng: đừng coi đó là dấu hiệu tốt.

### RUM / chỉ số web
RUM tự làm (T-056, D-042): trình duyệt gửi LCP/INP/CLS/FCP/TTFB về `POST /api/public/rum` (cờ `RUM_ENABLED=true`, mặc định tắt → 404); lưu bảng `rum_sample` theo **nhãn trang đã chuẩn hoá** (không IP/UA/URL đầy đủ), `/api/metrics` xuất `rum_web_vitals_p75{page,metric}` (giây; CLS là điểm) và `rum_web_vitals_samples` — chỉ nhóm có ≥ 5 mẫu trong 24 giờ.
Khi rule bắn: (1) nhãn `page` cho biết trang (`/`, `/app/<phân hệ>`, `/app/*`, `/[...slug]`); (2) xem phân bố: `psql "$DATABASE_URL" -c "select metric, percentile_cont(0.75) within group (order by coalesce(value_ms, cls_milli_n)) p75, count(*) from rum_sample where page = '<trang>' and received_at > now() - interval '24 hours' group by metric"` (CLS lưu ×1000); (3) đối chiếu bản deploy gần nhất, ngân sách JS (`npm run -s check:perf-budget`), Lighthouse CI; LCP cao kèm TTFB cao → nghẽn máy chủ/DB (mục "Chẩn đoán"), LCP cao mà TTFB thấp → tài nguyên trang (ảnh/font/JS). (4) Số ít mẫu hoặc dồn từ một thiết bị yếu không phải hồi quy: đừng rollback chỉ vì một nhóm 5–10 mẫu.
Nhãn `page` là trang **tải vào** tài liệu (lần tải đầy đủ): điều hướng mềm (client) trong khu nội bộ không tạo tài liệu mới, nên INP/CLS của cả phiên làm việc gắn về trang đã tải vào (vd đăng nhập xong chuyển `/app/today` thì số đo thuộc `/app/login`). Đây là xấp xỉ có chủ ý để mỗi tài liệu chỉ gửi một beacon; đọc p75 theo nhãn như "trang vào", không phải từng màn. Giới hạn khác: mỗi tài liệu chỉ gửi MỘT lần (lúc ẩn trang/`pagehide` lần đầu) — INP/CLS phát sinh sau đó (tab ẩn rồi hiện lại, trang khôi phục từ bfcache) không được gửi bổ sung; lần ẩn trang đầu mà LCP chưa có (tab mở ở nền) thì mất LCP của tài liệu đó.
Biến môi trường (khai ở `lib/nen/env.ts`, có trong `.env.example`): `RUM_ENABLED=false` (mặc định; `true` mới nhận beacon và nạp `RumBeacon` ở layout khu công khai, layout khu nội bộ và trang đăng nhập) · `RETENTION_RUM_DAYS=30`.
Giới hạn cần biết: số đo RUM là **tham khảo**, không dùng để tự động hành động — một IP bơm 60 beacon/10 phút đủ làm lệch p75 của trang ít lưu lượng (giá trị thời gian > 60 s bị bỏ khi ghi — `RUM_OUTLIER_MAX_TIME_MS`; tổng mẫu toàn site có trần `RUM_DAILY_SAMPLE_CAP` = 20.000/ngày UTC, quá trần thì bỏ im lặng — kẻ đầu độc có thể lấp đầy trần từ đầu ngày, AUD-SEC-008), và `assertSameOrigin` không cản curl. Khi chạy thật BẮT BUỘC đặt `TRUST_PROXY`/`TRUST_PROXY_HOPS`: không đặt thì cả site dùng chung MỘT bucket giới hạn tần suất, một client làm cạn bucket sẽ chặn (429) toàn bộ beacon thật (`curl -i` thấy 429 hàng loạt, `public_rate_event` bucket 'rum' đầy).
Tắt khẩn cấp (đường lùi D-042): `RUM_ENABLED=false` rồi khởi động lại web — beacon không còn được nạp, endpoint 404, metric biến mất, rule hết bắn. Dữ liệu `rum_sample` tự xoá sau `RETENTION_RUM_DAYS` (30) ngày.

### Kho lỗi tự host + source map riêng tư
Kho lỗi (T-122, PRF-WEB-008), không bên thứ ba: trình duyệt gửi lỗi (`reportClientError`, `window.onerror`, `unhandledrejection`; tối đa 10 lỗi khác nhau mỗi lần tải trang) về `POST /api/public/errors` (cùng nguồn, ≤ 16 KiB, 30 lần/10 phút/IP băm); lỗi 500 chưa bắt của server (`publicRoute`/`withActor`, `onRequestError` của Next) ghi nền vào cùng bảng `error_group`. Mỗi dòng = một nhóm (fingerprint = loại lỗi + khung stack đầu đã chuẩn hoá, theo **release**): lặp lại chỉ tăng `occurrence_count`/`last_seen_at`. Thông điệp/stack được che (token, JWT, khoá, email, URL có mật khẩu, dãy ≥ 7 chữ số); trang là nhãn chuẩn hoá như RUM; không IP/UA/mã người dùng. Trần 1.000 nhóm **mới**/ngày UTC **cho mỗi nguồn** (client, server — beacon không lấp được trần của lỗi server; quá trần bỏ nhóm mới, nhóm cũ vẫn đếm).
- **Release:** đặt `APP_VERSION` (vd SHA commit hoặc tag) **giống nhau lúc build và lúc chạy**; không đặt → `dev`. Trang gửi release của bản build đã render nó, server gắn `APP_VERSION` của tiến trình.
- **Source map:** `npm run -s build` = `next build` + `node scripts/sourcemaps-stash.mjs` — chuyển mọi `*.map` khỏi `.next/static` sang `.data/sourcemaps/<release>/static/`, sao map server sang `…/server/`, bỏ chú thích `sourceMappingURL`, quyền 0700/0600; còn sót map công khai → build exit 1. Lớp hai: `next.config.ts` rewrite `*.map` dưới `/_next/static` về trang không tồn tại. DAST (`npm run -s dast:probes`) kiểm 404 + không tham chiếu. `.data/` đã gitignore — **sao lưu thư mục này cùng bản phát hành** (mất map = không giải được stack của release đó; không ảnh hưởng chạy).
- **Xem lỗi:** màn hình Quản lý → Kho lỗi (`/app/quan-ly/loi`, mở từng nhóm để xem dấu vết gọi hàm); hoặc `GET /api/app/errors?source=client|server&release=<mã>&limit=&offset=` (quyền `errors.read` = sysadmin; người khác 403 + audit denied), hoặc `psql "$DATABASE_URL" -c "select id, source, release, error_type, occurrence_count, last_seen_at, message from error_group order by last_seen_at desc limit 20"`.
- **Giải stack:** `psql "$DATABASE_URL" -Atc "select stack from error_group where id = <id>" | node scripts/sourcemap-resolve.mjs --release <release>` (hoặc `--stack "…"`) — chạy trên máy giữ `.data/sourcemaps`; in `hàm (đường/dẫn/nguồn.ts:dòng:cột)` từng khung.
- **Thời hạn:** `RETENTION_ERROR_DAYS` (mặc định 30, trần 180) tính từ `last_seen_at`; job retention xoá theo lô, audit chỉ đếm.
- **Giới hạn:** `assertSameOrigin` không cản curl — kẻ xấu bơm được lỗi giả (bị chặn bởi tần suất + trần nhóm mới/ngày); endpoint luôn bật (không cờ) — muốn ngừng nhận khẩn cấp: chặn `POST /api/public/errors` ở reverse proxy. Bão lỗi 500 (vd DB chết): tối đa 16 lần ghi nền cùng lúc, quá thì bỏ + log `kho lỗi: bỏ ghi lỗi server`.

### Luật cảnh báo cục bộ (`docs/ops/alerts.json`)
Bộ đánh giá `lib/ops/alerts.ts` chạy trong tiến trình worker khi `ALERTS_ENABLED=true` (chu kỳ `ALERT_INTERVAL_MS`), gửi tới tệp `ALERT_SINK_FILE` (JSON-lines), log sự kiện `ops.alert` và webhook `ALERT_WEBHOOK_URL` (tuỳ chọn); cùng một luật không gửi lặp (nhắc lại sau `ALERT_REPEAT_MS`), có `firing` rồi `resolved`. Thử kích hoạt: `npm run -s alerts:drill` ([alert-drills.md](alert-drills.md)). Đây là **faithful-fixture**: chưa có Prometheus/Alertmanager/kênh trực thật.

| Rule | Mức | Nghĩa là gì | Bước xử lý |
|---|---|---|---|
| `XCLocalAvailabilityFastBurn` / `XCLocalAvailabilitySlowBurn` | page / ticket | tỷ lệ 5xx đốt ngân sách khả dụng | như `XCAvailabilityFastBurn` ở trên |
| `XCLocalAttendanceLatencyBurn` / `XCLocalAttendanceP95Slow` | ticket | ghi chấm công chậm hơn 1 s | như `XCAttendanceLatencyFastBurn` ở trên |
| `XCLocalOutboxDeadLetter` / `XCLocalOutboxStale` | ticket | việc outbox ở DLQ / tới hạn mà không ai lấy > 5 phút | mục "DLQ / redrive"; `XCLocalOutboxStale` thì trước hết kiểm worker còn chạy |
| `XCLocalDsarOverdue` | ticket | có yêu cầu chủ thể dữ liệu quá hạn | mục "DSAR quá hạn" bên dưới |
| `XCLocalReadyzDown` | page | readiness thất bại (DB không phản hồi / đang tắt) | `pm2 status`, `psql "$DATABASE_URL" -c 'select 1'`, `pm2 logs` |
| `XCLocalMetricsScrapeFailed` | ticket | không scrape được `/api/metrics` (web chết hoặc `METRICS_TOKEN` sai) | `curl -H "Authorization: Bearer …" $ALERT_METRICS_URL`; kiểm `pm2 status` |
| `XCLocalBackupStale` | ticket | bản sao lưu mới nhất cũ hơn 25 giờ hoặc chưa từng có | mục "Sao lưu và khôi phục thử cục bộ": chạy `npm run -s backup`, xem log lịch |
| `XCLocalOffsiteBackupStale` | ticket | lần đẩy off-site restic thành công gần nhất cũ hơn 25 giờ hoặc chưa từng | mục "Sao lưu off-site (restic)": chạy `npm run -s backup && npm run -s backup:offsite`, đọc lỗi (kho hỏng → `restic check`) |
| `XCLocalOffsiteDrillStale` | ticket | chưa diễn tập khôi phục từ kho off-site > 31 ngày | `npm run -s backup:offsite:drill` (mục "Sao lưu off-site (restic)") |
| `XCLocalPeriodCloseOverdue` | ticket | có kỳ công kết thúc > 7 ngày chưa khoá | mục "Khoá kỳ công quá hạn" bên dưới |
| `XCLocalAuditChainBroken` | page | chuỗi audit không hợp lệ | mục "Chuỗi audit hỏng" bên dưới |
| `XCLocalXidWraparound` | page | tuổi XID (`age(datfrozenxid)`) của một database > 1,5 tỷ — tới gần giới hạn 2^31 | mục "Tuổi XID (wraparound)" bên dưới |
| `XCLocalDeadTuplesHigh` | ticket | một bảng ≥ 10.000 hàng sống có > 20% hàng chết quá 1 giờ | mục "Hàng chết (dead tuples) / phình bảng" bên dưới |

#### DSAR quá hạn
Liệt kê: `psql "$DATABASE_URL" -c "select id, kind, status, received_at, due_at, respond_due_at, responded_at from data_subject_request where (status in ('received','in_progress') and due_at < now()) or (responded_at is null and respond_due_at < now()) order by due_at"` (quá hạn thực hiện HOẶC quá hạn phản hồi "đã nhận" 2 ngày làm việc — D-029). Xử lý ở Quản lý → Quyền dữ liệu cá nhân (`/app/quan-ly/quyen-du-lieu`; cần quyền `privacy.manage`), hoặc qua API `/api/app/privacy/requests/[id]/[action]` (`respond`, `extend` một lần kèm lý do khi chưa quá hạn, `complete`, `reject`); không tự sửa `due_at`. Quá hạn pháp lý → báo DPO/chủ dự án và ghi vào timeline sự cố.

#### Khoá kỳ công quá hạn
Liệt kê: `psql "$DATABASE_URL" -c "select code, status, end_date from attendance_period where status <> 'locked' and end_date < current_date - 7 order by end_date"`. Nhắc người phụ trách (HR) đi tiếp luồng open → employee_review → manager_confirmed → hr_closed → locked; chỉ HR được khoá.

#### Chuỗi audit hỏng
`npm run audit:verify` (exit 1 và in id hàng đầu tiên sai). Coi là sự cố bảo mật SEV1: **bảo toàn chứng cứ trước** (sao lưu ngay `npm run -s backup`, giữ nguyên DB), rồi theo [INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md) nhánh sự cố bảo mật. So với bản sao lưu cũ bằng `npm run -s backup:drill -- --file <manifest>` để biết hàng nào đổi.
**Phân biệt với lỗi băm đã biết (bản ≤ v0.3.0):** ký tự hỏng (surrogate UTF-16 lẻ) trong lý do người dùng nhập được băm trước khi Postgres đổi nó thành `U+FFFD`, nên hàng đó sai băm dù không ai sửa. Dấu hiệu: hàng báo sai có `U+FFFD` ở cột văn bản — `psql "$DATABASE_URL" -c "select seq, id, occurred_at, action from audit_event where position(U&'\FFFD' in coalesce(reason,'') || coalesce(object_id,'')) > 0 order by seq"`. Dấu hiệu này KHÔNG chứng minh hàng còn nguyên (kẻ sửa cũng chèn được ký tự đó): vẫn đối chiếu hàng với bản sao lưu gần thời điểm ghi, ghi kết luận vào hồ sơ sự cố. `audit_event` chỉ thêm nên không sửa lại hàng cũ; vì `audit:verify` dừng ở hàng sai đầu tiên, kiểm phần còn lại bằng nối chuỗi: `select count(*) from (select prev_hash, lag(hash) over (partition by chain_key order by seq) as truoc from audit_event) x where truoc is not null and prev_hash <> truoc` phải bằng 0. Bản hiện hành chuẩn hoá ký tự trước khi băm nên không sinh thêm hàng loại này.

#### Tuổi XID (wraparound)
Nghĩa: PostgreSQL đánh số giao dịch 32 bit; hàng chưa được đóng băng (freeze) quá ~2^31 giao dịch sẽ "biến mất". PostgreSQL cảnh báo trong log khi còn 40 triệu XID và **từ chối cấp XID mới (mọi lệnh ghi lỗi)** khi còn 3 triệu (tài liệu PostgreSQL §24.1.5). Bình thường autovacuum giữ tuổi quanh `autovacuum_freeze_max_age` (mặc định 200 triệu); 1,5 tỷ nghĩa là autovacuum đã bị chặn rất lâu — xử lý ngay, không đợi giờ hành chính.
1. Database và bảng già nhất: `psql "$DATABASE_URL" -c "select datname, age(datfrozenxid) from pg_database order by 2 desc"` rồi trong database đó `psql "$DATABASE_URL" -c "select c.oid::regclass, age(c.relfrozenxid), pg_size_pretty(pg_total_relation_size(c.oid)) from pg_class c where c.relkind in ('r','m','t') order by 2 desc limit 10"`.
2. Tìm thứ giữ horizon (nguyên nhân thường gặp): giao dịch dài/`idle in transaction` — `select pid, state, xact_start, backend_xmin, left(query, 80) from pg_stat_activity where backend_xmin is not null order by age(backend_xmin) desc limit 5`; giao dịch prepared bỏ quên — `select * from pg_prepared_xacts`; replication slot không ai đọc — `select slot_name, active, xmin, catalog_xmin from pg_replication_slots`; autovacuum tắt — `show autovacuum` phải là `on`; tiến độ — `select * from pg_stat_progress_vacuum`.
3. Gỡ thứ giữ horizon (`select pg_terminate_backend(<pid>)` sau khi xác nhận; `ROLLBACK PREPARED '<gid>'`; xoá slot hỏng), rồi `VACUUM (FREEZE, VERBOSE) <bảng>` cho các bảng già nhất (VACUUM thường không khoá đọc/ghi). Theo dõi lại truy vấn bước 1 tới khi tuổi về dưới ~200 triệu thì luật tự `resolved`.
4. Nếu đã tới mức từ chối ghi: làm theo đúng §24.1.5 tài liệu PostgreSQL (VACUUM trong database bị ảnh hưởng bằng tài khoản superuser), ghi sự cố SEV1 theo [INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md).

#### Hàng chết (dead tuples) / phình bảng
Bảng điều khiển (dashboard) hàng chết: `psql "$DATABASE_URL" -c "select relname, n_live_tup, n_dead_tup, round(n_dead_tup::numeric / nullif(n_live_tup + n_dead_tup, 0), 3) as ratio, last_autovacuum, last_autoanalyze, autovacuum_count from pg_stat_user_tables order by n_dead_tup desc limit 15"`. Bảng ghi nhiều đã có tham số autovacuum riêng (migration `0033_autovacuum_tuning.sql`: dọn khi ~5–10% hàng chết), nên tỷ lệ > 20% kéo dài 1 giờ là autovacuum không theo kịp hoặc bị chặn.
1. `show autovacuum` phải là `on`; `last_autovacuum` của bảng đó có gần đây không; `select * from pg_stat_progress_vacuum` (đang chạy dở?).
2. Thứ giữ horizon làm VACUUM không xoá được hàng chết: như bước 2 của mục "Tuổi XID (wraparound)" (giao dịch dài, prepared, replication slot).
3. Gỡ nguyên nhân rồi `VACUUM (VERBOSE, ANALYZE) <bảng>` — không dùng `VACUUM FULL` trong giờ làm việc (khoá ACCESS EXCLUSIVE, chặn cả đọc). Lặp lại thường xuyên → hạ `autovacuum_vacuum_scale_factor` của bảng bằng migration mới (theo mẫu 0033), ghi lý do.

Hai cảnh báo dưới đây chỉ có luật cục bộ, chưa có rule Prometheus.

| Cảnh báo | Mức | Nghĩa là gì | Bước xử lý |
|---|---|---|---|
| `outbox_backlog` (đã có luật cục bộ `XCLocalOutboxStale`) | SEV3 | `outbox_event` `pending` tồn đọng | kiểm worker còn chạy (`npm run worker`), `attempts`, `last_error`; kênh tắt thì chờ bật kênh |
| `audit_chain_broken` (đã có luật cục bộ `XCLocalAuditChainBroken`) | SEV1 | `npm run audit:verify` exit 1 | nhánh sự cố bảo mật; bảo toàn chứng cứ trước khi sửa |

## 5. Việc định kỳ
| Việc | Nhịp | Lệnh/nơi | Chủ |
|---|---|---|---|
| Diễn tập khôi phục DB và tệp | quý (đầu tiên: trước pilot) | [restore-db.md](runbooks/restore-db.md); tự động: `npm run -s backup:drill` | `<chủ dự án điền>` |
| Sao lưu DB | hằng ngày | `npm run -s backup` (cron — chưa cấu hình trên máy chủ thật) | `<chủ dự án điền>` |
| Thử kích hoạt cảnh báo | sau mỗi lần đổi `docs/ops/alerts.json` | `npm run -s alerts:drill` ([alert-drills.md](alert-drills.md)) | www-donghanhcungban-org |
| Vá phụ thuộc / quét lỗ hổng | tuần | Dependabot PR + `dep-audit` (xem [VULN-SLA.md](VULN-SLA.md)) | www-donghanhcungban-org |
| Kiểm chuỗi audit | tuần | `npm run audit:verify` | `<chủ dự án điền>` |
| Xoay bí mật | `<chủ dự án điền>` (đề xuất 90 ngày hoặc khi có người rời dự án) | mục 2 | www-donghanhcungban-org |
| Gia hạn domain/chứng chỉ/license | xem [../handover/renewals.md](../handover/renewals.md) | | |
| Gia hạn `public/.well-known/security.txt` | trước `Expires` (hiện 2027-04-18) | sửa tệp + PR | www-donghanhcungban-org |
| Diễn tập tabletop rò rỉ dữ liệu | năm | [runbooks/data-breach.md](runbooks/data-breach.md) | `<chủ dự án điền>` |

## 6. Nhật ký diễn tập
| Ngày | Bài | Người thực hiện (≠ tác giả) | Kết quả / thời gian | Việc phát sinh |
|---|---|---|---|---|
| (chưa có) | | | | |
