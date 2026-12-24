// Đọc danh bạ tổ chức cho màn hình quản lý (F-001): chi nhánh, phòng ban, địa điểm, nhân viên. Mỗi hàm nhận actor và lọc phạm
// vi NGAY TRONG SQL (`scopeFilterOf`, cùng quyết định với can()) nên phân trang đúng và không trả dòng ngoài quyền.
import {
  can,
  scopeFilterOf,
  type Action,
  type ActorContext,
  type Resource,
  type ScopeFilter,
} from "../authz/index.ts";
import { openTextAsync, textColumn } from "../crypto/columns.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { localDate } from "../nen/time.ts";
import { t } from "../i18n/index.ts";

/** Trần của danh sách chọn trong biểu mẫu (không phân trang được trong <select>). */
const MAX_OPTIONS = 500;

/** Bốn tham số $1..$4 dùng chung: công ty, toàn công ty?, chi nhánh, phòng ban (đã gồm cây con). */
const scopeParams = (actor: ActorContext, f: ScopeFilter) => [
  actor.companyId,
  f.all,
  f.branchIds,
  f.departmentIds,
];

export interface BranchRow {
  id: string;
  code: string;
  name: string;
  active: boolean;
  version: number;
}

/** Chi nhánh actor quản lý được. Grant phạm vi phòng ban không gồm chi nhánh (đúng như can()). */
export async function listBranches(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
  activeOnly = false,
): Promise<Page<BranchRow>> {
  const f = scopeFilterOf(actor, "org.manage");
  const { rows } = await db.query<BranchRow>(
    `SELECT id, code, name, active, version FROM branch
      WHERE company_id = $1 AND ($2 OR id = ANY($3::uuid[])) AND (active OR NOT $6)
      ORDER BY code, id LIMIT $4 OFFSET $5`,
    [actor.companyId, f.all, f.branchIds, fetchLimit(page), page.offset, activeOnly],
  );
  return toPage(rows, page);
}

export interface DepartmentRow {
  id: string;
  code: string;
  name: string;
  branch_id: string;
  branch_name: string;
  parent_id: string | null;
  parent_name: string | null;
  active: boolean;
  version: number;
}

/** $5 null = mọi phòng ban trong phạm vi; có = đúng một phòng ban. */
const DEPARTMENTS = `SELECT d.id, d.code, d.name, d.branch_id, b.name AS branch_name, d.parent_id, p.name AS parent_name, d.active, d.version
  FROM department d JOIN branch b ON b.id = d.branch_id LEFT JOIN department p ON p.id = d.parent_id
 WHERE d.company_id = $1 AND ($2 OR d.branch_id = ANY($3::uuid[]) OR d.id = ANY($4::uuid[]))
   AND ($5::uuid IS NULL OR d.id = $5) AND (d.active OR NOT $8) ORDER BY d.code, d.id LIMIT $6 OFFSET $7`;

export async function listDepartments(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
  action: Action = "org.manage",
  activeOnly = false,
): Promise<Page<DepartmentRow>> {
  const { rows } = await db.query<DepartmentRow>(DEPARTMENTS, [
    ...scopeParams(actor, scopeFilterOf(actor, action)),
    null,
    fetchLimit(page),
    page.offset,
    activeOnly,
  ]);
  return toPage(rows, page);
}

/** Một phòng ban trong phạm vi quản lý; ngoài phạm vi hoặc không có → null (trang hiện 404). */
export async function getDepartment(
  db: Queryable,
  actor: ActorContext,
  id: string,
): Promise<DepartmentRow | null> {
  const { rows } = await db.query<DepartmentRow>(DEPARTMENTS, [
    ...scopeParams(actor, scopeFilterOf(actor, "org.manage")),
    id,
    1,
    0,
    false,
  ]);
  return rows[0] ?? null;
}

/** Lựa chọn cho <select>: chi nhánh / phòng ban ĐANG DÙNG trong phạm vi (tối đa 500 mục, theo mã). */
export async function branchOptions(db: Queryable, actor: ActorContext): Promise<BranchRow[]> {
  return (await listBranches(db, actor, { limit: MAX_OPTIONS, offset: 0 }, true)).items;
}
export async function departmentOptions(
  db: Queryable,
  actor: ActorContext,
  action: Action,
): Promise<DepartmentRow[]> {
  return (await listDepartments(db, actor, { limit: MAX_OPTIONS, offset: 0 }, action, true)).items;
}

