// Phạm vi của dữ liệu một nhân viên (cho can()): công ty, chi nhánh, phòng ban tại ngày xét, chủ dữ liệu.
import { appendAudit } from "../audit/index.ts";
import {
  can,
  isSelfApproval,
  PERMISSIONS,
  type Action,
  type ActorContext,
  type Resource,
} from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { localDate } from "../nen/time.ts";
import { enqueue } from "../outbox/index.ts";
import { t } from "../i18n/index.ts";

export async function employeeResource(
  db: Queryable,
  companyId: string,
  employeeId: string,
  date: string = localDate(new Date()),
): Promise<Resource & { ownerEmployeeId: string }> {
  const { rows } = await db.query<{ id: string; department_id: string | null; branch_id: string | null }>(
    `SELECT e.id, h.department_id, d.branch_id FROM employee e
     LEFT JOIN employment_history h ON h.employee_id = e.id AND h.valid_from <= $3::date AND (h.valid_to IS NULL OR h.valid_to > $3::date)
     LEFT JOIN department d ON d.id = h.department_id
     WHERE e.company_id = $1 AND e.id = $2`,
    [companyId, employeeId, date],
  );
  if (!rows[0]) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayNhanVien"));
  return {
    companyId,
    // Mã đọc từ DB: đầu vào viết hoa vẫn là cùng một người khi so với `actor.employeeId`, khi khoá và khi tra Map.
    ownerEmployeeId: rows[0].id,
    departmentId: rows[0].department_id,
    branchId: rows[0].branch_id,
  };
}

/** Những (nhân viên, ngày) mà người xem có quyền trong một khoảng ngày, theo phòng ban của nhân viên ở từng ngày. */
export interface DayScope {
  /** Nhân viên có ít nhất một ngày trong phạm vi; undefined = mọi nhân viên của công ty. */
  employeeIds: string[] | undefined;
  covers: (employeeId: string, date: string) => boolean;
}

/** Đúng luật `can(actor, action, employeeResource(…, ngày))` cho mọi ngày trong khoảng, bằng tối đa một câu SQL. Không gồm quyền chính chủ. */
export async function scopeByDay(
  db: Queryable,
  actor: ActorContext,
  action: Action,
  from: string,
  to: string,
  employeeId: string | null = null,
): Promise<DayScope> {
  const s = actionScope(actor, action);
  if (s.company) return { employeeIds: undefined, covers: () => true };
  if (s.departmentIds.length === 0 && s.branchIds.length === 0)
    return { employeeIds: [], covers: () => false };
  const { rows } = await db.query<{ employee_id: string; valid_from: string; valid_to: string | null }>(
    `SELECT h.employee_id, h.valid_from, h.valid_to FROM employment_history h JOIN department d ON d.id = h.department_id
      WHERE h.company_id = $1 AND h.valid_from <= $3::date AND (h.valid_to IS NULL OR h.valid_to > $2::date)
        AND (d.id = ANY($4::uuid[]) OR d.branch_id = ANY($5::uuid[])) AND ($6::uuid IS NULL OR h.employee_id = $6)`,
    [actor.companyId, from, to, s.departmentIds, s.branchIds, employeeId],
  );
  const spans = Map.groupBy(rows, (r) => r.employee_id);
  return {
    employeeIds: [...spans.keys()],
    covers: (id, date) =>
      (spans.get(id) ?? []).some((h) => h.valid_from <= date && (h.valid_to === null || date < h.valid_to)),
  };
}

/** Công của ngày cũ hơn ngần này coi như đã chốt: không còn nằm trong danh sách chọn người để sửa công hộ. */
const ADJUSTABLE_DAYS = 62;

export interface AdjustableEmployee {
  id: string;
  code: string;
  fullName: string;
  /** Đã nghỉ việc. */
  ended: boolean;
}

/**
 * Người mà actor đề nghị sửa công hộ được: có thời gian thuộc phạm vi duyệt trong 62 ngày gần đây, kể cả người đã nghỉ hoặc đã chuyển
 * đi. Ngày cụ thể vẫn do `requestAdjustment` xét.
 */
export async function adjustableEmployees(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
  now: Date = new Date(),
): Promise<Page<AdjustableEmployee>> {
  const s = actionScope(actor, "attendance.approve");
  const { rows } = await db.query<{ id: string; code: string; full_name: string; ended: boolean }>(
    `SELECT e.id, e.code, e.full_name, COALESCE(e.terminated_on <= $2::date, false) AS ended FROM employee e
      WHERE e.company_id = $1 AND (e.terminated_on IS NULL OR e.terminated_on > $2::date - $6::int)
        AND ($3 OR EXISTS (SELECT 1 FROM employment_history h JOIN department d ON d.id = h.department_id
              WHERE h.employee_id = e.id AND h.valid_from <= $2::date AND (h.valid_to IS NULL OR h.valid_to > $2::date - $6::int)
                AND (d.id = ANY($4::uuid[]) OR d.branch_id = ANY($5::uuid[]))))
      ORDER BY e.code, e.id LIMIT $7 OFFSET $8`,
    [
      actor.companyId,
      localDate(now),
      s.company,
      s.departmentIds,
      s.branchIds,
      ADJUSTABLE_DAYS,
      fetchLimit(page),
      page.offset,
    ],
  );
  return toPage(
    rows.map((r) => ({ id: r.id, code: r.code, fullName: r.full_name, ended: r.ended })),
    page,
  );
}

