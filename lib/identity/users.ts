// Quản trị tài khoản đăng nhập (F-001, bao-mat-2): danh sách, tạo với mật khẩu tạm, vô hiệu, đặt lại mật khẩu, cấp/thu hồi vai
// trò. Mỗi hàm TỰ kiểm quyền với tài nguyên cụ thể (`account.manage` theo chi nhánh/phòng ban của nhân viên gắn tài khoản).
// Chống leo quyền: chỉ `access.manage` cấp vai trò; HR không đặt lại mật khẩu tài khoản có vai trò ngoài ORDINARY_ROLES hoặc vai
// trò ở phạm vi HR không quản lý (chiếm tài khoản = có quyền của nó) và không vô hiệu tài khoản sysadmin. Người đang là quản lý dự án
// cũng vậy: quyền đó đến từ quan hệ, không có trong role_grant. Mật khẩu tạm chỉ nằm trong giá trị trả về.
import { randomInt } from "node:crypto";
import { appendAudit } from "../audit/index.ts";
import { requireOn } from "../attendance/scope.ts";
import { grantRole, lockSysadminChanges, ORDINARY_ROLES, revokeGrant } from "../authz/grants.ts";
import {
  can,
  scopeFilterOf,
  type ActorContext,
  type Resource,
  type Role,
  type ScopeType,
} from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { localDate } from "../nen/time.ts";
import { employeeIdByCode, employeeScope, PLACEMENT } from "../org/directory.ts";
import { t } from "../i18n/index.ts";
import { disableUser, normalizeEmail, setPassword } from "./auth.ts";
import { hashPassword } from "./password.ts";
import { createSession } from "./session.ts";

/** Người dùng đã nạp kèm mã request để ghi audit. */
export type UserActor = ActorContext & { requestId?: string | null };

// Không có nguyên âm và ký tự dễ nhầm (0/O, 1/l/I): đọc qua điện thoại được và không ghép thành từ. 4 nhóm × 5 ≈ 95 bit.
const TEMP_ALPHABET = "23456789bcdfghjkmnpqrstvwxz";

/** Mật khẩu tạm sinh ở server; bốc lại khi vô tình chứa phần tên của email (luật validateNewPassword). */
export function temporaryPassword(email: string): string {
  const local = email.split("@")[0]!.toLowerCase();
  for (;;) {
    const group = () =>
      Array.from({ length: 5 }, () => TEMP_ALPHABET[randomInt(TEMP_ALPHABET.length)]).join("");
    const v = [group(), group(), group(), group()].join("-");
    if (local.length < 4 || !v.includes(local)) return v;
  }
}

const accountResource = (db: Queryable, companyId: string, employeeId: string | null): Promise<Resource> =>
  // Tài khoản không gắn nhân viên không có chi nhánh/phòng ban → chỉ phạm vi toàn công ty quản lý được.
  employeeId === null ? Promise.resolve({ companyId }) : employeeScope(db, companyId, employeeId);

const isAccessManager = (actor: ActorContext) => can(actor, "access.manage", { companyId: actor.companyId });

export interface UserRow {
  id: string;
  email: string;
  display_name: string;
  employee_code: string | null;
  disabled: boolean;
  must_change_password: boolean;
  roles: Role[];
}

/** Tài khoản trong phạm vi `account.manage`, theo tên hiển thị. */
export async function listUsers(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
  now: Date = new Date(),
): Promise<Page<UserRow>> {
  const f = scopeFilterOf(actor, "account.manage");
  const { rows } = await db.query<UserRow>(
    // sql-interp-allow: PLACEMENT là hằng SQL của lib/org/directory.ts, không chứa đầu vào.
    `SELECT u.id, u.email, u.display_name, e.code AS employee_code, (u.disabled_at IS NOT NULL) AS disabled,
            u.must_change_password,
            ARRAY(SELECT DISTINCT g.role FROM role_grant g WHERE g.user_id = u.id AND g.revoked_at IS NULL
                     AND (g.valid_to IS NULL OR g.valid_to > $8) ORDER BY g.role) AS roles
       FROM app_user u LEFT JOIN employee e ON e.id = u.employee_id ${PLACEMENT}
      WHERE u.company_id = $1 AND ($3 OR d.branch_id = ANY($4::uuid[]) OR d.id = ANY($5::uuid[]))
      ORDER BY u.display_name, u.id LIMIT $6 OFFSET $7`,
    [
      actor.companyId,
      localDate(now),
      f.all,
      f.branchIds,
      f.departmentIds,
      fetchLimit(page),
      page.offset,
      now,
    ],
  );
  return toPage(rows, page);
}

