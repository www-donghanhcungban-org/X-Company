// Cho nghỉ việc (F-001, S-ID-33..39): đặt/huỷ ngày nghỉ việc, đóng tài khoản khi tới ngày, danh sách việc phải bàn giao.
// Hai lớp độc lập: (1) `employment_ended` trong mọi truy vấn xác thực chặn truy cập đúng 00:00 (giờ VN) của ngày nghỉ, không cần ai
// chạy gì; (2) `closeEmployment` dọn dữ liệu (vô hiệu tài khoản, phiên, vai trò, ca) — ngay khi ngày đã tới, hoặc worker mỗi phút.
// THỨ TỰ KHOÁ: sysadmin của công ty → chấm công (`att:`) → employee → app_user → kỳ công → audit.
import type pg from "pg";
import { appendAudit } from "../audit/index.ts";
import { requireOn } from "../attendance/scope.ts";
import { lockEmployees } from "../attendance/shifts.ts";
import { addDays } from "../attendance/compute.ts";
import { assertSysadminRemains, lockSysadminChanges } from "../authz/grants.ts";
import { can, scopeFilterOf, type ActorContext } from "../authz/index.ts";
import { withTx, type Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { log } from "../nen/log.ts";
import { BUSINESS_TZ, localDate } from "../nen/time.ts";
import { employeeScope } from "../org/directory.ts";
import { enqueue } from "../outbox/index.ts";
import { projectScope } from "../work/project-read.ts";
import { destroyUserCredentials } from "./session.ts";
import { requireMayDisable, type UserActor } from "./users.ts";

interface Locked {
  id: string;
  code: string;
  companyId: string;
  version: number;
  hiredOn: string | null;
  terminatedOn: string | null;
  offboarded: boolean;
  anonymized: boolean;
  user: { id: string; disabled: boolean } | null;
}

/** Khoá mọi thứ một lần đóng/đặt lịch cần, đúng thứ tự ở đầu tệp. NO KEY UPDATE: không cản khoá ngoại của giao dịch đang giữ khoá audit. */
async function lockEmployee(tx: Queryable, companyId: string, employeeId: string): Promise<Locked> {
  await lockSysadminChanges(tx, companyId);
  await lockEmployees(tx, [employeeId]);
  const { rows } = await tx.query<{
    code: string;
    version: number;
    hired_on: string | null;
    terminated_on: string | null;
    offboarded: boolean;
    anonymized: boolean;
  }>(
    `SELECT code, version, hired_on, terminated_on, offboarded_at IS NOT NULL AS offboarded, anonymized_at IS NOT NULL AS anonymized
       FROM employee WHERE company_id = $1 AND id = $2 FOR NO KEY UPDATE`,
    [companyId, employeeId],
  );
  const e = rows[0];
  if (!e) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayNhanVien"));
  const u = await tx.query<{ id: string; disabled: boolean }>(
    `SELECT id, disabled_at IS NOT NULL AS disabled FROM app_user
      WHERE company_id = $1 AND employee_id = $2 FOR UPDATE`,
    [companyId, employeeId],
  );
  return {
    id: employeeId,
    code: e.code,
    companyId,
    version: e.version,
    hiredOn: e.hired_on,
    terminatedOn: e.terminated_on,
    offboarded: e.offboarded,
    anonymized: e.anonymized,
    user: u.rows[0] ?? null,
  };
}

/** Khoá rồi kiểm quyền trên phạm vi hiện tại, không phải chính mình, đúng phiên bản màn hình đang thấy. */
async function lockForChange(
  tx: Queryable,
  actor: UserActor,
  employeeId: string,
  version: number,
  now: Date,
): Promise<Locked> {
  const e = await lockEmployee(tx, actor.companyId, employeeId);
  const scope = await employeeScope(tx, actor.companyId, employeeId, now);
  await requireOn(tx, actor, "employee.manage", scope, { type: "employee", id: employeeId });
  if (employeeId === actor.employeeId)
    throw new AppError("SELF_ACCOUNT", 409, t("err.identity.khongTuChoNghiViec"));
  if (e.version !== version) throw new AppError("VERSION_CONFLICT", 409, t("err.org.duLieuDaDoi"));
  return e;
}

export interface Termination {
  /** Ngày đầu tiên không còn làm việc (YYYY-MM-DD, giờ Việt Nam). */
  date: string;
  reason: string;
  version: number;
}

/**
 * Ngày nghỉ sớm nhất nhận được so với hôm nay. Gõ nhầm năm thì lượt lưu giữ kế tiếp xoá liên hệ (hoặc ẩn danh cả hồ sơ) theo mốc sai,
 * không hoàn lại được.
 */
export const TERMINATE_BACKDATE_DAYS = 90;

/** Đặt ngày nghỉ việc. Ngày đã tới → đóng tài khoản ngay trong giao dịch này; ngày ở tương lai → worker đóng khi tới ngày. */
export async function terminateEmployee(
  tx: Queryable,
  actor: UserActor,
  employeeId: string,
  input: Termination,
  now: Date = new Date(),
): Promise<{ closed: boolean }> {
  const { companyId } = actor;
  const e = await lockForChange(tx, actor, employeeId, input.version, now);
  if (e.terminatedOn !== null || e.anonymized)
    throw new AppError("INVALID_STATE", 409, t("err.identity.daCoNgayNghiViec"));
  if (input.date < addDays(localDate(now), -TERMINATE_BACKDATE_DAYS))
    throw new AppError("VALIDATION", 422, t("err.identity.ngayNghiQuaXa", { days: TERMINATE_BACKDATE_DAYS }));
  if (e.hiredOn !== null && input.date < e.hiredOn)
    throw new AppError("VALIDATION", 422, t("err.identity.nghiTruocNgayVaoLam"));
  // Đã vào ca từ ngày đó nghĩa là còn làm việc: gõ nhầm ngày. Giờ RA của ca đêm hôm trước thì hợp lệ.
  const worked = await tx.query(
    `SELECT 1 FROM attendance_event WHERE company_id = $1 AND employee_id = $2 AND kind = 'in' AND status <> 'rejected'
        AND voided_by_adjustment_id IS NULL AND device_time >= $3::date::timestamp AT TIME ZONE $4 LIMIT 1`,
    [companyId, employeeId, input.date, BUSINESS_TZ],
  );
  if ((worked.rowCount ?? 0) > 0) throw new AppError("VALIDATION", 422, t("err.identity.daVaoCaSauNgayNghi"));
  if (e.user && !e.user.disabled) {
    // Nghỉ việc vô hiệu tài khoản nên cùng luật với vô hiệu: HR không loại được quản trị hệ thống, công ty luôn còn một người.
    await requireMayDisable(tx, actor, e.user.id);
    const { rows } = await tx.query<{ at: Date }>(
      "SELECT GREATEST($1::date::timestamp AT TIME ZONE $2, $3::timestamptz) AS at",
      [input.date, BUSINESS_TZ, now],
    );
    await assertSysadminRemains(tx, companyId, { userId: e.user.id }, rows[0]!.at);
  }
  await tx.query("UPDATE employee SET terminated_on = $3 WHERE company_id = $1 AND id = $2", [
    companyId,
    employeeId,
    input.date,
  ]);
  const due = input.date <= localDate(now);
  const closed = due ? await closeEmployment(tx, { ...e, terminatedOn: input.date }, now) : null;
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId,
    action: "employee.terminate",
    objectType: "employee",
    objectId: employeeId,
    before: { terminated_on: null },
    after: { terminated_on: input.date },
    reason: input.reason,
    requestId: actor.requestId ?? null,
  });
  if (closed) await auditClosed(tx, e, actor, closed);
  await noticeLeaver(tx, "employee.leaving", e, actor.userId);
  return { closed: due };
}

