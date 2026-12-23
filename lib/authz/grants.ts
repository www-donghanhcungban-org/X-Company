// Cấp/thu hồi quyền (access.manage — sysadmin). Mỗi thay đổi tăng app_user.auth_version và huỷ mọi phiên đang mở của người đó (đổi đặc quyền → ID phiên mới, BE-AUTH-004).
import { appendAudit } from "../audit/index.ts";
import type { Queryable } from "../db/index.ts";
import { destroyUserSessions } from "../identity/session.ts";
import { AppError } from "../nen/app-error.ts";
import {
  can,
  isSystemActor,
  ROLES,
  type ActorContext,
  type Role,
  type ScopeType,
  type SystemActor,
} from "./index.ts";
import { t } from "../i18n/index.ts";

const SCOPE_TABLE: Partial<Record<ScopeType, string>> = {
  branch: "branch",
  department: "department",
  project: "project",
};

/**
 * Vai trò "thường": người không có `access.manage` (HR) được đặt lại mật khẩu của tài khoản CHỈ mang các vai trò này trong phạm
 * vi của họ, và tài khoản còn mật khẩu tạm chỉ nhận được các vai trò này ở phạm vi `self`. Vai trò khác mở quyền mà HR không có → chiếm tài khoản = leo quyền.
 */
export const ORDINARY_ROLES: readonly Role[] = ["employee", "team_lead"];

/** Người dùng đã nạp (`loadActor`) hoặc actor hệ thống tường minh. */
export type GrantActor = (ActorContext & { requestId?: string | null }) | SystemActor;

/** AUD-SEC-005: tự kiểm `access.manage` ở server, không trông vào lớp gọi. Đồng bộ — không thể quên await. */
function requireAccessManage(
  actor: GrantActor,
  companyId: string,
  object: { type: string; id: string },
): void {
  if (isSystemActor(actor)) return;
  if (can(actor, "access.manage", { companyId })) return;
  throw new AppError("FORBIDDEN", 403, t("err.shared.banKhongCoQuyenThucHien"), {
    action: "access.manage",
    object,
  });
}

export interface GrantInput {
  userId: string;
  role: Role;
  scopeType: ScopeType;
  scopeId?: string | null;
  validFrom?: Date;
  validTo?: Date | null;
}

