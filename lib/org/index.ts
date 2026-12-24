// Tổ chức (F-001): công ty, chi nhánh, phòng ban (cây), địa điểm, nhân viên, lịch sử công tác theo khoảng hiệu lực.
// Hàm nhận `tx` của giao dịch và actor (để ghi audit); kiểm quyền nằm ở lớp gọi (`can()`), không ở đây —
// `check:lib-writes` (AUD-SEC-005) chặn tệp gọi hàm ghi mà không kiểm quyền.
import { randomUUID } from "node:crypto";
import { worksiteHasOpenShifts } from "../attendance/shifts.ts";
import { appendAudit, maskedDiff } from "../audit/index.ts";
import { openTextAsync, sealTextAsync, textColumn } from "../crypto/columns.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { BUSINESS_TZ, localDate } from "../nen/time.ts";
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
  await requireActiveBranch(tx, companyId, input.branchId);
  if (input.parentId) await requireActiveDepartment(tx, companyId, input.parentId);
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
  if (parentId !== null) await requireActiveDepartment(tx, companyId, parentId);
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
  if (input.branchId) await requireActiveBranch(tx, companyId, input.branchId);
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

// ---- Sửa, ngừng dùng đơn vị ------------------------------------------------------------------------------------------
// Mã không đổi được (báo cáo, dữ liệu nhập dùng mã). Ngừng dùng khoá dòng đơn vị FOR UPDATE rồi mới đếm người dùng nó; mọi nơi gắn
// thêm vào đơn vị giữ FOR KEY SHARE qua `requireActive*`, nên bên nào tới sau cũng thấy kết quả của bên trước.

const inUse = (message: string) => new AppError("IN_USE", 409, message);
const staleUnit = () => new AppError("VERSION_CONFLICT", 409, t("err.org.duLieuDaDoi"));

export async function requireActiveBranch(tx: Queryable, companyId: string, branchId: string): Promise<void> {
  const { rows } = await tx.query<{ active: boolean }>(
    "SELECT active FROM branch WHERE company_id = $1 AND id = $2 FOR KEY SHARE",
    [companyId, branchId],
  );
  if (rows[0] === undefined)
    throw new AppError("INVALID_REFERENCE", 422, t("err.org.thamChieuKhongHopLeHoac"));
  if (!rows[0].active) throw new AppError("INVALID_REFERENCE", 422, t("err.org.chiNhanhNgungDung"));
}

export async function requireActiveDepartment(
  tx: Queryable,
  companyId: string,
  departmentId: string,
): Promise<void> {
  const { rows } = await tx.query<{ active: boolean }>(
    "SELECT active FROM department WHERE company_id = $1 AND id = $2 FOR KEY SHARE",
    [companyId, departmentId],
  );
  if (rows[0] === undefined)
    throw new AppError("INVALID_REFERENCE", 422, t("err.org.thamChieuKhongHopLeHoac"));
  if (!rows[0].active) throw new AppError("INVALID_REFERENCE", 422, t("err.org.phongBanNgungDung"));
}

/** Ghi audit chỉ các trường đổi, có giá trị trước và sau. Không gì đổi → false, không ghi. */
async function auditUnitChange(
  tx: Queryable,
  actor: Actor,
  companyId: string,
  type: "branch" | "department" | "worksite",
  id: string,
  cur: Record<string, unknown>,
  next: Record<string, unknown>,
): Promise<void> {
  const changed = Object.keys(next).filter((k) => next[k] !== cur[k]);
  const only = (v: Record<string, unknown>) => Object.fromEntries(changed.map((k) => [k, v[k]]));
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId,
    action: `${type}.update`,
    objectType: type,
    objectId: id,
    before: only(cur),
    after: only(next),
    requestId: actor.requestId ?? null,
  });
}
const same = (cur: Record<string, unknown>, next: Record<string, unknown>) =>
  Object.keys(next).every((k) => next[k] === cur[k]);

export interface UnitChange {
  name: string;
  active: boolean;
}