/** Huỷ ngày nghỉ việc nhập nhầm: chỉ TRƯỚC ngày hiệu lực. Từ ngày đó tài khoản và ca đã đóng, không dựng lại bằng một nút. */
export async function cancelTermination(
  tx: Queryable,
  actor: UserActor,
  employeeId: string,
  input: { reason: string; version: number },
  now: Date = new Date(),
): Promise<void> {
  const e = await lockForChange(tx, actor, employeeId, input.version, now);
  if (e.terminatedOn === null) throw new AppError("INVALID_STATE", 409, t("err.identity.chuaCoNgayNghiViec"));
  if (e.offboarded || e.terminatedOn <= localDate(now))
    throw new AppError("INVALID_STATE", 409, t("err.identity.daToiNgayNghiViec"));
  // Huỷ là giữ lại vai trò của người đó: cùng luật với đặt lịch, HR không trả lại được quản trị hệ thống.
  if (e.user && !e.user.disabled) await requireMayDisable(tx, actor, e.user.id);
  await tx.query("UPDATE employee SET terminated_on = NULL WHERE company_id = $1 AND id = $2", [
    actor.companyId,
    employeeId,
  ]);
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId: actor.companyId,
    action: "employee.terminate_cancel",
    objectType: "employee",
    objectId: employeeId,
    before: { terminated_on: e.terminatedOn },
    after: { terminated_on: null },
    reason: input.reason,
    requestId: actor.requestId ?? null,
  });
}

