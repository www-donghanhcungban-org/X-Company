// Dữ liệu E2E (KHÔNG dùng cho production): mỗi project Playwright một công ty riêng (desktop = công ty của website,
// mobile = bản sao dữ liệu nghiệp vụ) để luồng chính chạy trên cả hai mà không giành trạng thái (UX-RESP-008, FE-TEST-002).
// Mỗi công ty: người dùng theo vai trò, ca hôm nay, dự án + việc; nội dung website chỉ ở công ty desktop.
// Ghi thông tin đăng nhập ra e2e/.seed.json (gitignore).
import { writeFileSync } from "node:fs";
import pg from "pg";
import { registerKms } from "../adapters/register-kms.ts";
import { setPool, withTx } from "../lib/db/index.ts";
import {
  assignEmployment,
  createBranch,
  createCompany,
  createDepartment,
  createEmployee,
  createWorksite,
} from "../lib/org/index.ts";
import { grantRole } from "../lib/authz/grants.ts";
import { hashPassword } from "../lib/identity/password.ts";
import { MFA_REQUIRED_ROLES } from "../lib/identity/mfa.ts";
import { sealTextAsync, textColumn } from "../lib/crypto/columns.ts";
import { recordError } from "../lib/errors/index.ts";
import { approve, createPage, publish, submitForReview } from "../lib/cms/index.ts";
import { loadActor } from "../lib/authz/load.ts";
import { addMember, createProject, createTask } from "../lib/work/tasks.ts";
import { runOnce } from "../lib/worker/index.ts";
import { localDate } from "../lib/nen/time.ts";
import { SYSTEM_ACTOR, type Role, type ScopeType } from "../lib/authz/index.ts";

const PASSWORD = "E2e-mat-khau-dai-2026!";
// Bí mật TOTP CỐ ĐỊNH chỉ cho dữ liệu E2E (AUD-SEC-002): người dùng vai trò bắt buộc (hr, exec) đã bật TOTP sẵn để test tính
// được mã (e2e/helpers.ts `totpCode`, scripts/lib/http-client.mjs). Không bao giờ dùng cho production.
const E2E_TOTP_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
setPool(pool);
registerKms(); // KMS_PROVIDER=transit (nếu bật) cần transport trước khi seed ghi dữ liệu mã hoá
const sys = SYSTEM_ACTOR; // actor hệ thống tường minh (AUD-SEC-005)

type Users = Record<string, { email: string; userId: string; employeeId: string }>;

