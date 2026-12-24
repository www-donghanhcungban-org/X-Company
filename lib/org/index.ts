// Tổ chức (F-001): công ty, chi nhánh, phòng ban (cây), địa điểm, nhân viên, lịch sử công tác theo khoảng hiệu lực.
// Hàm nhận `tx` của giao dịch và actor (để ghi audit); kiểm quyền nằm ở lớp gọi (`can()`), không ở đây —
// `check:lib-writes` (AUD-SEC-005) chặn tệp gọi hàm ghi mà không kiểm quyền.
import { randomUUID } from "node:crypto";
import { appendAudit, maskedDiff } from "../audit/index.ts";
import { openTextAsync, sealTextAsync, textColumn } from "../crypto/columns.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { BUSINESS_TZ } from "../nen/time.ts";
import { t } from "../i18n/index.ts";

export interface Actor {
  userId: string | null;
  requestId?: string | null;
}

function audit(
  tx: Queryable,
  actor: Actor,
  companyId: string,
  action: string,
  objectType: string,
  id: string,
  after: unknown,
) {
  return appendAudit(tx, {
    actorUserId: actor.userId,
    companyId,
    action,
    objectType,
    objectId: id,
    after,
    requestId: actor.requestId ?? null,
  });
}

/** Chuyển lỗi ràng buộc Postgres thành AppError có mã ổn định. */
export function mapPgError(err: unknown): never {
  const e = err as { code?: string; constraint?: string; message?: string };
  if (e?.code === "23505")
    throw new AppError("DUPLICATE", 409, t("err.org.maDaTonTai"), { constraint: e.constraint });
  if (e?.code === "23503") throw new AppError("INVALID_REFERENCE", 422, t("err.org.thamChieuKhongHopLeHoac"));
  if (e?.code === "23P01") throw new AppError("OVERLAP", 409, t("err.org.khoangHieuLucBiChong"));
  if (e?.code === "23514")
    throw new AppError(
      "CONSTRAINT",
      422,
      // i18n-ignore: so khớp thông điệp RAISE tiếng Việt do trigger trong migration phát ra (migration append-only, không đổi được); chỉ để nhận diện, rồi chuyển nguyên văn
      e.message?.includes("chu trình") ? e.message : t("err.org.constraintViolation"),
    );
  throw err;
}

async function insertReturningId(tx: Queryable, sql: string, params: unknown[]): Promise<string> {
  try {
    const { rows } = await tx.query<{ id: string }>(sql, params);
    return rows[0]!.id;
  } catch (err) {
    mapPgError(err);
  }
}

export async function createCompany(tx: Queryable, actor: Actor, input: { name: string; taxCode?: string }) {
  const id = await insertReturningId(
    tx,
    "INSERT INTO company (name, tax_code) VALUES ($1, $2) RETURNING id",
    [input.name, input.taxCode ?? null],
  );
  await audit(tx, actor, id, "company.create", "company", id, input);
  return id;
}

export async function createBranch(
  tx: Queryable,
  actor: Actor,
  companyId: string,
  input: { code: string; name: string },
) {
  const id = await insertReturningId(
    tx,
    "INSERT INTO branch (company_id, code, name) VALUES ($1, $2, $3) RETURNING id",
    [companyId, input.code, input.name],
  );
  await audit(tx, actor, companyId, "branch.create", "branch", id, input);
  return id;
}

export async function createDepartment(
  tx: Queryable,
  actor: Actor,
  companyId: string,
  input: { code: string; name: string; branchId: string; parentId?: string | null },
) {
  const id = await insertReturningId(
    tx,
    "INSERT INTO department (company_id, branch_id, parent_id, code, name) VALUES ($1, $2, $3, $4, $5) RETURNING id",
    [companyId, input.branchId, input.parentId ?? null, input.code, input.name],
  );
  await audit(tx, actor, companyId, "department.create", "department", id, input);
  return id;
}

/** Khoá cây phòng ban của công ty tới hết giao dịch (đọc cha/chi nhánh rồi sửa mà không bị chen giữa). */
export async function lockDepartmentTree(tx: Queryable, companyId: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('department-tree:' || $1, 0))", [companyId]);
}

export async function moveDepartment(
  tx: Queryable,
  actor: Actor,
  companyId: string,
  departmentId: string,
  parentId: string | null,
) {
  // Hai lần chuyển song song (A vào B, B vào A) không thấy nhau trong trigger chống chu trình → tuần tự hoá theo công ty.
  await lockDepartmentTree(tx, companyId);
  try {
    const r = await tx.query("UPDATE department SET parent_id = $3 WHERE company_id = $1 AND id = $2", [
      companyId,
      departmentId,
      parentId,
    ]);
    if (r.rowCount === 0) throw new AppError("NOT_FOUND", 404, t("err.org.khongTimThayPhongBan"));
  } catch (err) {
    if (err instanceof AppError) throw err;
    mapPgError(err);
  }
  await audit(tx, actor, companyId, "department.move", "department", departmentId, { parentId });
}