interface Closed {
  accountDisabled: boolean;
  grantsRevoked: number;
  shiftsRemoved: number;
}

/**
 * Đóng: vô hiệu tài khoản, xoá phiên và thử thách TOTP, thu hồi mọi vai trò (kể cả hẹn giờ), bỏ ca từ ngày nghỉ. KHÔNG kiểm
 * LAST_SYSADMIN: đã kiểm lúc đặt lịch, và từ ngày này người đó không vào được nữa dù có đóng hay không. Ca đã gắn sự kiện công hoặc
 * thuộc kỳ đã khoá thì giữ. Chỉ ghi dữ liệu nghiệp vụ; người gọi ghi audit sau (`auditClosed`).
 */
async function closeEmployment(tx: Queryable, e: Locked, now: Date): Promise<Closed> {
  let grantsRevoked = 0;
  if (e.user) {
    await tx.query(
      `UPDATE app_user SET disabled_at = COALESCE(disabled_at, $2), auth_version = auth_version + 1 WHERE id = $1`,
      [e.user.id, now],
    );
    await destroyUserCredentials(tx, e.user.id);
    const g = await tx.query(
      "UPDATE role_grant SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL",
      [e.user.id, now],
    );
    grantsRevoked = g.rowCount ?? 0;
  }
  // FOR SHARE: kỳ ĐANG khoá thì chờ xong rồi mới đọc trạng thái (như requireOpenPeriods).
  const locked = await tx.query<{ status: string; start_date: string; end_date: string }>(
    `SELECT status, start_date, end_date FROM attendance_period WHERE company_id = $1 AND end_date >= $2::date
      ORDER BY start_date FOR SHARE`,
    [e.companyId, e.terminatedOn],
  );
  const closedPeriods = locked.rows.filter((p) => p.status === "locked");
  const s = await tx.query(
    `DELETE FROM shift_assignment a WHERE a.company_id = $1 AND a.employee_id = $2 AND a.business_date >= $3::date
        AND NOT EXISTS (SELECT 1 FROM attendance_event v WHERE v.company_id = a.company_id AND v.shift_assignment_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM unnest($4::date[], $5::date[]) AS p(lo, hi) WHERE a.business_date BETWEEN p.lo AND p.hi)`,
    [
      e.companyId,
      e.id,
      e.terminatedOn,
      closedPeriods.map((p) => p.start_date),
      closedPeriods.map((p) => p.end_date),
    ],
  );
  await tx.query("UPDATE employee SET offboarded_at = $3 WHERE company_id = $1 AND id = $2", [
    e.companyId,
    e.id,
    now,
  ]);
  return {
    accountDisabled: e.user !== null && !e.user.disabled,
    grantsRevoked,
    shiftsRemoved: s.rowCount ?? 0,
  };
}

/** `actor` null = worker. Vô hiệu tài khoản có dòng riêng để lịch sử của tài khoản đầy đủ như khi vô hiệu tay. */
async function auditClosed(tx: Queryable, e: Locked, actor: UserActor | null, c: Closed): Promise<void> {
  const common = {
    actorUserId: actor?.userId ?? null,
    companyId: e.companyId,
    requestId: actor?.requestId ?? null,
  };
  if (e.user && c.accountDisabled)
    await appendAudit(tx, {
      ...common,
      action: "user.disable",
      objectType: "app_user",
      objectId: e.user.id,
      reason: t("msg.identity.offboardReason"),
    });
  await appendAudit(tx, {
    ...common,
    action: "employee.offboard",
    objectType: "employee",
    objectId: e.id,
    after: {
      account_disabled: c.accountDisabled,
      grants_revoked: c.grantsRevoked,
      shifts_removed: c.shiftsRemoved,
    },
  });
}

