# X-Company

Website công ty, webapp điều hành nội bộ (tổ chức, chấm công, công việc, nghiệm thu, báo cáo) và PWA cho nhân viên —
dành cho công ty 20–200 nhân viên cần chốt công bằng dữ liệu truy vết và nhìn thấy điểm vướng của công việc.
Trạng thái: **đang xây P0** — đã có bản phát hành 0.x ([CHANGELOG.md](CHANGELOG.md)), chưa chạy production, chưa có người dùng thật
([GO-NO-GO.md](GO-NO-GO.md)). Phần nào chưa có API/màn hình: [PROJECT.md](PROJECT.md) mục 3 (cùng phạm vi); route thật: [docs/api/openapi.json](docs/api/openapi.json), [docs/ROUTES.md](docs/ROUTES.md).

## Bắt đầu nhanh (clone sạch → test xanh, 3 lệnh)

```bash
git clone https://github.com/www-donghanhcungban-org/X-Company.git && cd X-Company
npm ci
npm test
```

`npm test` tự dựng PostgreSQL tạm bằng `initdb` (xem mục Yêu cầu); không có PostgreSQL thì test **đỏ**, không tự bỏ qua.

## Yêu cầu môi trường

- Node.js `>= 22.12` (production dự kiến Node 24 LTS) và npm — khai báo ở `package.json` (`engines`).
- PostgreSQL 16 hoặc 17 có `initdb`/`pg_ctl` trên máy (hoặc đặt sẵn `DATABASE_URL` trỏ tới một CSDL trống để test) —
  xem [scripts/with-test-db.sh](scripts/with-test-db.sh). Production dự kiến PostgreSQL 17.
- Python 3 chỉ cần cho công cụ khung `.xtemplates/` (cổng `dev-task.sh gate`, kiểm liên kết).

## Cài đặt & chạy

```bash
npm ci               # cài đúng theo package-lock.json
npm run dev          # chạy dev (Next.js) tại http://localhost:3000
npm run build        # build production
npm run start        # chạy bản build
npm run db:migrate   # áp migration (cần MIGRATE_DATABASE_URL — role owner riêng, xem Cấu hình)
npm run admin:create # tạo quản trị viên đầu tiên, một lần sau migrate (ADMIN_EMAIL, ADMIN_NAME; mật khẩu nhập ở dấu nhắc)
npm run worker       # tiến trình riêng: xử lý outbox — thông báo trong ứng dụng, xoá blob
```

Các lệnh chuẩn cho người và agent nằm ở [xt.yaml](xt.yaml); [AGENTS.md](AGENTS.md) mục "Lệnh" trích nguyên văn.

## Chạy test và cổng chất lượng

```bash
npm test                              # unit + test DB trên PostgreSQL thật (node:test)
npm run -s coverage                   # test kèm ngưỡng coverage
npm run -s e2e                        # Playwright trên bản build production
.xtemplates/scripts/dev-task.sh gate  # build · typecheck · lint · test — cổng trước commit
npm run -s check:repo-docs            # tệp dự án (README, LICENSE, SECURITY…) còn đủ và khớp
npm run -s check:docs                 # spec, threat model, rủi ro, data map, dữ liệu test
```

## Cấu hình

Biến môi trường mẫu ở `.env.example` (chỉ tên biến, không giá trị). **Không commit** giá trị thật. Hai loại URL CSDL tách vai trò:
`DATABASE_URL` cho ứng dụng lúc chạy (role không phải owner/superuser) và `MIGRATE_DATABASE_URL` chỉ cho `npm run db:migrate`.
Cách đặt, xoay và xử lý khi lộ bí mật: [docs/ops/RUNBOOK.md](docs/ops/RUNBOOK.md).

## Tài liệu

| Cần gì | Đọc |
|---|---|
| Vấn đề, người dùng, phạm vi MVP, NFR, khung pháp lý | [PROJECT.md](PROJECT.md) · [SCOPE.md](SCOPE.md) |
| Spec từng tính năng (tiêu chí chấp nhận AC-…) | [docs/specs/](docs/specs/) |
| Kiến trúc, hợp đồng API, quyết định | [docs/design/ARCHITECTURE.md](docs/design/ARCHITECTURE.md) · [docs/design/API-CONTRACT.md](docs/design/API-CONTRACT.md) · [docs/adr/](docs/adr/) · [docs/autopilot/DECISIONS.md](docs/autopilot/DECISIONS.md) |
| Bảo mật | [SECURITY.md](SECURITY.md) · [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md) |
| Vận hành, sự cố, khôi phục | [docs/ops/RUNBOOK.md](docs/ops/RUNBOOK.md) · [docs/ops/INCIDENT-RESPONSE.md](docs/ops/INCIDENT-RESPONSE.md) · [docs/ops/runbooks/](docs/ops/runbooks/) |
| Rủi ro, phụ thuộc | [docs/RISKS.md](docs/RISKS.md) |
| Bàn giao | [docs/handover/accounts.md](docs/handover/accounts.md) · [docs/handover/renewals.md](docs/handover/renewals.md) · [PROGRESS.md](PROGRESS.md) |
| Quy tắc cho agent | [AGENTS.md](AGENTS.md) |

## Đóng góp & liên hệ

Đọc [CONTRIBUTING.md](CONTRIBUTING.md) (nhánh, Conventional Commits, squash merge, cổng) và
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Câu hỏi: [SUPPORT.md](SUPPORT.md). **Lỗ hổng bảo mật: không mở issue công khai** —
báo riêng theo [SECURITY.md](SECURITY.md). Chủ dự án: [@www-donghanhcungban-org](https://github.com/www-donghanhcungban-org).

## Ủng hộ và liên hệ

Dự án miễn phí và mở mã. Nếu nó giúp bạn tiết kiệm thời gian, bạn có thể ủng hộ để tác giả duy trì và phát triển tiếp:

<img src="docs/assets/donate-vietqr-techcombank.png" alt="Mã VietQR ủng hộ: Techcombank, số tài khoản 890977819110" width="260">

- Quét mã VietQR bằng ứng dụng ngân hàng bất kỳ, hoặc chuyển khoản **Techcombank — số tài khoản `890977819110`**.
- Liên hệ, góp ý, hợp tác: điện thoại / Zalo **[+84 977 819 110](https://zalo.me/0977819110)** ·
  email **admin@donghanhcungban.org**. Lỗi và đề xuất tính năng xin mở issue trên GitHub.
- **Hỗ trợ triển khai:** tác giả hỗ trợ cài đặt và áp dụng dự án cho nhu cầu của bạn — **trực tiếp tại TP. Hồ Chí Minh**
  hoặc **online** ở bất kỳ đâu. Liên hệ qua điện thoại/Zalo hoặc email ở trên để trao đổi.

Ủng hộ là tự nguyện, không kèm quyền lợi riêng; hỗ trợ triển khai thoả thuận riêng theo từng dự án.

## Giấy phép

Mở mã theo giấy phép [MIT](LICENSE) (`"license": "MIT"` trong `package.json`). Thành phần bên thứ ba giữ giấy phép gốc —
xem [NOTICE](NOTICE) và [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) (phụ thuộc production, sinh tự động).