export interface WorksiteRow {
  id: string;
  code: string;
  name: string;
  address: string | null;
  branch_id: string | null;
  branch_name: string | null;
  lat: number | null;
  lng: number | null;
  radius_m: number | null;
  active: boolean;
  version: number;
}

/** Địa điểm actor quản lý được; địa điểm không gắn chi nhánh chỉ thuộc phạm vi toàn công ty. */
export async function listWorksites(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
  id: string | null = null,
): Promise<Page<WorksiteRow>> {
  const f = scopeFilterOf(actor, "org.manage");
  const { rows } = await db.query<WorksiteRow>(
    `SELECT w.id, w.code, w.name, w.address, w.branch_id, b.name AS branch_name, w.lat, w.lng, w.radius_m, w.active, w.version
       FROM worksite w LEFT JOIN branch b ON b.id = w.branch_id
      WHERE w.company_id = $1 AND ($2 OR w.branch_id = ANY($3::uuid[])) AND ($6::uuid IS NULL OR w.id = $6)
      ORDER BY w.code, w.id LIMIT $4 OFFSET $5`,
    [actor.companyId, f.all, f.branchIds, fetchLimit(page), page.offset, id],
  );
  return toPage(rows, page);
}

/** Phòng ban làm trục phạm vi: khoá ngoại công ty bảo đảm; không thấy → 422 (id do người dùng chọn). */
export async function departmentResource(
  db: Queryable,
  companyId: string,
  departmentId: string,
): Promise<Resource & { branchId: string; departmentId: string }> {
  const { rows } = await db.query<{ branch_id: string }>(
    "SELECT branch_id FROM department WHERE company_id = $1 AND id = $2",
    [companyId, departmentId],
  );
  if (!rows[0]) throw new AppError("INVALID_REFERENCE", 422, t("err.org.thamChieuKhongHopLeHoac"));
  return { companyId, branchId: rows[0].branch_id, departmentId };
}

/**
 * Phòng ban xét phạm vi của một nhân viên: bản ghi công tác đang hiệu lực, chưa có thì bản sắp tới gần nhất — người vừa tuyển
 * (bắt đầu ngày mai) vẫn thuộc phạm vi của HR đã tạo họ. Hằng SQL, không có đầu vào; quy ước: `e` = employee, $1 = công ty,
 * $2 = hôm nay (ngày Việt Nam).
 */
export const PLACEMENT = `LEFT JOIN LATERAL (
    SELECT h.id, h.department_id, h.title, h.valid_from FROM employment_history h
     WHERE h.employee_id = e.id AND (h.valid_to IS NULL OR h.valid_to > $2::date)
     ORDER BY h.valid_from LIMIT 1) h ON true
  LEFT JOIN department d ON d.id = h.department_id`;

/** Tài nguyên cho can(): phạm vi quản lý hồ sơ/tài khoản của một nhân viên. Không có nhân viên → 404. */
export async function employeeScope(
  db: Queryable,
  companyId: string,
  employeeId: string,
  now: Date = new Date(),
): Promise<Resource> {
  const { rows } = await db.query<{ department_id: string | null; branch_id: string | null }>(
    // sql-interp-allow: PLACEMENT là hằng SQL trong tệp này, không chứa đầu vào.
    `SELECT h.department_id, d.branch_id FROM employee e ${PLACEMENT} WHERE e.company_id = $1 AND e.id = $3`,
    [companyId, localDate(now), employeeId],
  );
  if (!rows[0]) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayNhanVien"));
  return {
    companyId,
    ownerEmployeeId: employeeId,
    departmentId: rows[0].department_id,
    branchId: rows[0].branch_id,
  };
}

export interface EmployeeRow {
  id: string;
  code: string;
  full_name: string;
  department_name: string | null;
  title: string | null;
  terminated_on: string | null;
  user_id: string | null;
}