export interface GrantRow {
  id: string;
  role: Role;
  scope_type: ScopeType;
  scope_name: string | null;
  valid_from: Date;
  valid_to: Date | null;
}
export interface UserDetail {
  id: string;
  email: string;
  displayName: string;
  employee: { id: string; code: string } | null;
  disabled: boolean;
  mustChangePassword: boolean;
  /** Vai trò đang hoặc sắp có hiệu lực. */
  grants: GrantRow[];
  /** Thao tác actor làm được — cùng hàm quyết định với server, chỉ để ẩn/hiện biểu mẫu. */
  canReset: boolean;
  canDisable: boolean;
}

/** Một tài khoản trong phạm vi `account.manage`; ngoài phạm vi hoặc không có → null (trang hiện 404). */
export async function getUser(db: Queryable, actor: ActorContext, id: string): Promise<UserDetail | null> {
  const { rows } = await db.query<{
    id: string;
    email: string;
    display_name: string;
    employee_id: string | null;
    code: string | null;
    disabled: boolean;
    must_change_password: boolean;
  }>(
    `SELECT u.id, u.email, u.display_name, u.employee_id, e.code, (u.disabled_at IS NOT NULL) AS disabled, u.must_change_password
       FROM app_user u LEFT JOIN employee e ON e.id = u.employee_id WHERE u.company_id = $1 AND u.id = $2`,
    [actor.companyId, id],
  );
  const u = rows[0];
  if (!u || !can(actor, "account.manage", await accountResource(db, actor.companyId, u.employee_id)))
    return null;
  const grants = await db.query<GrantRow>(
    `SELECT g.id, g.role, g.scope_type, COALESCE(b.name, d.name, p.name) AS scope_name, g.valid_from, g.valid_to
       FROM role_grant g LEFT JOIN branch b ON b.id = g.scope_id LEFT JOIN department d ON d.id = g.scope_id
       LEFT JOIN project p ON p.id = g.scope_id
      WHERE g.company_id = $1 AND g.user_id = $2 AND g.revoked_at IS NULL AND (g.valid_to IS NULL OR g.valid_to > now())
      ORDER BY g.created_at, g.id LIMIT 200`,
    [actor.companyId, id],
  );
  const held = await heldGrants(db, actor.companyId, id);
  const manages = await managesProject(db, actor.companyId, u.employee_id);
  const other = !u.disabled && u.id !== actor.userId;
  return {
    id: u.id,
    email: u.email,
    displayName: u.display_name,
    employee: u.employee_id === null ? null : { id: u.employee_id, code: u.code ?? "" },
    disabled: u.disabled,
    mustChangePassword: u.must_change_password,
    grants: grants.rows,
    canReset: other && mayReset(actor, held, manages),
    canDisable: other && mayDisable(actor, held),
  };
}

interface HeldGrant {
  role: Role;
  scopeType: ScopeType;
  /** Nơi vai trò có hiệu lực, dạng tài nguyên cho can(); phạm vi công ty/self chỉ có companyId. */
  scope: Resource;
}

/** Vai trò đang HOẶC sắp có hiệu lực (valid_from tương lai): đặt mật khẩu hôm nay, mai có quyền. */
async function heldGrants(db: Queryable, companyId: string, userId: string): Promise<HeldGrant[]> {
  const { rows } = await db.query<{
    role: Role;
    scope_type: ScopeType;
    scope_id: string | null;
    branch_id: string | null;
  }>(
    `SELECT g.role, g.scope_type, g.scope_id, d.branch_id FROM role_grant g
       LEFT JOIN department d ON g.scope_type = 'department' AND d.id = g.scope_id
      WHERE g.user_id = $1 AND g.revoked_at IS NULL AND (g.valid_to IS NULL OR g.valid_to > now())`,
    [userId],
  );
  return rows.map((r) => ({
    role: r.role,
    scopeType: r.scope_type,
    scope: {
      companyId,
      branchId: r.scope_type === "branch" ? r.scope_id : r.branch_id,
      departmentId: r.scope_type === "department" ? r.scope_id : null,
      projectId: r.scope_type === "project" ? r.scope_id : null,
    },
  }));
}

