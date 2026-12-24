# PROGRESS.md — X-Company
## Đang làm
- 2026-12-23/24: audit toàn diện + hoàn thiện hệ thống. ĐÃ MERGE #130, #122, #132, #133, #134, #135, #136, #142 (#137–#141 đóng vì nằm trọn trong #142).
  - ĐÃ MERGE #143 (2026-12-24, `01cfa66`): các màn hình còn thiếu, thông báo email/Web Push, lưu nháp, 16 vấn đề rà vận hành; migration 0052–0057. CI `main` xanh 17/17. P0 còn thiếu: PROJECT.md mục 3.
  - #79 (Release PR 0.4.0): chủ dự án quyết; merge = gắn tag phát hành.
- 2026-11-05 → 11-07: pha harden lát 20–28 ĐÃ MERGE (#88–#100; `docs/autopilot/PLAN-harden-2026-11-05.md`, D-070…D-078). MUST CMP-AUDIT-007/CMP-VN-004/WF-TEAM-003/SEC-TM-006 chờ phần người; AUD-DATA-011 🟠 chờ bản phát hành.
- Trước đó: lát 14–19 ĐÃ MERGE (#73–#78, #80–#82): TOTP, form ứng tuyển, thông báo tự host, sàn tuổi xoá GPS, autovacuum, `check:github`, `check:lib-writes`, bộ đếm sai bỏ qua IP quen.
- Ruleset thật (`.github/rulesets/main.json`): required check chỉ `quality` (job tổng hợp mọi job ci.yml) + `gitleaks`, không strict; `pr-policy`, `codeql`, `merge-gate` là advisory theo ADR-0039 của khung (AUD-CI-004).
- `GO-NO-GO.md` = NO-GO production (số máy sinh ở đó). Chưa có pháp nhân: chỉ dữ liệu mẫu (DPIA mục 0b, D-043).

## Tiếp theo
1. Chủ dự án: quyết #79 (Release 0.4.0); bật lại "Require conversation resolution before merging" ở ruleset main (GitHub đang tắt, `.github/rulesets/main.json` khai bật); chạy 3 lệnh Kiểm LOOP-ORCH-003/LOOP-STOP-001/LOOP-STOP-002 ngoài phiên (FB-088); quyết D-056 (90 ngày lưu toạ độ GPS — pháp chế); xoá `DSAR_DAYS` khỏi `.env.example`; LICENSE; các đề xuất "Khi chạy thật" trong DECISIONS.
2. Pháp lý/HR: thành lập pháp nhân trước dữ liệu thật; DPIA trong 60 ngày từ ngày xử lý thật; luật sư đối chiếu Luật 91/2025, NĐ 356/2025, BLLĐ 2019, NĐ 145/2020; HR chốt nội quy ca/OT, lịch lễ (H02).
3. Hạ tầng thật (60 MUST blueprint còn mở chỉ cần nó hoặc người; thêm 2 mục cấu trúc PLAN lát 1 chờ chấp nhận/miễn và phần người của các mục lát 23–26 — D-072, T-117): KMS/HSM, đích off-site, giám sát production + kênh trực, tên miền + ACME (mẫu `ops/caddy/Caddyfile`), staging/IaC, diễn tập rollback deploy; ruleset tag `v*` + annotated tag; rồi `loop resume`.
4. Agent: màn hình cấp đồng ý vị trí `geo_attendance`; giải trình hàng loạt; phân trang cảnh báo Tổng quan; tag phát hành vào release.yml; 🟢 mở ở AUDIT-STATUS; DEP-001 TypeScript 7. Chờ chủ dự án: siết S-ID-35 (vẫn có thể hết quản trị viên khi vai trò có hạn hết hiệu lực); chạy lại `release-check` cho GO-NO-GO.
5. Cần người thêm: `SMTP_URL`, `SMTP_FROM`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` vào `.env.example`; pháp chế xác nhận Web Push; HR chốt số giờ hạn duyệt; diễn tập lùi bản chưa đo lại.

## Quyết định
- D-014…D-087 ở `docs/autopilot/DECISIONS.md`; D-056 thiết kế xoá GPS (chờ pháp chế); D-070…D-072 PLAN-harden 2026-11-05 (phân loại MUST mở); D-073 S3 tự host; D-074 N−1 KNOWN_FIXED; D-075 phạm vi xoá tài khoản tự phục vụ.
- Bằng chứng hạ tầng mang nhãn faithful-fixture (máy dev), không phải production.
- Công cụ vận hành ghim hash ở `scripts/tools/install-tool.mjs` → `.tools/bin` (gitleaks, OpenBao, restic, Prometheus, Alertmanager, Caddy, ZAP); lệnh Kiểm blueprint cần `PATH=$PWD/.tools/bin:$PATH`.

## Bàn giao phiên
- Nhánh `seeker/eager-turing-cmmtcu` (tài liệu sau #143) · nhánh chính: `01cfa66` (#143) · vòng autopilot: không chạy (làm tương tác).
- Lệnh kiểm: `.xtemplates/scripts/dev-task.sh gate` (cần `node scripts/tools/install-tool.mjs install restic openbao rclone` cho test off-site/KMS) · `PATH=$PWD/.tools/bin:$PATH python3 .xtemplates/scripts/xt.py loop verify --all` (~45 phút) · e2e cần `PW_CHROMIUM_PATH=/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`.
- Đang chặn: không (agent) · Câu hỏi cần người: như mục Tiếp theo 1–3.