/** Người xem không có quyền nào: chỉ để đếm việc còn treo, không đọc được tên mục nào. */
const nobody = (companyId: string): ActorContext => ({ userId: "", companyId, employeeId: null, grants: [] });

/**
 * Báo nhân sự và quản lý trực tiếp (người nhận tính lúc worker chạy — lib/worker/employee-notice.ts). Quản lý trực tiếp có chủ đề riêng
 * vì họ thường không mở được hồ sơ nhân viên.
 */
async function noticeLeaver(
  tx: Queryable,
  topic: "employee.leaving" | "employee.handover_open",
  e: Locked,
  byUserId?: string,
): Promise<void> {
  for (const to of [topic, `${topic}_team`])
    await enqueue(tx, e.companyId, to, { employeeId: e.id, code: e.code, byUserId });
}

/** Số người đóng mỗi lượt: mỗi người một giao dịch, còn lại để lượt sau. */
const CLOSE_BATCH = 100;

/** Đóng tài khoản của những người đã tới ngày nghỉ. Lỗi ở một người không chặn người khác. Trả số người vừa đóng; chạy lại vô hại. */
export async function closeDueOffboardings(pool: pg.Pool, now: Date = new Date()): Promise<number> {
  const due = await pool.query<{ id: string; company_id: string }>(
    `SELECT id, company_id FROM employee WHERE terminated_on IS NOT NULL AND offboarded_at IS NULL AND terminated_on <= $1::date
      ORDER BY terminated_on, id LIMIT $2`,
    [localDate(now), CLOSE_BATCH],
  );
  let closed = 0;
  for (const { id, company_id } of due.rows) {
    try {
      const done = await withTx(async (tx) => {
        const e = await lockEmployee(tx, company_id, id);
        // Kiểm lại sau khi khoá: worker khác vừa đóng, hoặc HR vừa huỷ lịch.
        if (e.offboarded || e.terminatedOn === null || e.terminatedOn > localDate(now)) return false;
        await auditClosed(tx, e, null, await closeEmployment(tx, e, now));
        if ((await handoverOf(tx, nobody(company_id), { ...e, offboarded: true }, now)).length > 0)
          await noticeLeaver(tx, "employee.handover_open", e);
        return true;
      }, pool);
      if (done) closed++;
    } catch (err) {
      log.error("không đóng được tài khoản của người đã nghỉ việc", { employee_id: id, err });
    }
  }
  return closed;
}

// ---- Bàn giao ----------------------------------------------------------------------------------------------------------

export const HANDOVER_KINDS = [
  "tasks",
  "reviews",
  "projects",
  "reports",
  "requests",
  "leaves",
  "overtime",
  "shifts",
  "inquiries",
  "routes",
  "collaborations",
] as const;
export type HandoverKind = (typeof HANDOVER_KINDS)[number];

export interface HandoverGroup {
  kind: HandoverKind;
  total: number;
  /** Số mục người xem không đọc được ở màn hình gốc: chỉ đếm, không trả tên. */
  hidden: number;
  /** Tối đa HANDOVER_LIMIT mục đầu đọc được; chỉ mã, tên, ngày — không có nội dung việc hay lý do đơn. */
  items: string[];
}

export const HANDOVER_LIMIT = 20;

/** Dự án `p` người xem đọc được: cùng luật với `listProjects`. $8 NULL (người xem không có hồ sơ nhân viên) → false, không phải NULL. */
const PROJECT_SEEN = `COALESCE($6 OR p.id = ANY($7::uuid[]) OR p.manager_employee_id = $8
       OR EXISTS (SELECT 1 FROM project_member m WHERE m.project_id = p.id AND m.employee_id = $8), false)`;
/** Phòng ban `d` trong phạm vi của người xem (ScopeFilter của quyền ứng với loại đó). */
const DEPARTMENT_SEEN = "($9 OR d.branch_id = ANY($10::uuid[]) OR d.id = ANY($11::uuid[]))";

/**
 * $1 công ty, $2 nhân viên, $3 ngày nghỉ (hoặc hôm nay khi chưa đặt), $4 múi giờ, $5 mốc của cấp dưới; từ $6 là phạm vi người xem ($12 =
 * xử lý liên hệ). Mỗi câu trả `label` đã sắp thứ tự và `seen` = người xem đọc được mục đó ở màn hình gốc.
 */