/**
 * Nhân viên là quản lý của dự án nào đó. Tính MỌI trạng thái: `projectAccess` không xét trạng thái và người quản lý mở lại được dự án
 * đã đóng. Đọc SAU khi khoá dòng `app_user`/`employee`: `requireAssignableManager` (lib/work/tasks.ts) khoá cùng dòng trước khi giao.
 */
async function managesProject(db: Queryable, companyId: string, employeeId: string | null): Promise<boolean> {
  if (employeeId === null) return false;
  const { rowCount } = await db.query(
    "SELECT 1 FROM project WHERE company_id = $1 AND manager_employee_id = $2 LIMIT 1",
    [companyId, employeeId],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Người biết mật khẩu tạm dùng được mọi quyền của tài khoản → HR chỉ đặt lại khi MỌI vai trò là vai trò thường VÀ nằm trọn
 * trong phạm vi `account.manage` của HR (trưởng nhóm ở chi nhánh khác thì không). `self` theo chính nhân viên, đã xét ở đích.
 * Quản lý dự án (`manages`) là quyền HR không có. Người nghiệm thu việc thì không tính: chỉ quyết định được việc đã giao cho họ.
 */
const mayReset = (actor: ActorContext, held: readonly HeldGrant[], manages: boolean) =>
  isAccessManager(actor) ||
  (!manages &&
    held.every(
      (g) =>
        ORDINARY_ROLES.includes(g.role) && (g.scopeType === "self" || can(actor, "account.manage", g.scope)),
    ));
/** Vô hiệu không trao quyền cho ai: HR vô hiệu được mọi người trong phạm vi, trừ quản trị hệ thống. */
const mayDisable = (actor: ActorContext, held: readonly HeldGrant[]) =>
  isAccessManager(actor) || held.every((g) => g.role !== "sysadmin");

export interface NewUser {
  email: string;
  displayName: string;
  /** Mã nhân viên gắn với tài khoản; null = tài khoản không gắn hồ sơ (chỉ phạm vi toàn công ty tạo được). */
  employeeCode: string | null;
}

/** Tạo tài khoản CHƯA có vai trò nào, mật khẩu tạm phải đổi ở lần đăng nhập đầu. */
export async function createUser(
  tx: Queryable,
  actor: UserActor,
  input: NewUser,
  now: Date = new Date(),
): Promise<{ id: string; temporaryPassword: string }> {
  const { companyId } = actor;
  const email = normalizeEmail(input.email);
  let employeeId: string | null = null;
  if (input.employeeCode === null)
    await requireOn(tx, actor, "account.manage", { companyId }, { type: "company", id: companyId });
  else {
    employeeId = await employeeIdByCode(tx, companyId, input.employeeCode);
    const res = await employeeScope(tx, companyId, employeeId, now);
    await requireOn(tx, actor, "account.manage", res, { type: "employee", id: employeeId });
    // Khoá dòng nhân viên: hai người cùng tạo tài khoản cho một nhân viên thì người sau nhận 409 rõ ràng.
    const e = await tx.query<{ terminated: boolean; has_user: boolean }>(
      `SELECT COALESCE(e.terminated_on <= $3::date, false) AS terminated,
              EXISTS (SELECT 1 FROM app_user u WHERE u.employee_id = e.id) AS has_user
         FROM employee e WHERE e.company_id = $1 AND e.id = $2 FOR UPDATE`,
      [companyId, employeeId, localDate(now)],
    );
    if (e.rows[0]!.terminated)
      throw new AppError("EMPLOYEE_TERMINATED", 422, t("err.identity.nhanVienDaNghi"));
    if (e.rows[0]!.has_user) throw new AppError("DUPLICATE", 409, t("err.identity.nhanVienDaCoTaiKhoan"));
    if (!isAccessManager(actor) && (await managesProject(tx, companyId, employeeId)))
      throw tooPrivileged(t("err.identity.chiQuanTriTaoChoQuanLyDuAn"), { type: "employee", id: employeeId });
  }
  const password = temporaryPassword(email);
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO app_user (email, display_name, password_hash, company_id, employee_id, must_change_password)
     VALUES ($1, $2, $3, $4, $5, true) ON CONFLICT DO NOTHING RETURNING id`,
    [email, input.displayName, await hashPassword(password), companyId, employeeId],
  );
  const id = rows[0]?.id;
  if (!id) throw new AppError("DUPLICATE", 409, t("err.identity.emailDaDuocDung"));
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId,
    action: "user.create",
    objectType: "app_user",
    objectId: id,
    after: { employee_id: employeeId },
    requestId: actor.requestId ?? null,
  });
  return { id, temporaryPassword: password };
}

/**
 * Khoá tài khoản đích và kiểm `account.manage` trên phạm vi của nó. Thứ tự khoá: khoá sysadmin của công ty TRƯỚC, app_user SAU
 * (lockSysadminChanges). Đọc vai trò SAU khi khoá: grantRole/revokeGrant cũng khoá dòng này nên không đổi vai trò xen giữa.
 */
async function lockTarget(tx: Queryable, actor: UserActor, userId: string) {
  await lockSysadminChanges(tx, actor.companyId);
  const { rows } = await tx.query<{ email: string; employee_id: string | null; disabled: boolean }>(
    `SELECT email, employee_id, (disabled_at IS NOT NULL) AS disabled FROM app_user
      WHERE company_id = $1 AND id = $2 FOR UPDATE`,
    [actor.companyId, userId],
  );
  const u = rows[0];
  if (!u) throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThayTaiKhoan"));
  const object = { type: "app_user", id: userId };
  await requireOn(
    tx,
    actor,
    "account.manage",
    await accountResource(tx, actor.companyId, u.employee_id),
    object,
  );
  return {
    ...u,
    held: await heldGrants(tx, actor.companyId, userId),
    manages: await managesProject(tx, actor.companyId, u.employee_id),
    object,
  };
}

const tooPrivileged = (message: string, object: { type: string; id: string }) =>
  new AppError("FORBIDDEN", 403, message, { action: "access.manage", object });

/** Vô hiệu tài khoản trong phạm vi. Giữ chốt LAST_SYSADMIN (ở disableUser). */
export async function disableAccount(
  tx: Queryable,
  actor: UserActor,
  userId: string,
  reason: string,
): Promise<void> {
  const u = await lockTarget(tx, actor, userId);
  if (userId === actor.userId) throw new AppError("SELF_ACCOUNT", 409, t("err.identity.khongTuVoHieu"));
  if (!mayDisable(actor, u.held)) throw tooPrivileged(t("err.identity.chiQuanTriVoHieuSysadmin"), u.object);
  await disableUser(tx, actor.userId, userId, reason);
}

/** Cho nghỉ việc cũng vô hiệu tài khoản: cùng luật chống leo quyền với disableAccount. Người gọi đã khoá dòng `app_user`. */
export async function requireMayDisable(tx: Queryable, actor: UserActor, userId: string): Promise<void> {
  if (!mayDisable(actor, await heldGrants(tx, actor.companyId, userId)))
    throw tooPrivileged(t("err.identity.chiQuanTriChoNghiSysadmin"), { type: "app_user", id: userId });
}

/** Kiểm trước (không khoá lâu) để người không đủ quyền nhận 403 mà không phải nhập đúng mật khẩu của mình. */
export async function requireReset(tx: Queryable, actor: UserActor, userId: string) {
  const u = await lockTarget(tx, actor, userId);
  if (userId === actor.userId) throw new AppError("SELF_ACCOUNT", 409, t("err.identity.tuDoiMatKhauOCaNhan"));
  if (!mayReset(actor, u.held, u.manages))
    throw tooPrivileged(t("err.identity.chiQuanTriDatLaiMatKhau"), u.object);
  if (u.disabled) throw new AppError("INVALID_STATE", 409, t("err.identity.taiKhoanDaVoHieu"));
  return u;
}

/** Đặt lại mật khẩu người khác. Người gọi PHẢI chạy trong `withReauth` (đường chiếm tài khoản). Trả mật khẩu tạm. */
export async function resetPassword(tx: Queryable, actor: UserActor, userId: string): Promise<string> {
  const u = await requireReset(tx, actor, userId);
  const password = temporaryPassword(u.email);
  await setPassword(tx, actor, userId, password, { temporary: true });
  return password;
}

/**
 * Chính chủ đổi mật khẩu của mình (chủ thể = actor, không nhận id). Người gọi PHẢI chạy trong `withReauth`. Mọi phiên và thử
 * thách TOTP cũ bị huỷ, rồi cấp phiên MỚI cho thiết bị này: request vừa qua mật khẩu + TOTP (nếu bật). Trả token phiên.
 * `shared`/`sharedUntil` lấy từ phiên đang dùng: máy dùng chung vẫn là máy dùng chung và không được thêm 8 giờ.
 */
export async function changeOwnPassword(
  tx: Queryable,
  actor: UserActor,
  password: string,
  meta: { userAgent: string | null; ip: string; shared: boolean; sharedUntil: Date },
  now: Date = new Date(),
): Promise<string> {
  await setPassword(tx, actor, actor.userId, password);
  const { rows } = await tx.query<{ totp: boolean }>(
    "SELECT (totp_enabled_at IS NOT NULL) AS totp FROM app_user WHERE id = $1",
    [actor.userId],
  );
  const s = await createSession(tx, actor.userId, { ...meta, mfaAt: rows[0]?.totp ? now : null }, now);
  return s.token;
}

export interface NewGrant {
  userId: string;
  role: Role;
  scopeType: ScopeType;
  scopeId: string | null;
  validTo: Date | null;
}

/** Cấp vai trò (`access.manage`, kiểm trong grantRole). Vai trò + phạm vi đang có sẵn → 409, tránh thu hồi một mà còn một. */
export async function addGrant(tx: Queryable, actor: UserActor, g: NewGrant): Promise<string> {
  const { companyId } = actor;
  await requireOn(tx, actor, "access.manage", { companyId }, { type: "app_user", id: g.userId });
  const u = await tx.query(
    "SELECT 1 FROM app_user WHERE company_id = $1 AND id = $2 AND disabled_at IS NULL AND NOT employment_ended(employee_id, now()) FOR UPDATE",
    [companyId, g.userId],
  );
  if (u.rowCount === 0) throw new AppError("NOT_FOUND", 404, t("err.identity.khongTimThayTaiKhoanDang"));
  const dup = await tx.query(
    `SELECT 1 FROM role_grant WHERE user_id = $1 AND role = $2 AND scope_type = $3 AND scope_id IS NOT DISTINCT FROM $4::uuid
        AND revoked_at IS NULL AND (valid_to IS NULL OR valid_to > now())`,
    [g.userId, g.role, g.scopeType, g.scopeId],
  );
  if ((dup.rowCount ?? 0) > 0) throw new AppError("DUPLICATE", 409, t("err.authz.daCoVaiTroNay"));
  return grantRole(tx, actor, companyId, g);
}

export const removeGrant = (tx: Queryable, actor: UserActor, grantId: string, reason: string) =>
  revokeGrant(tx, actor, actor.companyId, grantId, reason);

export interface ScopeOption {
  value: string;
  kind: "branch" | "department" | "project";
  name: string;
}

/** Phạm vi cấp được (chỉ người có `access.manage`): `<loại>:<id>`, tối đa 500 mục mỗi loại. */
export async function grantScopeOptions(db: Queryable, actor: ActorContext): Promise<ScopeOption[]> {
  if (!isAccessManager(actor)) return [];
  const { rows } = await db.query<ScopeOption>(
    `(SELECT 'branch:' || id AS value, 'branch' AS kind, name FROM branch WHERE company_id = $1 AND active ORDER BY name, id LIMIT 500)
     UNION ALL
     (SELECT 'department:' || id, 'department', name FROM department WHERE company_id = $1 AND active ORDER BY name, id LIMIT 500)
     UNION ALL
     (SELECT 'project:' || id, 'project', name FROM project WHERE company_id = $1 ORDER BY name, id LIMIT 500)`,
    [actor.companyId],
  );
  return rows;
}