export async function grantRole(
  tx: Queryable,
  actor: GrantActor,
  companyId: string,
  g: GrantInput,
): Promise<string> {
  requireAccessManage(actor, companyId, { type: "app_user", id: g.userId });
  if (!ROLES.includes(g.role)) throw new AppError("INVALID_ROLE", 422, t("err.authz.vaiTroKhongHopLe"));
  const needsId = g.scopeType !== "company" && g.scopeType !== "self";
  if (needsId !== !!g.scopeId) throw new AppError("INVALID_SCOPE", 422, t("err.authz.phamViVaMaPhamVi"));
  const table = SCOPE_TABLE[g.scopeType];
  if (table) {
    // sql-interp-allow: `table` lấy từ SCOPE_TABLE (hằng "branch"/"department"/"project"), không bao giờ từ đầu vào.
    const ok = await tx.query(`SELECT 1 FROM ${table} WHERE company_id = $1 AND id = $2`, [
      companyId,
      g.scopeId,
    ]);
    if (ok.rowCount === 0) throw new AppError("INVALID_SCOPE", 422, t("err.authz.phamViKhongThuocCongTy"));
  }
  // Khoá dòng: không cấp vai trò xen giữa lúc người khác đang đặt mật khẩu tạm cho chính tài khoản này.
  const u = await tx.query<{ must_change_password: boolean }>(
    "SELECT must_change_password FROM app_user WHERE company_id = $1 AND id = $2 FOR UPDATE",
    [companyId, g.userId],
  );
  if (!u.rows[0]) throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThayTaiKhoan"));
  // Người cấp mật khẩu tạm (có thể là HR) còn biết mật khẩu: cấp vai trò lúc này là trao vai trò cho cả người đó. Không biết
  // phạm vi của người cấp mật khẩu nên chỉ nhận `self` (trưởng nhóm chi nhánh khác cũng là quyền họ không có).
  if (u.rows[0].must_change_password && !(ORDINARY_ROLES.includes(g.role) && g.scopeType === "self"))
    throw new AppError("PASSWORD_CHANGE_PENDING", 409, t("err.authz.taiKhoanConMatKhauTam"));
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO role_grant (company_id, user_id, role, scope_type, scope_id, valid_from, valid_to, granted_by)
     VALUES ($1, $2, $3, $4, $5, COALESCE($6, now()), $7, $8) RETURNING id`,
    [
      companyId,
      g.userId,
      g.role,
      g.scopeType,
      g.scopeId ?? null,
      g.validFrom ?? null,
      g.validTo ?? null,
      actor.userId,
    ],
  );
  const id = rows[0]!.id;
  await tx.query("UPDATE app_user SET auth_version = auth_version + 1 WHERE id = $1", [g.userId]);
  await destroyUserSessions(tx, g.userId); // đổi đặc quyền → ID phiên cũ vô hiệu, phải đăng nhập lại (BE-AUTH-004)
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId,
    action: "grant.create",
    objectType: "role_grant",
    objectId: id,
    after: g,
    requestId: actor.requestId ?? null,
  });
  return id;
}

/**
 * Grant sysadmin còn hiệu lực ngay lúc này (cùng điều kiện với `loadActor`) của tài khoản chưa bị vô hiệu, phạm vi
 * `company` — chỉ grant đó cho `access.manage` (`can(actor, "access.manage", { companyId })` không khớp phạm vi
 * chi nhánh/phòng ban/dự án; review PR #73).
 */
const EFFECTIVE_SYSADMIN = `g.role = 'sysadmin' AND g.scope_type = 'company' AND g.revoked_at IS NULL
  AND g.valid_from <= now() AND (g.valid_to IS NULL OR g.valid_to > now())
  AND EXISTS (SELECT 1 FROM app_user u WHERE u.id = g.user_id AND u.disabled_at IS NULL AND NOT employment_ended(u.employee_id, now()))`;

/**
 * Sysadmin còn lại sau thao tác: chưa có lịch nghỉ việc (kể cả ngày ở tương lai) và grant còn hạn tới lúc thao tác có hiệu lực ($3).
 * Thiếu hai điều này thì công ty mất người quản trị khi ngày đó tới dù hôm nay còn hai người (S-ID-35).
 */
// sql-interp-allow: EFFECTIVE_SYSADMIN là hằng SQL ngay phía trên, không chứa đầu vào.
const REMAINING_SYSADMIN = `${EFFECTIVE_SYSADMIN} AND (g.valid_to IS NULL OR g.valid_to > $3::timestamptz)
  AND NOT EXISTS (SELECT 1 FROM app_user u JOIN employee e ON e.id = u.employee_id
                   WHERE u.id = g.user_id AND e.terminated_on IS NOT NULL)`;

/**
 * Khoá tuần tự hoá mọi thao tác có thể làm công ty mất sysadmin cuối. THỨ TỰ KHOÁ: khoá này TRƯỚC, dòng `app_user` SAU — giao dịch
 * nào sẽ gọi `assertSysadminRemains` mà cần khoá `app_user` thì lấy khoá này trước (AUD-DATA-013c: ngược thứ tự với thu hồi quyền/
 * vô hiệu tài khoản → deadlock 40P01). Lấy lại nhiều lần trong một giao dịch vô hại.
 */
export async function lockSysadminChanges(tx: Queryable, companyId: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('grant-revoke:' || $1, 0))", [companyId]);
}

/**
 * AUD-SEC-007/010: không để công ty mất người có `access.manage` (chỉ còn đường bootstrap) — khi thu hồi một grant
 * (`grantId`) hoặc vô hiệu một tài khoản (`userId`). Khoá tư vấn theo công ty tuần tự hoá các thao tác: hai thao tác song
 * song trên hai sysadmin cuối không thể cùng thấy "còn người kia". Phải gọi trong giao dịch.
 */
export async function assertSysadminRemains(
  tx: Queryable,
  companyId: string,
  target: { grantId: string } | { userId: string },
  effectiveAt: Date = new Date(),
): Promise<void> {
  await lockSysadminChanges(tx, companyId);
  const byGrant = "grantId" in target;
  const id = byGrant ? target.grantId : target.userId;
  const col = byGrant ? "g.id" : "g.user_id";
  const { rows } = await tx.query<{ is_sysadmin: boolean; others: number }>(
    // sql-interp-allow: EFFECTIVE_SYSADMIN, REMAINING_SYSADMIN và `col` là hằng SQL trong tệp này, không chứa đầu vào.
    `SELECT EXISTS (SELECT 1 FROM role_grant g WHERE g.company_id = $1 AND ${col} = $2 AND ${EFFECTIVE_SYSADMIN}) AS is_sysadmin,
            (SELECT count(*)::int FROM role_grant g WHERE g.company_id = $1 AND ${col} <> $2 AND ${REMAINING_SYSADMIN}) AS others`,
    [companyId, id, effectiveAt],
  );
  const r = rows[0]!;
  if (r.is_sysadmin && r.others === 0)
    throw new AppError("LAST_SYSADMIN", 409, t("err.authz.khongTheThuHoiSysadminCuoi"));
}

export async function revokeGrant(
  tx: Queryable,
  actor: GrantActor,
  companyId: string,
  grantId: string,
  reason: string,
) {
  requireAccessManage(actor, companyId, { type: "role_grant", id: grantId });
  await assertSysadminRemains(tx, companyId, { grantId });
  const { rows } = await tx.query<{ user_id: string }>(
    `UPDATE role_grant SET revoked_at = now() WHERE company_id = $1 AND id = $2 AND revoked_at IS NULL RETURNING user_id`,
    [companyId, grantId],
  );
  const row = rows[0];
  if (!row) throw new AppError("NOT_FOUND", 404, t("err.authz.khongTimThayQuyenDangHieu"));
  await tx.query("UPDATE app_user SET auth_version = auth_version + 1 WHERE id = $1", [row.user_id]);
  await destroyUserSessions(tx, row.user_id); // thu hồi quyền → mọi phiên cũ của người đó bị huỷ
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId,
    action: "grant.revoke",
    objectType: "role_grant",
    objectId: grantId,
    reason,
    requestId: actor.requestId ?? null,
  });
}