const HANDOVER_SQL: Record<HandoverKind, string> = {
  // sql-interp-allow: PROJECT_SEEN là hằng SQL ngay phía trên, không chứa đầu vào.
  tasks: `SELECT p.code || ' · ' || k.title AS label, ${PROJECT_SEEN} AS seen FROM task k JOIN project p ON p.id = k.project_id
     WHERE k.company_id = $1 AND k.responsible_employee_id = $2 AND k.status NOT IN ('done', 'cancelled')
     ORDER BY k.due_date NULLS LAST, k.id`,
  // sql-interp-allow: PROJECT_SEEN là hằng SQL ngay phía trên, không chứa đầu vào.
  reviews: `SELECT p.code || ' · ' || k.title AS label, ${PROJECT_SEEN} AS seen FROM task k JOIN project p ON p.id = k.project_id
     WHERE k.company_id = $1 AND k.reviewer_employee_id = $2 AND k.status NOT IN ('done', 'cancelled')
     ORDER BY k.due_date NULLS LAST, k.id`,
  // sql-interp-allow: PROJECT_SEEN là hằng SQL ngay phía trên, không chứa đầu vào.
  projects: `SELECT p.code || ' · ' || p.name AS label, ${PROJECT_SEEN} AS seen FROM project p
     WHERE p.company_id = $1 AND p.manager_employee_id = $2 AND p.status <> 'closed' ORDER BY p.code`,
  // Nhiều phân công (hiện tại + sắp tới) của một người: mọi nơi đều trong phạm vi mới hiện tên.
  // sql-interp-allow: DEPARTMENT_SEEN là hằng SQL ngay phía trên, không chứa đầu vào.
  reports: `SELECT e.code || ' · ' || e.full_name AS label, bool_and(${DEPARTMENT_SEEN}) AS seen
      FROM employment_history h JOIN employee e ON e.id = h.employee_id JOIN department d ON d.id = h.department_id
     WHERE h.company_id = $1 AND h.manager_employee_id = $2 AND (h.valid_to IS NULL OR h.valid_to > $5::date)
       AND (e.terminated_on IS NULL OR e.terminated_on > $5::date) GROUP BY e.id ORDER BY e.code`,
  requests: `SELECT to_char(day, 'DD/MM/YYYY') AS label, true AS seen FROM (
       SELECT id, (start_at AT TIME ZONE $4)::date AS day FROM leave_request WHERE company_id = $1 AND employee_id = $2 AND status = 'pending'
       UNION ALL SELECT id, business_date FROM ot_request WHERE company_id = $1 AND employee_id = $2 AND status = 'pending'
       UNION ALL SELECT id, start_date FROM attendance_trip WHERE company_id = $1 AND employee_id = $2 AND status = 'pending'
       UNION ALL SELECT id, (created_at AT TIME ZONE $4)::date FROM attendance_adjustment WHERE company_id = $1 AND employee_id = $2 AND status = 'pending'
       UNION ALL SELECT id, business_date FROM timesheet_entry WHERE company_id = $1 AND employee_id = $2 AND status = 'submitted') r
     ORDER BY day, id`,
  leaves: `SELECT to_char(start_at AT TIME ZONE $4, 'DD/MM/YYYY') || ' – ' || to_char(end_at AT TIME ZONE $4, 'DD/MM/YYYY') AS label, true AS seen
      FROM leave_request WHERE company_id = $1 AND employee_id = $2 AND status = 'approved'
       AND end_at > $3::date::timestamp AT TIME ZONE $4 ORDER BY start_at, id`,
  overtime: `SELECT to_char(business_date, 'DD/MM/YYYY') AS label, true AS seen FROM ot_request
     WHERE company_id = $1 AND employee_id = $2 AND status = 'approved' AND business_date >= $3::date ORDER BY business_date, id`,
  // Ca thuộc phòng ban của nhân viên ở NGÀY của ca (cùng luật với giao ca), không phải phòng ban hôm nay.
  // sql-interp-allow: DEPARTMENT_SEEN là hằng SQL ngay phía trên, không chứa đầu vào.
  shifts: `SELECT to_char(a.business_date, 'DD/MM/YYYY') || ' · ' || s.name AS label, COALESCE(${DEPARTMENT_SEEN}, false) AS seen
      FROM shift_assignment a JOIN shift_template s ON s.id = a.shift_template_id
      LEFT JOIN employment_history h ON h.employee_id = a.employee_id AND h.valid_from <= a.business_date
       AND (h.valid_to IS NULL OR h.valid_to > a.business_date)
      LEFT JOIN department d ON d.id = h.department_id
     WHERE a.company_id = $1 AND a.employee_id = $2 AND a.business_date >= $3::date ORDER BY a.business_date, a.id`,
  inquiries: `SELECT i.code AS label, $12::boolean AS seen FROM inquiry i JOIN app_user u ON u.id = i.assignee_user_id
     WHERE i.company_id = $1 AND u.employee_id = $2 AND i.status NOT IN ('closed', 'processing_stopped') ORDER BY i.due_at, i.id`,
  routes: `SELECT COALESCE(r.service_slug, '*') AS label, $12::boolean AS seen FROM inquiry_route r JOIN app_user u ON u.id = r.assignee_user_id
     WHERE r.company_id = $1 AND u.employee_id = $2 ORDER BY r.service_slug NULLS FIRST, r.id`,
  // Việc mở đang phối hợp: chặn gỡ người đó khỏi dự án (`removeMember`).
  // sql-interp-allow: PROJECT_SEEN là hằng SQL ngay phía trên, không chứa đầu vào.
  collaborations: `SELECT p.code || ' · ' || k.title AS label, ${PROJECT_SEEN} AS seen FROM task_collaborator c
      JOIN task k ON k.id = c.task_id JOIN project p ON p.id = k.project_id
     WHERE k.company_id = $1 AND c.employee_id = $2 AND k.status NOT IN ('done', 'cancelled')
     ORDER BY k.due_date NULLS LAST, k.id`,
};

