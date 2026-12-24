---
title: Allowlist nội suy trong chuỗi SQL
updated: 2026-12-24
status: hiệu lực
---

# Allowlist nội suy `${…}` trong chuỗi SQL (SEC-WEB-001, BASE-SEC-007)

Luật: mọi giá trị đến từ đầu vào đi qua tham số `$n` của `pg`. Nội suy `${…}` trong chuỗi SQL chỉ được dùng cho **hằng nội bộ**
(tên bảng từ tập đóng, mảnh `FOR UPDATE`/`AND … = $n` cố định, số thứ tự tham số). Mỗi chỗ có comment `// sql-interp-allow: <lý do>`
ngay trên chuỗi và tệp được liệt kê ở đây; `npm run -s check:sql-interpolation` (trong `check:supply-chain`) đỏ khi có chỗ mới
thiếu comment hoặc tệp chưa có trong bảng. Thêm chỗ mới = thêm dòng vào bảng này trong cùng PR và nêu lý do ở mô tả PR.

| Tệp | Nội suy | Vì sao an toàn |
| --- | --- | --- |
| `lib/attendance/period.ts` | `lock ? "FOR UPDATE" : ""`; `empFilter`/`employeeId ? "AND … = $4" : ""` | hằng cố định; `employeeId` đi qua `$4` |
| `lib/attendance/approvals.ts` | `requestsSql` (`where`, `placed`, `inScope`, `tail`), `PENDING_SQL` | một khuôn câu SQL cho đơn chờ, đếm và lịch sử, để ba nơi không lệch luật quyền; bí danh bảng, loại đơn, biểu thức ngày là hằng trong hàm, mọi giá trị qua `$n` |
| `lib/audit/index.ts` | `hasKey ? "WHERE chain_key = $1" : ""` | hằng cố định; `chainKey` đi qua `$1` |
| `lib/authz/grants.ts` | `table` | lấy từ `SCOPE_TABLE` (`branch`/`department`) |
| `lib/org/directory.ts` | `PLACEMENT` | hằng module (JOIN phân công đang hiệu lực); mọi giá trị qua `$n` |
| `lib/identity/users.ts` | `PLACEMENT` | hằng của `lib/org/directory.ts` |
| `lib/privacy/rectify.ts` | `table`, `text`, `lock` | hằng `PUBLIC_SUBJECT` theo loại chủ thể (đọc từ cột có CHECK); `lock` chọn "FOR UPDATE" hoặc rỗng |
| `lib/identity/offboarding.ts` | `HANDOVER_SQL[kind]`, `PROJECT_SEEN`, `DEPARTMENT_SEEN` | bảng hằng câu SELECT theo loại bàn giao trong tệp; `kind` chạy trên hằng `HANDOVER_KINDS`; hai điều kiện phạm vi là hằng SQL, giá trị qua `$n` |
| `lib/cms/index.ts` | `VISIBLE_SQL`, `where` (` AND p.type = $${n}`) | hằng module; chỉ chèn số thứ tự tham số |
| `lib/cms/admin.ts` | `PAGES_SQL`, `PAGE_COLS`, `REVISION_SQL` | hằng module; bộ lọc, id và phân trang qua `$n` |
| `lib/errors/index.ts` | `GROUP_COLS` | hằng danh sách cột của `error_group`; bộ lọc và id qua `$n` |
| `lib/inquiry/index.ts` | `table` | kiểu hợp nhất `"inquiry" \| "job_application"` |
| `lib/worker/retention.ts` | `table`, `sets`, `where`, `old` | hằng của các lời gọi nội bộ; `before`/giá trị qua `$n` |
| `lib/privacy/index.ts` | `COLS`, `TABLE_OF[type]` | hằng danh sách cột của `data_subject_request`; bảng chủ thể theo enum SubjectType; mọi giá trị qua `$n` |
| `lib/privacy/employee-records.ts` | `EXCEPTION_NOTE_OF` | hằng module (điều kiện chọn giải trình kỳ công theo nhân viên); mọi giá trị qua `$n` |
| `lib/crypto/rotate.ts` | `table`, `column`, `enc`, `bidx` | tên bảng/cột lấy từ sổ `ENCRYPTED_COLUMNS` (hằng trong mã, tập đóng); id dòng, số lô và bản mã luôn qua `$n` |
| `lib/work/task-views.ts` | `COLUMNS`, `FROM` | hằng module (danh sách cột và điều kiện chung của bảng/lịch công việc, để hai kiểu xem không lệch tập việc); mọi giá trị qua `$n` |

Kiểm: `npm run -s check:sql-interpolation`. CodeQL (`js/sql-injection`, suite `security-extended`) chạy ở `.github/workflows/codeql.yml`.