/** Phòng ban và mọi phòng ban con (cây) — dùng cho phạm vi `department` (R3). */
export async function departmentSubtree(
  db: Queryable,
  companyId: string,
  departmentId: string,
): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `WITH RECURSIVE sub(id) AS (
       SELECT id FROM department WHERE company_id = $1 AND id = $2
       UNION
       SELECT d.id FROM department d JOIN sub ON d.parent_id = sub.id WHERE d.company_id = $1
     ) SELECT id FROM sub`,
    [companyId, departmentId],
  );
  return rows.map((r) => r.id);
}

export async function createWorksite(
  tx: Queryable,
  actor: Actor,
  companyId: string,
  input: {
    code: string;
    name: string;
    branchId?: string | null;
    address?: string | null;
    lat?: number | null;
    lng?: number | null;
    radiusM?: number | null;
  },
) {
  const id = await insertReturningId(
    tx,
    `INSERT INTO worksite (company_id, branch_id, code, name, address, lat, lng, radius_m)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [
      companyId,
      input.branchId ?? null,
      input.code,
      input.name,
      input.address ?? null,
      input.lat ?? null,
      input.lng ?? null,
      input.radiusM ?? null,
    ],
  );
  await audit(tx, actor, companyId, "worksite.create", "worksite", id, input);
  return id;
}

export async function createEmployee(
  tx: Queryable,
  actor: Actor,
  companyId: string,
  input: {
    code: string;
    fullName: string;
    workEmail?: string | null;
    phone?: string | null;
    hiredOn?: string | null;
  },
) {
  // Số điện thoại ghi dạng mã hoá (T-048): id sinh trước vì AAD gắn id dòng; cột bản rõ để NULL.
  const newId = randomUUID();
  const phone = await sealTextAsync(textColumn("employee", "phone"), newId, input.phone);
  const id = await insertReturningId(
    tx,
    `INSERT INTO employee (id, company_id, code, full_name, work_email, phone_enc, phone_bidx, hired_on)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [
      newId,
      companyId,
      input.code,
      input.fullName,
      input.workEmail ?? null,
      phone.enc,
      phone.bidx,
      input.hiredOn ?? null,
    ],
  );
  await audit(tx, actor, companyId, "employee.create", "employee", id, { code: input.code });
  return id;
}

export interface EmployeeProfile {
  fullName: string;
  workEmail: string | null;
  phone: string | null;
  hiredOn: string | null;
}

/**
 * Sửa hồ sơ (S-ID-30). `version` = phiên bản màn hình đang thấy; lệch → 409. `work_email` chỉ để liên hệ: KHÔNG đụng `app_user.email`
 * (email đăng nhập). Tên hiển thị của tài khoản theo họ tên mới, vì không có chỗ nào khác sửa nó. Trả false khi không có gì đổi.
 */
export async function updateEmployee(
  tx: Queryable,
  actor: Actor,
  companyId: string,
  employeeId: string,
  version: number,
  p: EmployeeProfile,
): Promise<boolean> {
  const { rows } = await tx.query<{
    version: number;
    full_name: string;
    work_email: string | null;
    phone: string | null;
    phone_enc: string | null;
    hired_on: string | null;
    terminated_on: string | null;
    anonymized: boolean;
    erased: boolean;
  }>(
    `SELECT e.version, e.full_name, e.work_email, e.phone, e.phone_enc, e.hired_on, e.terminated_on, e.anonymized_at IS NOT NULL AS anonymized,
            EXISTS (SELECT 1 FROM processing_restriction r WHERE r.subject_type = 'employee' AND r.subject_id = e.id
                      AND r.kind = 'retained_by_law' AND r.released_at IS NULL) AS erased
       FROM employee e WHERE e.company_id = $1 AND e.id = $2 FOR NO KEY UPDATE OF e`,
    [companyId, employeeId],
  );
  const cur = rows[0];
  if (!cur) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayNhanVien"));
  if (cur.anonymized) throw new AppError("INVALID_STATE", 409, t("err.org.hoSoDaAnDanh"));
  if (cur.version !== version) throw new AppError("VERSION_CONFLICT", 409, t("err.org.duLieuDaDoi"));
  // Đã xoá liên hệ theo yêu cầu của chủ thể (T-121): nhập lại là hoàn tác việc xoá.
  if (cur.erased && (p.workEmail !== null || p.phone !== null))
    throw new AppError("PROCESSING_RESTRICTED", 409, t("err.org.lienHeDaXoaTheoYeuCau"));
  const phoneCol = textColumn("employee", "phone");
  const diff = maskedDiff(
    {
      full_name: cur.full_name,
      work_email: cur.work_email,
      phone: await openTextAsync(phoneCol, employeeId, cur),
    },
    { full_name: p.fullName, work_email: p.workEmail, phone: p.phone },
  );
  const hired = p.hiredOn !== cur.hired_on;
  if (hired) await requireHireDate(tx, companyId, employeeId, p.hiredOn, cur.terminated_on);
  if (diff.changed.length === 0 && !hired) return false;
  const phone = await sealTextAsync(phoneCol, employeeId, p.phone);
  await tx.query(
    `UPDATE employee SET full_name = $3, work_email = $4, phone = NULL, phone_enc = $5, phone_bidx = $6, hired_on = $7
      WHERE company_id = $1 AND id = $2`,
    [companyId, employeeId, p.fullName, p.workEmail, phone.enc, phone.bidx, p.hiredOn],
  );
  // Tài khoản đã xoá theo yêu cầu của chủ thể giữ tên thay thế: chép tên thật vào là hoàn tác việc xoá.
  if (diff.changed.includes("full_name") && !cur.erased)
    await tx.query("UPDATE app_user SET display_name = $3 WHERE company_id = $1 AND employee_id = $2", [
      companyId,
      employeeId,
      p.fullName,
    ]);
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId,
    action: "employee.update",
    objectType: "employee",
    objectId: employeeId,
    before: { ...diff.before, ...(hired ? { hired_on: cur.hired_on } : {}) },
    after: { ...diff.after, ...(hired ? { hired_on: p.hiredOn } : {}) },
    requestId: actor.requestId ?? null,
  });
  return true;
}