export async function updateBranch(
  tx: Queryable,
  actor: Actor,
  companyId: string,
  id: string,
  version: number,
  next: UnitChange,
): Promise<void> {
  const { rows } = await tx.query<{ version: number; name: string; active: boolean }>(
    "SELECT version, name, active FROM branch WHERE company_id = $1 AND id = $2 FOR UPDATE",
    [companyId, id],
  );
  const cur = rows[0];
  if (!cur) throw new AppError("NOT_FOUND", 404, t("err.org.khongTimThayChiNhanh"));
  if (cur.version !== version) throw staleUnit();
  if (same({ ...cur }, { ...next })) return;
  if (cur.active && !next.active) {
    const used = await tx.query(
      `SELECT 1 FROM department WHERE company_id = $1 AND branch_id = $2 AND active
       UNION ALL SELECT 1 FROM worksite WHERE company_id = $1 AND branch_id = $2 AND active LIMIT 1`,
      [companyId, id],
    );
    if (used.rows.length > 0) throw inUse(t("err.org.chiNhanhConDung"));
  }
  await tx.query("UPDATE branch SET name = $3, active = $4 WHERE company_id = $1 AND id = $2", [
    companyId,
    id,
    next.name,
    next.active,
  ]);
  await auditUnitChange(tx, actor, companyId, "branch", id, { ...cur }, { ...next });
}

export async function updateDepartment(
  tx: Queryable,
  actor: Actor,
  companyId: string,
  id: string,
  version: number,
  next: UnitChange,
  now: Date = new Date(),
): Promise<void> {
  const { rows } = await tx.query<{
    version: number;
    name: string;
    active: boolean;
    branch_id: string;
    parent_id: string | null;
  }>(
    "SELECT version, name, active, branch_id, parent_id FROM department WHERE company_id = $1 AND id = $2 FOR UPDATE",
    [companyId, id],
  );
  const cur = rows[0];
  if (!cur) throw new AppError("NOT_FOUND", 404, t("err.org.khongTimThayPhongBan"));
  if (cur.version !== version) throw staleUnit();
  if (same({ ...cur }, { ...next })) return;
  if (cur.active && !next.active) {
    const child = await tx.query(
      "SELECT 1 FROM department WHERE company_id = $1 AND parent_id = $2 AND active LIMIT 1",
      [companyId, id],
    );
    if (child.rows.length > 0) throw inUse(t("err.org.phongBanConCapDuoi"));
    // Người đã nghỉ việc giữ phân công cuối trong lịch sử: không tính, không thì phòng ban đó không bao giờ ngừng được.
    const people = await tx.query(
      `SELECT 1 FROM employment_history h JOIN employee e ON e.id = h.employee_id
        WHERE h.company_id = $1 AND h.department_id = $2 AND (h.valid_to IS NULL OR h.valid_to > $3::date)
          AND (e.terminated_on IS NULL OR e.terminated_on > $3::date) LIMIT 1`,
      [companyId, id, localDate(now)],
    );
    if (people.rows.length > 0) throw inUse(t("err.org.phongBanConNguoi"));
  }
  if (!cur.active && next.active) {
    await requireActiveBranch(tx, companyId, cur.branch_id);
    if (cur.parent_id !== null) await requireActiveDepartment(tx, companyId, cur.parent_id);
  }
  await tx.query("UPDATE department SET name = $3, active = $4 WHERE company_id = $1 AND id = $2", [
    companyId,
    id,
    next.name,
    next.active,
  ]);
  await auditUnitChange(tx, actor, companyId, "department", id, { ...cur }, { ...next });
}

export interface WorksiteChange extends UnitChange {
  branch_id: string | null;
  address: string | null;
  lat: number | null;
  lng: number | null;
  radius_m: number | null;
}