/** Nhân viên trong phạm vi `employee.manage`, theo mã. */
export async function listEmployees(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
  now: Date = new Date(),
): Promise<Page<EmployeeRow>> {
  const f = scopeFilterOf(actor, "employee.manage");
  const { rows } = await db.query<EmployeeRow>(
    // sql-interp-allow: PLACEMENT là hằng SQL trong tệp này, không chứa đầu vào.
    `SELECT e.id, e.code, e.full_name, d.name AS department_name, h.title, e.terminated_on, u.id AS user_id
       FROM employee e ${PLACEMENT} LEFT JOIN app_user u ON u.employee_id = e.id
      WHERE e.company_id = $1 AND ($3 OR d.branch_id = ANY($4::uuid[]) OR d.id = ANY($5::uuid[]))
      ORDER BY e.code, e.id LIMIT $6 OFFSET $7`,
    [actor.companyId, localDate(now), f.all, f.branchIds, f.departmentIds, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

export interface EmployeeDetail {
  id: string;
  code: string;
  fullName: string;
  workEmail: string | null;
  phone: string | null;
  hiredOn: string | null;
  terminatedOn: string | null;
  /** Phiên bản cho biểu mẫu sửa hồ sơ, cho nghỉ việc (chống ghi đè). */
  version: number;
  anonymized: boolean;
  /** Đã tới ngày nghỉ việc và hệ thống đã đóng tài khoản, bỏ ca. */
  offboarded: boolean;
  user: { id: string; disabled: boolean } | null;
  /** Mới nhất trước; bản ghi đang mở (valid_to null) là bản sẽ đóng khi phân công tiếp. */
  history: {
    id: string;
    department_name: string;
    title: string | null;
    manager_name: string | null;
    valid_from: string;
    valid_to: string | null;
  }[];
}

/** Hồ sơ một nhân viên trong phạm vi `employee.manage`; ngoài phạm vi/không có → null. */
export async function getEmployee(
  db: Queryable,
  actor: ActorContext,
  id: string,
): Promise<EmployeeDetail | null> {
  const { rows } = await db.query<{
    id: string;
    code: string;
    full_name: string;
    work_email: string | null;
    phone: string | null;
    phone_enc: string | null;
    hired_on: string | null;
    terminated_on: string | null;
    version: number;
    anonymized: boolean;
    offboarded: boolean;
    user_id: string | null;
    disabled: boolean;
  }>(
    `SELECT e.id, e.code, e.full_name, e.work_email, e.phone, e.phone_enc, e.hired_on, e.terminated_on, e.version,
            (e.anonymized_at IS NOT NULL) AS anonymized, (e.offboarded_at IS NOT NULL) AS offboarded, u.id AS user_id, (u.disabled_at IS NOT NULL) AS disabled
       FROM employee e LEFT JOIN app_user u ON u.employee_id = e.id WHERE e.company_id = $1 AND e.id = $2`,
    [actor.companyId, id],
  );
  const e = rows[0];
  if (!e || !can(actor, "employee.manage", await employeeScope(db, actor.companyId, id))) return null;
  const history = await db.query<EmployeeDetail["history"][number]>(
    `SELECT h.id, d.name AS department_name, h.title, m.full_name AS manager_name, h.valid_from, h.valid_to
       FROM employment_history h JOIN department d ON d.id = h.department_id
       LEFT JOIN employee m ON m.id = h.manager_employee_id
      WHERE h.company_id = $1 AND h.employee_id = $2 ORDER BY h.valid_from DESC LIMIT 100`,
    [actor.companyId, id],
  );
  return {
    id: e.id,
    code: e.code,
    fullName: e.full_name,
    workEmail: e.work_email,
    phone: await openTextAsync(textColumn("employee", "phone"), e.id, e),
    hiredOn: e.hired_on,
    terminatedOn: e.terminated_on,
    version: e.version,
    anonymized: e.anonymized,
    offboarded: e.offboarded,
    user: e.user_id === null ? null : { id: e.user_id, disabled: e.disabled },
    history: history.rows,
  };
}

/** Nhân viên theo mã trong công ty (biểu mẫu nhập mã thay vì liệt kê mọi người). Không có → 422 nêu đúng mã. */
export async function employeeIdByCode(db: Queryable, companyId: string, code: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "SELECT id FROM employee WHERE company_id = $1 AND code = $2",
    [companyId, code],
  );
  if (!rows[0]) throw new AppError("INVALID_REFERENCE", 422, t("err.org.khongCoMaNhanVien", { code }));
  return rows[0].id;
}