async function seedCompany(tx: pg.PoolClient, companyName: string, emailSuffix: string, withSite: boolean) {
  const companyId = await createCompany(tx, sys, { name: companyName });
  const branchId = await createBranch(tx, sys, companyId, { code: "HN", name: "Hà Nội" });
  const deptId = await createDepartment(tx, sys, companyId, { code: "KT", name: "Kỹ thuật", branchId });
  const hash = await hashPassword(PASSWORD);
  const users: Users = {};
  const mk = async (
    key: string,
    name: string,
    grants: { role: Role; scopeType: ScopeType; scopeId?: string }[],
    opts: { totp?: boolean } = {},
  ) => {
    const employeeId = await createEmployee(tx, sys, companyId, { code: key.toUpperCase(), fullName: name });
    await assignEmployment(tx, sys, companyId, employeeId, { departmentId: deptId, validFrom: "2026-01-01" });
    const email = `${key}${emailSuffix}@e2e.test`;
    const { rows } = await tx.query<{ id: string }>(
      "INSERT INTO app_user (email, display_name, password_hash, company_id, employee_id) VALUES ($1,$2,$3,$4,$5) RETURNING id",
      [email, name, hash, companyId, employeeId],
    );
    for (const g of grants)
      await grantRole(tx, sys, companyId, {
        userId: rows[0]!.id,
        role: g.role,
        scopeType: g.scopeType,
        scopeId: g.scopeId ?? null,
      });
    if (opts.totp !== false && grants.some((g) => MFA_REQUIRED_ROLES.includes(g.role))) {
      const sealed = await sealTextAsync(textColumn("app_user", "totp_secret"), rows[0]!.id, E2E_TOTP_SECRET);
      await tx.query("UPDATE app_user SET totp_secret_enc = $2, totp_enabled_at = now() WHERE id = $1", [
        rows[0]!.id,
        sealed.enc,
      ]);
    }
    users[key] = { email, userId: rows[0]!.id, employeeId };
  };
  await mk("nv", "Nguyễn Văn Nhân", [{ role: "employee", scopeType: "self" }]);
  await mk("nv2", "Lê Thị Hai", [{ role: "employee", scopeType: "self" }]);
  // Riêng cho ca hộp thoại đăng xuất của e2e/pages.spec.ts, mỗi viewport một người (AUD-TEST-002): trạng thái ca không phụ
  // thuộc lượt chạy trước.
  await mk("nv3", "Đinh Văn Ba", [{ role: "employee", scopeType: "self" }]);
  await mk("nv4", "Bùi Thị Tư", [{ role: "employee", scopeType: "self" }]);
  // Riêng cho e2e thông báo (AUD-DOC-002): nhận hai việc được giao → worker thật ghi hai thông báo chưa đọc; không ai khác đăng nhập.
  await mk("nv5", "Mai Thị Năm", [{ role: "employee", scopeType: "self" }]);
  // Riêng cho e2e quét QR và huỷ lần chấm (e2e/ky-cong.spec.ts): không ai khác chấm công bằng tài khoản này.
  await mk("nv6", "Cao Văn Sáu", [{ role: "employee", scopeType: "self" }]);
  await mk("kt", "Tạ Kế Toán", [
    { role: "accountant", scopeType: "company" },
    { role: "sensitive_exporter", scopeType: "company" },
  ]);
  await createWorksite(tx, sys, companyId, { code: "CT-E2E", name: "Công trường E2E", branchId });
  // Riêng cho e2e/offline.spec.ts: chấm công từ trang ngoại tuyến (nv7), báo tiến độ việc khi mất mạng (nv8).
  await mk("nv7", "Phan Văn Sáu", [{ role: "employee", scopeType: "self" }]);
  await mk("nv8", "Hồ Thị Bảy", [{ role: "employee", scopeType: "self" }]);
  await mk("tl", "Trần Trưởng Nhóm", [{ role: "team_lead", scopeType: "department", scopeId: deptId }]);
  await mk("ed", "Phạm Biên Tập", [{ role: "editor", scopeType: "company" }]);
  await mk("ed2", "Hoàng Duyệt Bài", [{ role: "editor", scopeType: "company" }]);
  await mk("sales", "Đỗ Kinh Doanh", [{ role: "sales", scopeType: "company" }]);
  // Người nhận thứ hai để đổi quy tắc phân công (e2e/noi-dung.spec.ts); không ai đăng nhập.
  await mk("sales2", "Tô Bán Hàng", [{ role: "sales", scopeType: "company" }]);
  // Vừa nhận liên hệ vừa tạo được dự án (e2e/org-search.spec.ts).
  await mk("kdda", "Lương Dự Án", [
    { role: "sales", scopeType: "company" },
    { role: "project_manager", scopeType: "company" },
  ]);
  await mk("hr", "Ngô Nhân Sự", [{ role: "hr", scopeType: "company" }]);
  await mk("exec", "Vũ Giám Đốc", [{ role: "executive", scopeType: "company" }]);
  // Quản trị viên CHƯA đăng ký TOTP: e2e luồng đăng ký lần đầu (T-087) — mỗi project một người, chỉ đăng nhập một lần.
  await mk("sys", "Lý Quản Trị", [{ role: "sysadmin", scopeType: "company" }], { totp: false });
  // Quản trị viên ĐÃ bật TOTP: `admin` cho lượt quét mọi trang (pages.spec), `qt` riêng cho luồng tài khoản (accounts.spec) —
  // hai tệp chạy song song không giành bước mã TOTP của nhau.
  await mk("admin", "Hồ Quản Trị", [{ role: "sysadmin", scopeType: "company" }]);
  await mk("qt", "Tạ Quản Trị", [{ role: "sysadmin", scopeType: "company" }]);
  // Quản trị viên đã có TOTP: màn hình kho lỗi (e2e/noi-dung.spec.ts, pages.spec.ts).
  await mk("sys2", "Tạ Vận Hành", [{ role: "sysadmin", scopeType: "company" }]);
  if (withSite) {
    await recordError(tx, {
      source: "client",
      release: "e2e",
      type: "TypeError",
      message: "Không đọc được thuộc tính của undefined",
      stack: "TypeError: x\n    at render (http://localhost:3100/_next/static/chunks/app.js:1:2345)",
      page: "/app/today",
      context: "e2e",
    });
    const ed = { userId: users.ed!.userId, companyId };
    const ed2 = { userId: users.ed2!.userId, companyId };
    const pub = async (
      type: Parameters<typeof createPage>[2]["type"],
      slug: string,
      title: string,
      body: string,
    ) => {
      const r = await createPage(
        tx,
        ed,
        { type, slug },
        { title, bodyMarkdown: body, summary: `Tóm tắt: ${title}` },
      );
      await submitForReview(tx, ed, r.id);
      await approve(tx, ed2, r.id);
      await publish(tx, ed2, r.id);
    };
    await pub(
      "home",
      "",
      "Giải pháp cơ điện cho công trình của bạn",
      "Chúng tôi **thiết kế, thi công và bảo trì** hệ thống cơ điện.",
    );
    await pub("about", "", "Giới thiệu X-Company", "Thành lập năm 2010.");
    // Tên dài như thật: ô chọn dịch vụ ở /lien-he không được đẩy trang cuộn ngang ở 320 px.
    await pub(
      "service",
      "tu-van-thiet-ke",
      "Tư vấn thiết kế, giám sát và thi công hệ thống điện trung thế",
      "Khảo sát, thiết kế, dự toán.",
    );
    await pub("job", "ky-su-co-dien", "Kỹ sư cơ điện", "Thiết kế và giám sát thi công hệ thống cơ điện.");
    await pub("page", "chinh-sach-du-lieu", "Chính sách dữ liệu cá nhân", "Mục đích, căn cứ, thời hạn lưu.");
    await createPage(
      tx,
      ed,
      { type: "service", slug: "dich-vu-nhap" },
      { title: "Bản nháp chưa duyệt", bodyMarkdown: "bí mật" },
    );
  }
  await tx.query(
    "INSERT INTO inquiry_route (company_id, service_slug, assignee_user_id) VALUES ($1, NULL, $2)",
    [companyId, users.sales!.userId],
  );
  await tx.query(
    "INSERT INTO leave_type (company_id, code, name, requires_balance) VALUES ($1, 'KL', 'Nghỉ không lương', false)",
    [companyId],
  );
  // Loại nghỉ có quản số dư (e2e/shift-leave.spec.ts cộng phép qua giao diện).
  await tx.query("INSERT INTO leave_type (company_id, code, name) VALUES ($1, 'PN', 'Phép năm')", [
    companyId,
  ]);
  const tpl = await tx.query<{ id: string }>(
    "INSERT INTO shift_template (company_id, code, name, start_time, end_time, break_minutes) VALUES ($1, 'NGAY', 'Ca ngày', '00:05', '23:55', 0) RETURNING id",
    [companyId],
  );
  for (const k of ["nv", "nv2", "nv3", "nv4"])
    await tx.query(
      "INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id) VALUES ($1, $2, $3, $4)",
      [companyId, users[k]!.employeeId, localDate(new Date()), tpl.rows[0]!.id],
    );
  const exec = (await loadActor(tx, users.exec!.userId))!;
  const projectId = await createProject(tx, exec, {
    code: "DA-E2E",
    name: "Dự án E2E",
    managerEmployeeId: users.exec!.employeeId,
  });
  // Mốc bàn giao (AUD-A11Y-007): một mốc trễ có kế hoạch gốc (có cột trễ + cảnh báo), một mốc còn xa → bảng dashboard có dữ liệu.
  await tx.query(
    `INSERT INTO milestone (company_id, project_id, name, due_date, baseline_due_date) VALUES
       ($1, $2, 'Bàn giao tủ điện tầng 3', CURRENT_DATE - 3, CURRENT_DATE - 10),
       ($1, $2, 'Nghiệm thu toàn công trình', CURRENT_DATE + 60, NULL)`,
    [companyId, projectId],
  );
  const execAsPm = (await loadActor(tx, users.exec!.userId))!;
  await addMember(tx, execAsPm, projectId, users.nv!.employeeId);
  await addMember(tx, execAsPm, projectId, users.tl!.employeeId);
  await createTask(tx, execAsPm, {
    projectId,
    title: "Lắp đặt tủ điện tầng 3",
    responsibleEmployeeId: users.nv!.employeeId,
    reviewerEmployeeId: users.tl!.employeeId,
    acceptanceCriteria: "Biên bản đo cách điện",
  });
  // Hai việc giao cho nv5 (người giao là exec): sự kiện outbox `task.assigned`, thông báo do worker tạo ở cuối file.
  await addMember(tx, execAsPm, projectId, users.nv5!.employeeId);
  for (const title of ["Đo điện trở nối đất", "Kiểm tra hệ thống chiếu sáng"])
    await createTask(tx, execAsPm, {
      projectId,
      title,
      responsibleEmployeeId: users.nv5!.employeeId,
      reviewerEmployeeId: users.tl!.employeeId,
      acceptanceCriteria: "Biên bản đo",
    });
  await addMember(tx, execAsPm, projectId, users.nv8!.employeeId);
  for (const title of ["Kéo cáp trục đứng", "Đấu nối tủ phân phối"])
    await createTask(tx, execAsPm, {
      projectId,
      title,
      responsibleEmployeeId: users.nv8!.employeeId,
      reviewerEmployeeId: users.tl!.employeeId,
      acceptanceCriteria: "Biên bản kiểm tra",
    });
  return { companyId, users };
}

const out = await withTx(async (tx) => {
  const desktop = await seedCompany(tx, "X-Company (E2E)", "", true);
  const mobile = await seedCompany(tx, "X-Company (E2E mobile)", ".m", false);
  return {
    companyId: desktop.companyId,
    password: PASSWORD,
    totpSecret: E2E_TOTP_SECRET,
    users: desktop.users,
    mobile,
  };
});
// Chạy worker outbox THẬT (cùng registry mặc định như `npm run worker`) tới khi hết việc: thông báo trong ứng dụng được tạo
// đúng đường production, không chèn tay vào bảng notification. Máy chủ e2e không chạy worker nên cần bước này.
for (let guard = 0; guard < 50; guard++) {
  const st = await runOnce({ pool, batchSize: 100 });
  if (st.claimed === 0) break;
  if (st.dead > 0 || st.retried > 0) throw new Error(`worker seed e2e lỗi: ${JSON.stringify(st)}`);
}
writeFileSync("e2e/.seed.json", JSON.stringify(out, null, 2));
await pool.end();
console.log(`Seed E2E xong: công ty ${out.companyId}`);
