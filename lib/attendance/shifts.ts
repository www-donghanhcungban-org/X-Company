// Mẫu ca và giao ca (F-004, SPEC-attendance "Ca"): HR quản mẫu ca của công ty; HR/trưởng nhóm giao, bỏ giao ca theo phạm vi
// (`shift.manage` xét theo phòng ban của nhân viên Ở NGÀY của ca). Kỳ đã khoá không đổi ca; ca đã có sự kiện công không bỏ được.
// Thứ tự khoá: mẫu ca → nhân viên (cùng khoá `att:` với chấm công) → kỳ công → audit — khớp recordEvent và lockPeriod.
import { can, canSomewhere, isSelfApproval, type ActorContext, type Resource } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { localDate } from "../nen/time.ts";
import { MS_PER_DAY } from "../nen/units.ts";
import { addDays } from "./compute.ts";
import { actionScope, auditDecision } from "./scope.ts";
import { usedShift } from "./shift-usage.ts";

/** Khoảng ngày tối đa mỗi lần giao/xem (hai tháng). */
export const SHIFT_RANGE_MAX_DAYS = 62;
/** Số nhân viên tối đa mỗi lần giao. */
export const SHIFT_MAX_EMPLOYEES = 200;

const invalid = (message: string) => new AppError("VALIDATION", 422, message);

function forbidden(type: string, id: string): AppError {
  return new AppError("FORBIDDEN", 403, t("err.shared.banKhongCoQuyenThucHien"), {
    action: "shift.manage",
    object: { type, id },
  });
}

// ---- Mẫu ca ------------------------------------------------------------------------------------------------------------

export interface ShiftTemplateInput {
  code: string;
  name: string;
  startTime: string;
  endTime: string;
  breakMinutes: number;
  earlyGraceMinutes: number;
  lateGraceMinutes: number;
}

export interface ShiftTemplate extends ShiftTemplateInput {
  id: string;
  active: boolean;
  version: number;
  /** Đã giao cho ai đó: giờ ca không đổi được nữa (đổi giờ = đổi công của ngày đã qua). */
  inUse: boolean;
}

interface TemplateRow {
  id: string;
  code: string;
  name: string;
  start_time: string;
  end_time: string;
  break_minutes: number;
  early_grace_minutes: number;
  late_grace_minutes: number;
  active: boolean;
  version: number;
  in_use: boolean;
}

const toTemplate = (r: TemplateRow): ShiftTemplate => ({
  id: r.id,
  code: r.code,
  name: r.name,
  startTime: r.start_time,
  endTime: r.end_time,
  breakMinutes: r.break_minutes,
  earlyGraceMinutes: r.early_grace_minutes,
  lateGraceMinutes: r.late_grace_minutes,
  active: r.active,
  version: r.version,
  inUse: r.in_use,
});

/** Một trang mẫu ca của công ty; người không giao được ca ở đâu → rỗng. */
export async function listShiftTemplates(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
  activeOnly = false,
): Promise<Page<ShiftTemplate>> {
  if (!canSomewhere(actor, "shift.manage")) return toPage([], page);
  const { rows } = await db.query<TemplateRow>(
    `SELECT s.id, s.code, s.name, to_char(s.start_time, 'HH24:MI') AS start_time, to_char(s.end_time, 'HH24:MI') AS end_time,
            s.break_minutes, s.early_grace_minutes, s.late_grace_minutes, s.active, s.version,
            EXISTS (SELECT 1 FROM shift_assignment a WHERE a.shift_template_id = s.id AND a.company_id = s.company_id) AS in_use
     FROM shift_template s WHERE s.company_id = $1 AND (s.active OR NOT $2)
     ORDER BY s.active DESC, s.code, s.id LIMIT $3 OFFSET $4`,
    [actor.companyId, activeOnly, fetchLimit(page), page.offset],
  );
  return toPage(rows.map(toTemplate), page);
}

const minutesOf = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Thời lượng ca theo phút; kết thúc ≤ bắt đầu = ca qua ngày. */
export function shiftMinutes(start: string, end: string): number {
  const d = minutesOf(end) - minutesOf(start);
  return d > 0 ? d : d + 24 * 60;
}

function checkTemplate(i: ShiftTemplateInput): void {
  if (i.startTime === i.endTime) throw invalid(t("err.attendance.caGioTrungNhau"));
  if (i.breakMinutes >= shiftMinutes(i.startTime, i.endTime)) throw invalid(t("err.attendance.caNghiQuaDai"));
}