/**
 * Việc còn gắn với nhân viên, theo loại (bỏ loại trống). Người gọi đã kiểm `employee.manage` trên nhân viên này (getEmployee); quyền đó
 * không mở dự án, người và ca ngoài phạm vi, nên các mục ấy chỉ được đếm (`hidden`). `terminatedOn` null = xem trước khi chưa đặt ngày: ca
 * và nghỉ tính từ hôm nay. `offboarded` = ca đã bỏ xong: ca còn lại thuộc kỳ đã khoá hoặc có sự kiện công, không phải việc bàn giao.
 */
export async function handoverOf(
  db: Queryable,
  actor: ActorContext,
  e: { id: string; terminatedOn: string | null; offboarded: boolean },
  now: Date = new Date(),
): Promise<HandoverGroup[]> {
  const today = localDate(now);
  const from = e.terminatedOn ?? today;
  const projects = projectScope(actor, ["project.read", "project.manage"]);
  const inquiries = can(actor, "inquiry.manage", { companyId: actor.companyId });
  const out: HandoverGroup[] = [];
  for (const kind of HANDOVER_KINDS) {
    if (kind === "shifts" && e.offboarded) continue;
    const scope = scopeFilterOf(actor, kind === "shifts" ? "shift.manage" : "employee.manage");
    const { rows } = await db.query<{ label: string; seen: boolean; total: number; hidden: number }>(
      // sql-interp-allow: HANDOVER_SQL là hằng theo loại trong tệp này; mọi giá trị qua tham số.
      `WITH v AS (SELECT $1::uuid, $2::uuid, $3::date, $4::text, $5::date, $6::boolean, $7::uuid[], $8::uuid, $9::boolean, $10::uuid[], $11::uuid[], $12::boolean),
         x AS (${HANDOVER_SQL[kind]}), n AS (SELECT label, seen, row_number() OVER () AS pos FROM x)
       SELECT label, seen, count(*) OVER ()::int AS total, (count(*) FILTER (WHERE NOT seen) OVER ())::int AS hidden
         FROM n ORDER BY seen DESC, pos LIMIT $13`,
      [
        actor.companyId,
        e.id,
        from,
        BUSINESS_TZ,
        // Giao lại sau ngày nghỉ: phân công cũ đóng ở ngày giao, muộn hơn ngày nghỉ. Mốc phải là hôm nay thì người đã giao mới hết.
        from > today ? from : today,
        projects.all,
        projects.ids,
        actor.employeeId,
        scope.all,
        scope.branchIds,
        scope.departmentIds,
        inquiries,
        HANDOVER_LIMIT,
      ],
    );
    const first = rows[0];
    if (first)
      out.push({
        kind,
        total: first.total,
        hidden: first.hidden,
        items: rows.filter((r) => r.seen).map((r) => r.label),
      });
  }
  return out;
}