/** Tổng số đơn (nghỉ, làm thêm, sửa công, công tác) một người được để chờ duyệt cùng lúc. */
export const MAX_PENDING_REQUESTS = 50;

/**
 * Chặn làm ngập hộp duyệt. Khoá theo nhân viên để các lần gửi cùng lúc không cùng lọt; gọi TRƯỚC mọi khoá khác của việc tạo đơn (`att:`,
 * dòng lần chấm, audit).
 */
export async function requirePendingRoom(
  tx: Queryable,
  companyId: string,
  employeeId: string,
): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('pending:' || $1, 0))", [employeeId]);
  const { rows } = await tx.query<{ n: number }>(
    `SELECT ((SELECT count(*) FROM leave_request WHERE company_id = $1 AND employee_id = $2 AND status = 'pending')
           + (SELECT count(*) FROM ot_request WHERE company_id = $1 AND employee_id = $2 AND status = 'pending')
           + (SELECT count(*) FROM attendance_adjustment WHERE company_id = $1 AND employee_id = $2 AND status = 'pending')
           + (SELECT count(*) FROM attendance_trip WHERE company_id = $1 AND employee_id = $2 AND status = 'pending'))::int AS n`,
    [companyId, employeeId],
  );
  if (rows[0]!.n >= MAX_PENDING_REQUESTS)
    throw new AppError(
      "TOO_MANY_PENDING",
      409,
      t("err.attendance.quaNhieuDonCho", { max: MAX_PENDING_REQUESTS }),
    );
}

/**
 * Quyền trên dữ liệu của nhân viên; thiếu quyền → 403 FORBIDDEN mang `details.action/object`. Lớp HTTP (withActor)
 * ghi audit `denied` cho lỗi này ở giao dịch riêng (giao dịch nghiệp vụ đã rollback).
 */
export async function requireOn(
  _tx: Queryable,
  actor: ActorContext,
  action: Action,
  res: Resource,
  object: { type: string; id: string },
): Promise<void> {
  if (can(actor, action, res)) return;
  throw new AppError("FORBIDDEN", 403, t("err.shared.banKhongCoQuyenThucHien"), { action, object });
}

/** R5: người tạo đơn / chủ đơn không tự duyệt. */
export function requireNotSelf(
  actor: ActorContext,
  creatorUserId: string | null,
  ownerEmployeeId: string,
): void {
  if (
    isSelfApproval(actor, { userId: creatorUserId }) ||
    isSelfApproval(actor, { employeeId: ownerEmployeeId })
  )
    throw new AppError("SELF_APPROVAL", 409, t("err.attendance.khongTheTuDuyetDonCua"));
}

export function auditDecision(
  tx: Queryable,
  actor: ActorContext,
  action: string,
  objectType: string,
  id: string,
  extra: { before?: unknown; after?: unknown; reason?: string | null } = {},
) {
  return appendAudit(tx, {
    actorUserId: actor.userId,
    companyId: actor.companyId,
    action,
    objectType,
    objectId: id,
    before: extra.before,
    after: extra.after,
    reason: extra.reason ?? null,
  });
}

/**
 * Phạm vi của `action` cho câu SELECT danh sách nhân viên (cùng luật với `scopeMatches`): cả công ty, hoặc các phòng ban (đã mở
 * rộng cây con) và chi nhánh. Phạm vi project/self không ứng với danh sách nhân viên → bỏ qua (mặc định từ chối).
 */
export function actionScope(
  actor: ActorContext,
  action: Action,
): { company: boolean; departmentIds: string[]; branchIds: string[] } {
  const roles: readonly string[] = PERMISSIONS[action].roles;
  const grants = actor.grants.filter((g) => g.companyId === actor.companyId && roles.includes(g.role));
  return {
    company: grants.some((g) => g.scopeType === "company"),
    departmentIds: grants.flatMap((g) =>
      g.scopeType === "department" ? (g.departmentIds ?? (g.scopeId ? [g.scopeId] : [])) : [],
    ),
    branchIds: grants.flatMap((g) => (g.scopeType === "branch" && g.scopeId ? [g.scopeId] : [])),
  };
}

const DECISION_TOPIC = {
  approve: "request.approved",
  reject: "request.rejected",
  cancel: "request.cancelled",
} as const;

/** Báo người lao động kết quả duyệt đơn hoặc đơn đã duyệt bị huỷ (thông báo trong ứng dụng qua outbox, cùng giao dịch). Chỉ id, không lý do/PII. */
export async function notifyDecision(
  tx: Queryable,
  actor: ActorContext,
  requestType: "leave" | "ot" | "adjustment" | "timesheet" | "trip",
  requestId: string,
  employeeId: string,
  decision: keyof typeof DECISION_TOPIC,
): Promise<void> {
  await enqueue(
    tx,
    actor.companyId,
    DECISION_TOPIC[decision],
    { requestType, requestId, employeeId, byUserId: actor.userId },
    // Huỷ là lần báo thứ hai của cùng một đơn: khoá riêng, nếu không bị coi là trùng với lần duyệt.
    `request-${decision === "cancel" ? "cancelled" : "decided"}:${requestType}:${requestId}`,
  );
}
