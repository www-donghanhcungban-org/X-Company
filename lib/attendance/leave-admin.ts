// Quản trị nghỉ phép (F-005): loại nghỉ (`leave.type_manage`), bảng số dư và sổ biến động phép (`leave.adjust`). Ghi sổ đi qua
// `postLedger` (lib/attendance/leave.ts): số dư luôn là tổng bút toán, không có chỗ sửa tay.
import { can, canSomewhere, type ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { BUSINESS_TZ, localDate } from "../nen/time.ts";
import { lockLeave, postLedger } from "./leave.ts";
import { actionScope, auditDecision, employeeResource } from "./scope.ts";

export interface LeaveType {
  id: string;
  code: string;
  name: string;
  paid: boolean;
  requiresBalance: boolean;
  active: boolean;
  version: number;
}

interface TypeRow {
  id: string;
  code: string;
  name: string;
  paid: boolean;
  requires_balance: boolean;
  active: boolean;
  version: number;
}

const toType = (r: TypeRow): LeaveType => ({
  id: r.id,
  code: r.code,
  name: r.name,
  paid: r.paid,
  requiresBalance: r.requires_balance,
  active: r.active,
  version: r.version,
});

/** Một trang loại nghỉ của công ty. Danh mục dùng chung (mọi nhân viên chọn khi xin nghỉ), không phải dữ liệu cá nhân. */
export async function listLeaveTypes(
  db: Queryable,
  companyId: string,
  page: PageRequest,
  activeOnly = false,
): Promise<Page<LeaveType>> {
  const { rows } = await db.query<TypeRow>(
    `SELECT id, code, name, paid, requires_balance, active, version FROM leave_type
     WHERE company_id = $1 AND (active OR NOT $2) ORDER BY active DESC, name, id LIMIT $3 OFFSET $4`,
    [companyId, activeOnly, fetchLimit(page), page.offset],
  );
  return toPage(rows.map(toType), page);
}

function requireTypes(actor: ActorContext, id: string): void {
  if (!can(actor, "leave.type_manage", { companyId: actor.companyId }))
    throw new AppError("FORBIDDEN", 403, t("err.shared.banKhongCoQuyenThucHien"), {
      action: "leave.type_manage",
      object: { type: "leave_type", id },
    });
}

export async function createLeaveType(
  tx: Queryable,
  actor: ActorContext,
  i: { code: string; name: string; paid: boolean; requiresBalance: boolean },
): Promise<string> {
  requireTypes(actor, i.code);
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO leave_type (company_id, code, name, paid, requires_balance) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (company_id, code) DO NOTHING RETURNING id`,
    [actor.companyId, i.code, i.name, i.paid, i.requiresBalance],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new AppError("DUPLICATE", 409, t("err.attendance.maLoaiNghiDaTonTai"));
  await auditDecision(tx, actor, "leave_type.create", "leave_type", id, { after: i });
  return id;
}

/** Sửa hoặc ngừng dùng loại nghỉ (khoá lạc quan). Ngừng dùng: không xin mới được; đơn đang chờ và sổ phép cũ giữ nguyên. */
export async function updateLeaveType(
  tx: Queryable,
  actor: ActorContext,
  id: string,
  version: number,
  patch: { name: string; paid: boolean; requiresBalance: boolean; active: boolean },
): Promise<number> {
  requireTypes(actor, id);
  const { rows } = await tx.query<TypeRow>(
    `SELECT id, code, name, paid, requires_balance, active, version FROM leave_type
     WHERE company_id = $1 AND id = $2 FOR UPDATE`,
    [actor.companyId, id],
  );
  if (!rows[0]) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayLoaiNghi"));
  const old = toType(rows[0]);
  if (old.version !== version)
    throw new AppError("VERSION_CONFLICT", 409, t("err.attendance.duLieuDaDoi"), { current: old.version });
  await tx.query(
    `UPDATE leave_type SET name = $2, paid = $3, requires_balance = $4, active = $5, version = version + 1 WHERE id = $1`,
    [id, patch.name, patch.paid, patch.requiresBalance, patch.active],
  );
  await auditDecision(tx, actor, "leave_type.update", "leave_type", id, {
    before: { name: old.name, paid: old.paid, requiresBalance: old.requiresBalance, active: old.active },
    after: patch,
  });
  return version + 1;
}

// ---- Sổ phép -----------------------------------------------------------------------------------------------------------

/** Số nhân viên tối đa mỗi lần cộng/điều chỉnh. */
export const LEDGER_MAX_EMPLOYEES = 200;

/** Cộng phép/điều chỉnh cùng số phút cho nhiều nhân viên, tất cả hoặc không gì; mỗi người một bút toán + một dòng audit. */
export async function postLedgerBatch(
  tx: Queryable,
  actor: ActorContext,
  e: {
    employeeIds: readonly string[];
    leaveTypeId: string;
    entryType: "accrual" | "adjustment";
    minutes: number;
    reason: string;
  },
): Promise<number> {
  const { employeeIds, ...entry } = e;
  if (entry.entryType === "accrual" && entry.minutes <= 0)
    throw new AppError("VALIDATION", 422, t("err.attendance.congPhepPhaiDuong"));
  if (!canSomewhere(actor, "leave.adjust"))
    throw new AppError("FORBIDDEN", 403, t("err.shared.banKhongCoQuyenThucHien"), {
      action: "leave.adjust",
      object: { type: "leave_type", id: entry.leaveTypeId },
    });
  const ids = [...new Set(employeeIds)].sort(); // thứ tự cố định: hai lần ghi cùng lúc không khoá chéo
  if (entry.minutes < 0) await lockLeave(tx, ids);
  // Khoá cả lô trước dòng audit đầu tiên: khoá ngoại của bút toán sau đó mới xin employee là khoá chéo với đổi phân công/tạo tài khoản.
  await tx.query(
    "SELECT 1 FROM employee WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR KEY SHARE",
    [actor.companyId, ids],
  );
  for (const employeeId of ids) await postLedger(tx, actor, { ...entry, employeeId });
  return ids.length;
}

export interface BalanceRow {
  employeeId: string;
  code: string;
  fullName: string;
  /** Tổng sổ (phút). */
  balance: number;
  /** Phút trong đơn còn chờ duyệt (chưa trừ). */
  pending: number;
  /** Ngày đầu tiên không còn làm việc; null = chưa có ngày nghỉ. */
  terminatedOn: string | null;
}

/**
 * Số dư một loại nghỉ của nhân viên trong phạm vi `leave.adjust`, theo mã: người đang làm, và người đã nghỉ còn việc phải chốt ở loại
 * này (số dư khác 0, đơn chờ, đơn đã duyệt kéo qua ngày nghỉ).
 */
export async function listBalances(
  db: Queryable,
  actor: ActorContext,
  leaveTypeId: string,
  date: string,
  page: PageRequest,
): Promise<Page<BalanceRow>> {
  const s = actionScope(actor, "leave.adjust");
  const { rows } = await db.query<{
    id: string;
    code: string;
    full_name: string;
    balance: string;
    pending: string;
    terminated_on: string | null;
  }>(
    `SELECT e.id, e.code, e.full_name, e.terminated_on,
            COALESCE((SELECT sum(l.minutes) FROM leave_ledger l WHERE l.employee_id = e.id AND l.leave_type_id = $3), 0) AS balance,
            COALESCE((SELECT sum(r.minutes) FROM leave_request r WHERE r.employee_id = e.id AND r.company_id = e.company_id
              AND r.leave_type_id = $3 AND r.status = 'pending'), 0) AS pending
     FROM employee e
     LEFT JOIN employment_history h ON h.employee_id = e.id AND h.valid_from <= $2::date AND (h.valid_to IS NULL OR h.valid_to > $2::date)
     LEFT JOIN department d ON d.id = h.department_id
     WHERE e.company_id = $1 AND (e.terminated_on IS NULL OR e.terminated_on > $2::date OR e.anonymized_at IS NULL AND (
         (SELECT sum(l.minutes) FROM leave_ledger l WHERE l.employee_id = e.id AND l.leave_type_id = $3) <> 0
         OR EXISTS (SELECT 1 FROM leave_request r WHERE r.employee_id = e.id AND r.leave_type_id = $3 AND (r.status = 'pending'
              OR r.status = 'approved' AND r.end_at > e.terminated_on::timestamp AT TIME ZONE $9))))
       AND ($4 OR d.id = ANY($5::uuid[]) OR d.branch_id = ANY($6::uuid[]))
     ORDER BY e.code, e.id LIMIT $7 OFFSET $8`,
    [
      actor.companyId,
      date,
      leaveTypeId,
      s.company,
      s.departmentIds,
      s.branchIds,
      fetchLimit(page),
      page.offset,
      BUSINESS_TZ,
    ],
  );
  return toPage(
    rows.map((r) => ({
      employeeId: r.id,
      code: r.code,
      fullName: r.full_name,
      balance: Number(r.balance),
      pending: Number(r.pending),
      terminatedOn: r.terminated_on,
    })),
    page,
  );
}

export interface LedgerEntry {
  id: string;
  leaveType: string;
  entryType: "accrual" | "taken" | "adjustment" | "reversal";
  minutes: number;
  reason: string | null;
  createdBy: string | null;
  createdAt: Date;
}

/** Biến động phép của một nhân viên, mới nhất trước. Ngoài phạm vi `leave.adjust` hoặc không tồn tại → null (trang hiện như không có). */
export async function listLedger(
  db: Queryable,
  actor: ActorContext,
  employeeId: string,
  page: PageRequest,
): Promise<(Page<LedgerEntry> & { employeeName: string }) | null> {
  const e = await db.query<{ full_name: string }>(
    "SELECT full_name FROM employee WHERE company_id = $1 AND id = $2",
    [actor.companyId, employeeId],
  );
  const name = e.rows[0]?.full_name;
  if (name === undefined) return null;
  if (!can(actor, "leave.adjust", await employeeResource(db, actor.companyId, employeeId))) return null;
  const { rows } = await db.query<{
    id: string;
    leave_type: string;
    entry_type: LedgerEntry["entryType"];
    minutes: number;
    reason: string | null;
    created_by: string | null;
    created_at: Date;
  }>(
    `SELECT l.id, lt.name AS leave_type, l.entry_type, l.minutes, l.reason, u.display_name AS created_by, l.created_at
     FROM leave_ledger l JOIN leave_type lt ON lt.id = l.leave_type_id
     LEFT JOIN app_user u ON u.id = l.created_by_user_id AND u.company_id = l.company_id
     WHERE l.employee_id = $1 AND l.company_id = $2 ORDER BY l.id DESC LIMIT $3 OFFSET $4`,
    [employeeId, actor.companyId, fetchLimit(page), page.offset],
  );
  const items = rows.map((r) => ({
    id: r.id,
    leaveType: r.leave_type,
    entryType: r.entry_type,
    minutes: r.minutes,
    reason: r.reason,
    createdBy: r.created_by,
    createdAt: r.created_at,
  }));
  return { ...toPage(items, page), employeeName: name };
}

export interface ApprovedLeave {
  id: string;
  employeeCode: string;
  employeeName: string;
  leaveType: string;
  startAt: Date;
  endAt: Date;
  minutes: number;
  /** Kỳ công đã khoá chứa ngày bắt đầu đơn (D-012); huỷ cần `period.manage` và phát hành lại bảng công. null = chưa khoá. */
  lockedPeriod: string | null;
}

/**
 * Đơn nghỉ đã duyệt mà actor huỷ được: nhân viên trong phạm vi `attendance.approve` theo phòng ban HÔM NAY (cùng ngày xét với
 * `cancelApprovedLeave`), trừ đơn của chính mình và đơn mình tạo hộ. Ngày nghỉ muộn nhất trước. Không trả lý do nghỉ (nhạy cảm).
 */
export async function listApprovedLeave(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
): Promise<Page<ApprovedLeave>> {
  const s = actionScope(actor, "attendance.approve");
  const { rows } = await db.query<{
    id: string;
    code: string;
    full_name: string;
    leave_type: string;
    start_at: Date;
    end_at: Date;
    minutes: number;
    locked: string | null;
  }>(
    `SELECT r.id, e.code, e.full_name, lt.name AS leave_type, r.start_at, r.end_at, r.minutes, p.code AS locked
     FROM leave_request r JOIN employee e ON e.id = r.employee_id JOIN leave_type lt ON lt.id = r.leave_type_id
     LEFT JOIN employment_history h ON h.employee_id = r.employee_id AND h.valid_from <= $2::date
       AND (h.valid_to IS NULL OR h.valid_to > $2::date)
     LEFT JOIN department d ON d.id = h.department_id
     LEFT JOIN attendance_period p ON p.company_id = r.company_id AND p.status = 'locked'
       AND (r.start_at AT TIME ZONE $3)::date BETWEEN p.start_date AND p.end_date
     WHERE r.company_id = $1 AND r.status = 'approved' AND r.created_by_user_id <> $4 AND r.employee_id IS DISTINCT FROM $5::uuid
       AND ($6 OR d.id = ANY($7::uuid[]) OR d.branch_id = ANY($8::uuid[]))
     ORDER BY r.start_at DESC, r.id LIMIT $9 OFFSET $10`,
    [
      actor.companyId,
      localDate(new Date()),
      BUSINESS_TZ,
      actor.userId,
      actor.employeeId,
      s.company,
      s.departmentIds,
      s.branchIds,
      fetchLimit(page),
      page.offset,
    ],
  );
  return toPage(
    rows.map((r) => ({
      id: r.id,
      employeeCode: r.code,
      employeeName: r.full_name,
      leaveType: r.leave_type,
      startAt: r.start_at,
      endAt: r.end_at,
      minutes: r.minutes,
      lockedPeriod: r.locked,
    })),
    page,
  );
}