/** Ngày vào làm mới không được xoá trống, không sau ngày nghỉ việc, không để ca hoặc lần chấm công nằm trước nó. */
async function requireHireDate(
  tx: Queryable,
  companyId: string,
  employeeId: string,
  hiredOn: string | null,
  terminatedOn: string | null,
): Promise<void> {
  const bad = (message: string) => new AppError("VALIDATION", 422, message);
  if (hiredOn === null) throw bad(t("err.org.canNgayVaoLam"));
  if (terminatedOn !== null && hiredOn > terminatedOn) throw bad(t("err.org.ngayVaoLamSauNgayNghi"));
  const { rows } = await tx.query<{ earlier: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM shift_assignment WHERE company_id = $1 AND employee_id = $2 AND business_date < $3::date)
         OR EXISTS (SELECT 1 FROM attendance_event WHERE company_id = $1 AND employee_id = $2
                      AND device_time < $3::date::timestamp AT TIME ZONE $4) AS earlier`,
    [companyId, employeeId, hiredOn, BUSINESS_TZ],
  );
  if (rows[0]!.earlier) throw bad(t("err.org.ngayVaoLamSauCa"));
}

export interface Assignment {
  departmentId: string;
  title?: string | null;
  managerEmployeeId?: string | null;
  validFrom: string; // YYYY-MM-DD
}

/**
 * Gán đơn vị/chức danh/quản lý từ `validFrom`: đóng bản ghi đang mở (valid_to = validFrom) rồi thêm bản mới.
 * Lịch sử không bị viết lại (§11). `validFrom` không được trước bản ghi đang mở.
 */
export async function assignEmployment(
  tx: Queryable,
  actor: Actor,
  companyId: string,
  employeeId: string,
  a: Assignment,
): Promise<string> {
  await tx.query("SELECT 1 FROM employee WHERE company_id = $1 AND id = $2 FOR NO KEY UPDATE", [
    companyId,
    employeeId,
  ]);
  const open = await tx.query<{ id: string; valid_from: string }>(
    "SELECT id, valid_from FROM employment_history WHERE company_id = $1 AND employee_id = $2 AND valid_to IS NULL",
    [companyId, employeeId],
  );
  const cur = open.rows[0];
  if (cur) {
    if (a.validFrom <= cur.valid_from) {
      throw new AppError("BACKDATED_ASSIGNMENT", 422, t("err.org.ngayHieuLucPhaiSauBan"), {
        currentFrom: cur.valid_from,
      });
    }
    await tx.query("UPDATE employment_history SET valid_to = $2 WHERE id = $1", [cur.id, a.validFrom]);
  }
  const id = await insertReturningId(
    tx,
    `INSERT INTO employment_history (company_id, employee_id, department_id, title, manager_employee_id, valid_from)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [companyId, employeeId, a.departmentId, a.title ?? null, a.managerEmployeeId ?? null, a.validFrom],
  );
  await audit(tx, actor, companyId, "employment.assign", "employee", employeeId, {
    ...a,
    closed: cur?.id ?? null,
  });
  return id;
}

export interface EmploymentAt {
  departmentId: string;
  title: string | null;
  managerEmployeeId: string | null;
  validFrom: string;
  validTo: string | null;
}

/** Bản ghi công tác có hiệu lực tại ngày `date` (báo cáo lịch sử dùng đúng đơn vị lúc đó). */
export async function employmentAt(
  db: Queryable,
  companyId: string,
  employeeId: string,
  date: string,
): Promise<EmploymentAt | null> {
  const { rows } = await db.query<{
    department_id: string;
    title: string | null;
    manager_employee_id: string | null;
    valid_from: string;
    valid_to: string | null;
  }>(
    `SELECT department_id, title, manager_employee_id, valid_from, valid_to FROM employment_history
     WHERE company_id = $1 AND employee_id = $2 AND valid_from <= $3::date AND (valid_to IS NULL OR valid_to > $3::date)`,
    [companyId, employeeId, date],
  );
  const r = rows[0];
  return r
    ? {
        departmentId: r.department_id,
        title: r.title,
        managerEmployeeId: r.manager_employee_id,
        validFrom: r.valid_from,
        validTo: r.valid_to,
      }
    : null;
}