/** Mẫu ca dùng chung cả công ty → cần `shift.manage` ở phạm vi công ty (trưởng nhóm theo phòng không sửa được). */
function requireTemplates(actor: ActorContext, id: string): void {
  if (!can(actor, "shift.manage", { companyId: actor.companyId })) throw forbidden("shift_template", id);
}

export async function createShiftTemplate(
  tx: Queryable,
  actor: ActorContext,
  i: ShiftTemplateInput,
): Promise<string> {
  requireTemplates(actor, i.code);
  checkTemplate(i);
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO shift_template (company_id, code, name, start_time, end_time, break_minutes, early_grace_minutes, late_grace_minutes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (company_id, code) DO NOTHING RETURNING id`,
    [
      actor.companyId,
      i.code,
      i.name,
      i.startTime,
      i.endTime,
      i.breakMinutes,
      i.earlyGraceMinutes,
      i.lateGraceMinutes,
    ],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new AppError("DUPLICATE", 409, t("err.attendance.maCaDaTonTai"));
  await auditDecision(tx, actor, "shift_template.create", "shift_template", id, { after: i });
  return id;
}

/**
 * Sửa mẫu ca (khoá lạc quan theo `version`). Đã giao ca → chỉ đổi tên và ngừng/dùng lại: giờ ca tham gia tính công của mọi ngày
 * đã giao, đổi giờ là đổi công của quá khứ. Cần giờ khác thì tạo mẫu mới.
 */
export async function updateShiftTemplate(
  tx: Queryable,
  actor: ActorContext,
  id: string,
  version: number,
  patch: Partial<Omit<ShiftTemplateInput, "code">> & { active?: boolean },
): Promise<number> {
  requireTemplates(actor, id);
  const { rows } = await tx.query<TemplateRow>(
    `SELECT id, code, name, to_char(start_time, 'HH24:MI') AS start_time, to_char(end_time, 'HH24:MI') AS end_time,
            break_minutes, early_grace_minutes, late_grace_minutes, active, version, false AS in_use
     FROM shift_template WHERE company_id = $1 AND id = $2 FOR UPDATE`,
    [actor.companyId, id],
  );
  if (!rows[0]) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayMauCa"));
  const old = toTemplate(rows[0]);
  if (old.version !== version)
    throw new AppError("VERSION_CONFLICT", 409, t("err.attendance.duLieuDaDoi"), { current: old.version });
  const next: ShiftTemplate = {
    ...old,
    name: patch.name ?? old.name,
    startTime: patch.startTime ?? old.startTime,
    endTime: patch.endTime ?? old.endTime,
    breakMinutes: patch.breakMinutes ?? old.breakMinutes,
    earlyGraceMinutes: patch.earlyGraceMinutes ?? old.earlyGraceMinutes,
    lateGraceMinutes: patch.lateGraceMinutes ?? old.lateGraceMinutes,
    active: patch.active ?? old.active,
  };
  checkTemplate(next);
  const timing = (s: ShiftTemplate) =>
    [s.startTime, s.endTime, s.breakMinutes, s.earlyGraceMinutes, s.lateGraceMinutes].join("|");
  if (timing(old) !== timing(next)) {
    // Dòng mẫu ca đang khoá FOR UPDATE: không ai giao thêm được (assignShifts cần FOR SHARE) giữa lúc kiểm và lúc ghi.
    const used = await tx.query(
      "SELECT 1 FROM shift_assignment WHERE shift_template_id = $1 AND company_id = $2 LIMIT 1",
      [id, actor.companyId],
    );
    if (used.rows.length > 0)
      throw new AppError("SHIFT_TEMPLATE_IN_USE", 409, t("err.attendance.mauCaDangDung"));
  }
  await tx.query(
    `UPDATE shift_template SET name = $2, start_time = $3, end_time = $4, break_minutes = $5, early_grace_minutes = $6,
       late_grace_minutes = $7, active = $8, version = version + 1 WHERE id = $1`,
    [
      id,
      next.name,
      next.startTime,
      next.endTime,
      next.breakMinutes,
      next.earlyGraceMinutes,
      next.lateGraceMinutes,
      next.active,
    ],
  );
  const view = (s: ShiftTemplate) => ({ name: s.name, timing: timing(s), active: s.active });
  await auditDecision(tx, actor, "shift_template.update", "shift_template", id, {
    before: view(old),
    after: view(next),
  });
  return version + 1;
}

// ---- Nhân viên trong phạm vi -------------------------------------------------------------------------------------------

export interface ShiftEmployee {
  id: string;
  code: string;
  fullName: string;
  department: string | null;
}

/** Nhân viên đang làm việc mà actor có quyền `action` ở ngày `date` (mặc định: giao ca được), theo mã. */
export async function shiftEmployees(
  db: Queryable,
  actor: ActorContext,
  date: string,
  page: PageRequest,
  action: "shift.manage" | "attendance.approve" = "shift.manage",
): Promise<Page<ShiftEmployee>> {
  const s = actionScope(actor, action);
  const { rows } = await db.query<{
    id: string;
    code: string;
    full_name: string;
    department: string | null;
  }>(
    `SELECT e.id, e.code, e.full_name, d.name AS department FROM employee e
     LEFT JOIN employment_history h ON h.employee_id = e.id AND h.valid_from <= $2::date AND (h.valid_to IS NULL OR h.valid_to > $2::date)
     LEFT JOIN department d ON d.id = h.department_id
     WHERE e.company_id = $1 AND (e.terminated_on IS NULL OR e.terminated_on > $2::date)
       AND ($3 OR d.id = ANY($4::uuid[]) OR d.branch_id = ANY($5::uuid[]))
     ORDER BY e.code, e.id LIMIT $6 OFFSET $7`,
    [actor.companyId, date, s.company, s.departmentIds, s.branchIds, fetchLimit(page), page.offset],
  );
  return toPage(
    rows.map((r) => ({ id: r.id, code: r.code, fullName: r.full_name, department: r.department })),
    page,
  );
}

/** Địa điểm đang dùng của công ty (chọn khi giao ca). */
export async function shiftWorksites(
  db: Queryable,
  companyId: string,
): Promise<{ id: string; name: string }[]> {
  const { rows } = await db.query<{ id: string; name: string }>(
    "SELECT id, name FROM worksite WHERE company_id = $1 AND active ORDER BY name, id LIMIT 200",
    [companyId],
  );
  return rows;
}

/**
 * Địa điểm còn ca phải chấm công: ca từ hôm nay, hoặc ca hôm trước còn trong giờ nhận chấm ra (cùng cửa sổ với `findAssignment`).
 * Lùi hai ngày: ca dài gần 24 giờ cộng phần trễ tối đa 12 giờ kết thúc ở ngày thứ ba.
 */
export async function worksiteHasOpenShifts(
  tx: Queryable,
  companyId: string,
  worksiteId: string,
  now: Date,
): Promise<boolean> {
  const today = localDate(now);
  const { rows } = await tx.query(
    `SELECT 1 FROM shift_assignment a JOIN shift_template s ON s.id = a.shift_template_id
      WHERE a.company_id = $1 AND a.worksite_id = $2 AND a.business_date >= $3::date AND (a.business_date >= $4::date
        OR (a.business_date + s.end_time + CASE WHEN s.end_time <= s.start_time THEN interval '1 day' ELSE interval '0' END)
             AT TIME ZONE s.tz + make_interval(mins => s.late_grace_minutes) >= $5::timestamptz) LIMIT 1`,
    [companyId, worksiteId, addDays(today, -2), today, now],
  );
  return rows.length > 0;
}

/** Quyền trên TỪNG cặp (nhân viên, ngày): chuyển phòng giữa khoảng thì ngày ở phòng khác bị từ chối. Nhân viên lạ → 404. */
async function requireEmployeesOn(
  tx: Queryable,
  actor: ActorContext,
  employeeIds: readonly string[],
  dates: readonly string[],
  opts: { employed: boolean },
): Promise<void> {
  const { rows } = await tx.query<{
    id: string;
    code: string;
    hired_on: string | null;
    terminated_on: string | null;
  }>(
    "SELECT id, code, hired_on, terminated_on FROM employee WHERE company_id = $1 AND id = ANY($2::uuid[])",
    [actor.companyId, employeeIds],
  );
  if (rows.length !== employeeIds.length)
    throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayNhanVien"));
  const hist = await tx.query<{
    employee_id: string;
    department_id: string;
    branch_id: string;
    valid_from: string;
    valid_to: string | null;
  }>(
    `SELECT h.employee_id, h.department_id, d.branch_id, h.valid_from, h.valid_to
     FROM employment_history h JOIN department d ON d.id = h.department_id
     WHERE h.company_id = $1 AND h.employee_id = ANY($2::uuid[]) AND h.valid_from <= $4::date
       AND (h.valid_to IS NULL OR h.valid_to > $3::date)`,
    [actor.companyId, employeeIds, dates[0], dates[dates.length - 1]],
  );
  const byEmployee = new Map<string, typeof hist.rows>();
  for (const h of hist.rows) byEmployee.set(h.employee_id, [...(byEmployee.get(h.employee_id) ?? []), h]);
  for (const e of rows)
    for (const d of dates) {
      const h = byEmployee
        .get(e.id)
        ?.find((x) => x.valid_from <= d && (x.valid_to === null || x.valid_to > d));
      const res: Resource = {
        companyId: actor.companyId,
        ownerEmployeeId: e.id,
        departmentId: h?.department_id ?? null,
        branchId: h?.branch_id ?? null,
      };
      if (!can(actor, "shift.manage", res)) throw forbidden("employee", e.id);
      if (
        opts.employed &&
        ((e.hired_on !== null && d < e.hired_on) || (e.terminated_on !== null && d >= e.terminated_on))
      )
        throw invalid(t("err.attendance.giaoCaNgoaiThoiGianLam", { code: e.code, date: d }));
    }
}

// ---- Giao ca -----------------------------------------------------------------------------------------------------------

/** Các ngày trong [from, to] có thứ thuộc `weekdays` (1 = Thứ Hai … 7 = Chủ nhật; bỏ trống = mọi ngày). */
export function shiftDates(from: string, to: string, weekdays?: readonly number[] | null): string[] {
  const span = (Date.parse(to) - Date.parse(from)) / MS_PER_DAY;
  if (!(span >= 0)) throw invalid(t("err.attendance.khoangNgayNguoc"));
  if (span >= SHIFT_RANGE_MAX_DAYS)
    throw invalid(t("err.attendance.khoangNgayQuaDai", { max: SHIFT_RANGE_MAX_DAYS }));
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1))
    if (!weekdays || weekdays.includes(((new Date(Date.parse(d)).getUTCDay() + 6) % 7) + 1)) out.push(d);
  if (out.length === 0) throw invalid(t("err.attendance.khongCoNgayNaoKhop"));
  return out;
}

/**
 * Ca hôm nay và đã qua (giờ VN) quyết định công và dòng vắng, nên không ai tự giao/bỏ ca đó cho mình (R5, cùng luật với tự duyệt
 * đơn); ca từ ngày mai thì được.
 */
function requireNotOwnPast(
  actor: ActorContext,
  employeeIds: readonly string[],
  dates: readonly string[],
): void {
  const today = localDate(new Date());
  if (employeeIds.some((id) => isSelfApproval(actor, { employeeId: id })) && dates.some((d) => d <= today))
    throw new AppError("SELF_APPROVAL", 409, t("err.attendance.khongTuDoiCaDaQua"));
}

/** Tuần tự hoá với chấm công (`att:` ở recordEvent), theo thứ tự id để hai lần giao cùng lúc không khoá chéo. */
export async function lockEmployees(tx: Queryable, ids: readonly string[]): Promise<void> {
  for (const id of [...new Set(ids)].sort())
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('att:' || $1, 0))", [id]);
}

/** Kỳ công chứa một trong các ngày đã khoá → 409. FOR SHARE: kỳ ĐANG khoá thì chờ xong rồi mới đọc trạng thái. */
async function requireOpenPeriods(tx: Queryable, companyId: string, dates: readonly string[]): Promise<void> {
  const { rows } = await tx.query<{ code: string; status: string }>(
    `SELECT code, status FROM attendance_period p WHERE company_id = $1
       AND EXISTS (SELECT 1 FROM unnest($2::date[]) AS d(d) WHERE d.d BETWEEN p.start_date AND p.end_date)
     ORDER BY start_date FOR SHARE OF p`,
    [companyId, dates],
  );
  const locked = rows.find((r) => r.status === "locked");
  if (locked)
    throw new AppError("PERIOD_LOCKED", 409, t("err.attendance.kyDaKhoaKhongDoiCa", { code: locked.code }));
}

export interface AssignInput {
  employeeIds: readonly string[];
  shiftTemplateId: string;
  worksiteId?: string | null;
  from: string;
  to: string;
  weekdays?: readonly number[] | null;
}

/**
 * Giao một mẫu ca cho nhiều nhân viên × nhiều ngày, tất cả hoặc không gì. Ca y hệt đã có → bỏ qua (đếm ở `skipped`);
 * chồng giờ với ca KHÁC đã giao → 409, vì hai ca chồng nhau làm lần vào/ra bị chia sai.
 */
export async function assignShifts(
  tx: Queryable,
  actor: ActorContext,
  i: AssignInput,
): Promise<{ created: number; skipped: number }> {
  if (!canSomewhere(actor, "shift.manage")) throw forbidden("shift_template", i.shiftTemplateId);
  const employeeIds = [...new Set(i.employeeIds)];
  const dates = shiftDates(i.from, i.to, i.weekdays);
  const tpl = await tx.query<{ active: boolean }>(
    "SELECT active FROM shift_template WHERE company_id = $1 AND id = $2 FOR SHARE",
    [actor.companyId, i.shiftTemplateId],
  );
  if (!tpl.rows[0]?.active) throw invalid(t("err.attendance.mauCaKhongDungDuoc"));
  if (i.worksiteId) {
    // Giữ dòng tới hết giao dịch: ngừng dùng địa điểm cùng lúc phải chờ rồi thấy ca vừa giao (`updateWorksite`).
    const w = await tx.query(
      "SELECT 1 FROM worksite WHERE company_id = $1 AND id = $2 AND active FOR KEY SHARE",
      [actor.companyId, i.worksiteId],
    );
    if (w.rows.length === 0) throw invalid(t("err.attendance.diaDiemKhongDungDuoc"));
  }
  // Khoá TRƯỚC khi đọc ngày nghỉ việc: cho nghỉ việc giữ cùng khoá lúc bỏ ca, nên không ca nào lọt lại sau ngày nghỉ.
  await lockEmployees(tx, employeeIds);
  await requireEmployeesOn(tx, actor, employeeIds, dates, { employed: true });
  requireNotOwnPast(actor, employeeIds, dates);
  await requireOpenPeriods(tx, actor.companyId, dates);
  const clash = await tx.query<{ code: string; business_date: string; name: string }>(
    `WITH n AS (
       SELECT d.d, s.id, (d.d + s.start_time) AT TIME ZONE s.tz AS lo,
              (d.d + s.end_time + CASE WHEN s.end_time <= s.start_time THEN interval '1 day' ELSE interval '0' END) AT TIME ZONE s.tz AS hi
       FROM shift_template s CROSS JOIN unnest($3::date[]) AS d(d) WHERE s.id = $4
     )
     SELECT e.code, a.business_date, s.name FROM n
     JOIN shift_assignment a ON a.employee_id = ANY($2::uuid[]) AND a.business_date BETWEEN n.d - 1 AND n.d + 1
       AND NOT (a.business_date = n.d AND a.shift_template_id = n.id)
     JOIN shift_template s ON s.id = a.shift_template_id
     JOIN employee e ON e.id = a.employee_id
     WHERE a.company_id = $1 AND (a.business_date + s.start_time) AT TIME ZONE s.tz < n.hi
       AND (a.business_date + s.end_time + CASE WHEN s.end_time <= s.start_time THEN interval '1 day' ELSE interval '0' END)
             AT TIME ZONE s.tz > n.lo
     ORDER BY a.business_date, e.code LIMIT 1`,
    [actor.companyId, employeeIds, dates, i.shiftTemplateId],
  );
  const c = clash.rows[0];
  if (c)
    throw new AppError(
      "SHIFT_OVERLAP",
      409,
      t("err.attendance.caChongGio", { code: c.code, date: c.business_date, name: c.name }),
    );
  const ins = await tx.query(
    `INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id, worksite_id)
     SELECT $1, e, d, $4, $5 FROM unnest($2::uuid[]) AS e CROSS JOIN unnest($3::date[]) AS d
     ON CONFLICT (employee_id, business_date, shift_template_id) DO NOTHING`,
    [actor.companyId, employeeIds, dates, i.shiftTemplateId, i.worksiteId ?? null],
  );
  const created = ins.rowCount ?? 0;
  const skipped = employeeIds.length * dates.length - created;
  await auditDecision(tx, actor, "shift.assign", "shift_template", i.shiftTemplateId, {
    after: {
      employeeIds,
      from: i.from,
      to: i.to,
      weekdays: i.weekdays ?? null,
      worksiteId: i.worksiteId ?? null,
      created,
      skipped,
    },
  });
  return { created, skipped };
}

// ---- Bỏ giao ca --------------------------------------------------------------------------------------------------------

interface AssignmentKey {
  id: string;
  employee_id: string;
  business_date: string;
}

/**
 * Xoá các ca, trừ khi có ca đã có sự kiện công: sự kiện gắn với ca (kể cả đã huỷ hiệu lực — là bằng chứng gốc), sự kiện chưa
 * gắn ca nào nằm trong cửa sổ của ca (chấm trước khi ca được giao, bảng công đang tính cho ca này), hoặc bảng công đang tính ca
 * khác vắng — cặp vào–ra vắt qua nhiều ca liền kề cho ca giữa có công dù không sự kiện nào gắn riêng với nó. Sự kiện cần xác
 * minh, đơn xin thêm và đơn huỷ lần chấm đang chờ cũng được tính: duyệt sau khi bỏ ca thì công của ca giữa mất.
 */
async function removeRows(tx: Queryable, actor: ActorContext, rows: readonly AssignmentKey[]) {
  for (const r of rows) requireNotOwnPast(actor, [r.employee_id], [r.business_date]);
  const employeeIds = [...new Set(rows.map((r) => r.employee_id))];
  const dates = [...new Set(rows.map((r) => r.business_date))].sort();
  await lockEmployees(tx, employeeIds);
  await requireOpenPeriods(tx, actor.companyId, dates);
  const ids = rows.map((r) => r.id);
  const busy = await tx.query<{ code: string; business_date: string }>(
    `SELECT e.code, a.business_date FROM shift_assignment a JOIN shift_template s ON s.id = a.shift_template_id
     JOIN employee e ON e.id = a.employee_id
     WHERE a.company_id = $1 AND a.id = ANY($2::uuid[]) AND (
       EXISTS (SELECT 1 FROM attendance_event v WHERE v.shift_assignment_id = a.id AND v.company_id = a.company_id)
       OR EXISTS (SELECT 1 FROM attendance_event v WHERE v.employee_id = a.employee_id AND v.shift_assignment_id IS NULL
         AND v.voided_by_adjustment_id IS NULL
         AND v.device_time >= (a.business_date + s.start_time) AT TIME ZONE s.tz - make_interval(mins => s.early_grace_minutes)
         AND v.device_time <= (a.business_date + s.end_time
             + CASE WHEN s.end_time <= s.start_time THEN interval '1 day' ELSE interval '0' END)
           AT TIME ZONE s.tz + make_interval(mins => s.late_grace_minutes)))
     ORDER BY a.business_date, e.code LIMIT 1`,
    [actor.companyId, ids],
  );
  const hasEvents = (code: string, date: string) =>
    new AppError("SHIFT_HAS_EVENTS", 409, t("err.attendance.caDaCoSuKien", { code, date }));
  const b = busy.rows[0];
  if (b) throw hasEvents(b.code, b.business_date);
  const worked = await usedShift(tx, actor.companyId, ids, employeeIds, dates[0]!, dates[dates.length - 1]!);
  if (worked) {
    const e = await tx.query<{ code: string }>(
      "SELECT code FROM employee WHERE company_id = $1 AND id = $2",
      [actor.companyId, worked.employeeId],
    );
    throw hasEvents(e.rows[0]!.code, worked.businessDate);
  }
  const del = await tx.query("DELETE FROM shift_assignment WHERE company_id = $1 AND id = ANY($2::uuid[])", [
    actor.companyId,
    ids,
  ]);
  return del.rowCount ?? 0;
}

/** Bỏ một ca đã giao. Ca không có (hoặc vừa bị bỏ) → 404. */
export async function removeShift(tx: Queryable, actor: ActorContext, id: string): Promise<void> {
  if (!canSomewhere(actor, "shift.manage")) throw forbidden("shift_assignment", id);
  const { rows } = await tx.query<AssignmentKey & { shift_template_id: string; worksite_id: string | null }>(
    `SELECT id, employee_id, business_date, shift_template_id, worksite_id FROM shift_assignment
     WHERE company_id = $1 AND id = $2`,
    [actor.companyId, id],
  );
  const a = rows[0];
  const gone = () => new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayCa"));
  if (!a) throw gone();
  await requireEmployeesOn(tx, actor, [a.employee_id], [a.business_date], { employed: false });
  if ((await removeRows(tx, actor, [a])) === 0) throw gone();
  await auditDecision(tx, actor, "shift.unassign", "shift_assignment", id, {
    before: {
      employeeId: a.employee_id,
      businessDate: a.business_date,
      shiftTemplateId: a.shift_template_id,
      worksiteId: a.worksite_id,
    },
  });
}

/** Bỏ giao hàng loạt một mẫu ca, tất cả hoặc không gì (một ca đã có sự kiện công → 409, không bỏ ca nào). */
export async function removeShifts(
  tx: Queryable,
  actor: ActorContext,
  i: Omit<AssignInput, "worksiteId">,
): Promise<{ removed: number }> {
  if (!canSomewhere(actor, "shift.manage")) throw forbidden("shift_template", i.shiftTemplateId);
  const employeeIds = [...new Set(i.employeeIds)];
  const dates = shiftDates(i.from, i.to, i.weekdays);
  await requireEmployeesOn(tx, actor, employeeIds, dates, { employed: false });
  const { rows } = await tx.query<AssignmentKey>(
    `SELECT id, employee_id, business_date FROM shift_assignment
     WHERE company_id = $1 AND shift_template_id = $2 AND employee_id = ANY($3::uuid[]) AND business_date = ANY($4::date[])`,
    [actor.companyId, i.shiftTemplateId, employeeIds, dates],
  );
  if (rows.length === 0) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongCoCaKhop"));
  const removed = await removeRows(tx, actor, rows);
  await auditDecision(tx, actor, "shift.unassign", "shift_template", i.shiftTemplateId, {
    before: { employeeIds, from: i.from, to: i.to, weekdays: i.weekdays ?? null, removed },
  });
  return { removed };
}

// ---- Đọc lịch ca -------------------------------------------------------------------------------------------------------

export interface ShiftItem {
  id: string;
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  businessDate: string;
  shiftName: string;
  start: string;
  end: string;
  worksite: string | null;
}

/**
 * Một trang lịch ca trong [from, to]: ca của CHÍNH MÌNH, cùng ca của nhân viên trong phạm vi `shift.manage` (theo phòng ban ở
 * ngày của ca). `employeeId` lọc còn một người — ngoài phạm vi thì rỗng, không lộ có tồn tại hay không.
 */
export async function listShifts(
  db: Queryable,
  actor: ActorContext,
  f: { from: string; to: string; employeeId?: string | null },
  page: PageRequest,
): Promise<Page<ShiftItem>> {
  shiftDates(f.from, f.to);
  const s = actionScope(actor, "shift.manage");
  const { rows } = await db.query<{
    id: string;
    employee_id: string;
    code: string;
    full_name: string;
    business_date: string;
    name: string;
    start: string;
    end: string;
    worksite: string | null;
  }>(
    `SELECT a.id, a.employee_id, e.code, e.full_name, a.business_date, s.name, to_char(s.start_time, 'HH24:MI') AS start,
            to_char(s.end_time, 'HH24:MI') AS end, w.name AS worksite
     FROM shift_assignment a JOIN shift_template s ON s.id = a.shift_template_id JOIN employee e ON e.id = a.employee_id
     LEFT JOIN worksite w ON w.id = a.worksite_id
     LEFT JOIN employment_history h ON h.employee_id = a.employee_id AND h.valid_from <= a.business_date
       AND (h.valid_to IS NULL OR h.valid_to > a.business_date)
     LEFT JOIN department d ON d.id = h.department_id
     WHERE a.company_id = $1 AND a.business_date BETWEEN $2::date AND $3::date
       AND ($4::uuid IS NULL OR a.employee_id = $4)
       AND (a.employee_id = $5 OR $6 OR d.id = ANY($7::uuid[]) OR d.branch_id = ANY($8::uuid[]))
     ORDER BY a.business_date, s.start_time, e.code, a.id LIMIT $9 OFFSET $10`,
    [
      actor.companyId,
      f.from,
      f.to,
      f.employeeId ?? null,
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
      employeeId: r.employee_id,
      employeeCode: r.code,
      employeeName: r.full_name,
      businessDate: r.business_date,
      shiftName: r.name,
      start: r.start,
      end: r.end,
      worksite: r.worksite,
    })),
    page,
  );
}