/** `authorizeOn`: người gọi kiểm quyền trên chi nhánh hiện tại, SAU khi dòng đã khoá (chi nhánh của địa điểm đổi được). */
export async function updateWorksite(
  tx: Queryable,
  actor: Actor,
  companyId: string,
  id: string,
  version: number,
  next: WorksiteChange,
  authorizeOn: (branchId: string | null) => Promise<void>,
  now: Date = new Date(),
): Promise<void> {
  const { rows } = await tx.query<WorksiteChange & { version: number }>(
    `SELECT version, name, active, branch_id, address, lat, lng, radius_m
       FROM worksite WHERE company_id = $1 AND id = $2 FOR UPDATE`,
    [companyId, id],
  );
  const cur = rows[0];
  if (!cur) throw new AppError("NOT_FOUND", 404, t("err.org.khongTimThayDiaDiem"));
  await authorizeOn(cur.branch_id);
  if (cur.version !== version) throw staleUnit();
  if (same({ ...cur }, { ...next })) return;
  if (cur.active && !next.active && (await worksiteHasOpenShifts(tx, companyId, id, now)))
    throw inUse(t("err.org.diaDiemConCa"));
  if (next.branch_id !== null && (next.branch_id !== cur.branch_id || (!cur.active && next.active)))
    await requireActiveBranch(tx, companyId, next.branch_id);
  await tx.query(
    `UPDATE worksite SET name = $3, active = $4, branch_id = $5, address = $6, lat = $7, lng = $8, radius_m = $9
      WHERE company_id = $1 AND id = $2`,
    [companyId, id, next.name, next.active, next.branch_id, next.address, next.lat, next.lng, next.radius_m],
  );
  await auditUnitChange(tx, actor, companyId, "worksite", id, { ...cur }, { ...next });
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
  await requireActiveDepartment(tx, companyId, a.departmentId);
  if (a.managerEmployeeId) {
    const gone = await tx.query(
      "SELECT 1 FROM employee WHERE company_id = $1 AND id = $2 AND terminated_on <= $3::date",
      [companyId, a.managerEmployeeId, a.validFrom],
    );
    if (gone.rows.length > 0) throw new AppError("INVALID_REFERENCE", 422, t("err.org.quanLyDaNghi"));
  }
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

/**
 * Huỷ phân công chưa tới ngày hiệu lực (nhập nhầm): xoá bản đó và mở lại bản trước. Quản lý ở bản trước ĐÃ nghỉ tính tới hôm nay thì bản
 * trước dừng ở ngày họ nghỉ, từ đó là bản cùng nơi, không quản lý: từ chối như lúc phân công thì HR kẹt với lịch nhập nhầm. Ngày nghỉ còn ở
 * tương lai thì mở lại nguyên: tách ở đó lại thành một lịch tương lai, HR không nhập được ngày gần hơn; bàn giao nghỉ việc vẫn nhắc đổi quản lý. Phân công đã có hiệu lực thì
 * không huỷ được, chỉ phân công tiếp. `authorizeOn`: người gọi kiểm quyền trên hai phòng ban liên quan, SAU khi đã khoá dòng nhân viên.
 */
export async function cancelAssignment(
  tx: Queryable,
  actor: Actor,
  companyId: string,
  employeeId: string,
  currentId: string,
  reason: string,
  authorizeOn: (departmentIds: string[]) => Promise<void>,
  now: Date = new Date(),
): Promise<{ validFrom: string }> {
  await tx.query("SELECT 1 FROM employee WHERE company_id = $1 AND id = $2 FOR NO KEY UPDATE", [
    companyId,
    employeeId,
  ]);
  const { rows } = await tx.query<{
    id: string;
    department_id: string;
    title: string | null;
    manager_employee_id: string | null;
    valid_from: string;
    valid_to: string | null;
  }>(
    `SELECT id, department_id, title, manager_employee_id, valid_from, valid_to FROM employment_history
      WHERE company_id = $1 AND employee_id = $2 ORDER BY valid_from DESC LIMIT 2`,
    [companyId, employeeId],
  );
  const [cur, prev] = rows;
  await authorizeOn(rows.map((r) => r.department_id));
  if (cur?.valid_to !== null || cur.id !== currentId) throw staleUnit();
  const today = localDate(now);
  if (cur.valid_from <= today || prev?.valid_to !== cur.valid_from)
    throw new AppError("INVALID_STATE", 409, t("err.org.khongHuyDuocPhanCong"));
  await tx.query("DELETE FROM employment_history WHERE id = $1", [cur.id]);
  const gone = await tx.query<{ terminated_on: string }>(
    "SELECT terminated_on FROM employee WHERE company_id = $1 AND id = $2 AND terminated_on <= $3::date",
    [companyId, prev.manager_employee_id, today],
  );
  const managerLeft = gone.rows[0]?.terminated_on ?? null;
  const split = managerLeft !== null && managerLeft > prev.valid_from;
  await tx.query(
    "UPDATE employment_history SET valid_to = $2, manager_employee_id = CASE WHEN $3 THEN NULL ELSE manager_employee_id END WHERE id = $1",
    [prev.id, split ? managerLeft : null, managerLeft !== null && !split],
  );
  if (split)
    await tx.query(
      `INSERT INTO employment_history (company_id, employee_id, department_id, title, valid_from) VALUES ($1, $2, $3, $4, $5)`,
      [companyId, employeeId, prev.department_id, prev.title, managerLeft],
    );
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId,
    action: "employment.cancel",
    objectType: "employee",
    objectId: employeeId,
    before: cur,
    after: { reopened: prev.id, managerLeft },
    reason,
    requestId: actor.requestId ?? null,
  });
  return { validFrom: cur.valid_from };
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
