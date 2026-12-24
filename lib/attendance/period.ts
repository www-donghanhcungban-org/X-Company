// Kỳ công + sửa công (SPEC-attendance F-006, AT06): open → employee_review → manager_confirmed → hr_closed → locked
// (chỉ đi tới). Khoá: mọi ngoại lệ trọng yếu đã xử lý hoặc có giải trình → chụp số liệu (period_line phiên bản 1) +
// xuất v1. Sau khoá chỉ thay đổi qua điều chỉnh do HR duyệt → phiên bản số liệu + xuất mới; bản cũ giữ nguyên.
import { createHash } from "node:crypto";
import { can, type ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import {
  addDays,
  computeShifts,
  type ShiftDefinition,
  type ShiftEvent,
  type ShiftResult,
} from "./compute.ts";
import { BUSINESS_TZ, localDate } from "../nen/time.ts";
import { requireSettled } from "./confirmations.ts";
import { findAssignment, manualEventDevice, type EventMark } from "./events.ts";
import {
  auditDecision,
  employeeResource,
  notifyDecision,
  requireNotSelf,
  requireOn,
  requirePendingRoom,
} from "./scope.ts";
import { t as tr } from "../i18n/index.ts";
import { minutesToMs, msToMinutes } from "../nen/units.ts";
import { parseUuid } from "../nen/uuid.ts";

export const PERIOD_FLOW = ["open", "employee_review", "manager_confirmed", "hr_closed", "locked"] as const;
export type PeriodStatus = (typeof PERIOD_FLOW)[number];

export interface Period {
  id: string;
  code: string;
  startDate: string;
  endDate: string;
  status: PeriodStatus;
  currentVersion: number;
  /** Hạn đối chiếu HR công bố; null = chưa mở đối chiếu, hoặc đã qua bước đó trước khi có hạn. */
  reviewDeadline: string | null;
}

export interface Line {
  employeeId: string;
  businessDate: string;
  shiftAssignmentId: string | null;
  status: "ok" | "incomplete" | "absent" | "leave_only" | "ot_only";
  presentMinutes: number | null;
  otApprovedMinutes: number;
  leaveMinutes: number;
  /** Dòng `incomplete` thiếu gì: giờ ra (còn lần vào chưa khép) hay giờ vào (chỉ có giờ ra); null với trạng thái khác. */
  missing: "checkin" | "checkout" | null;
  /** Hết cửa sổ nhận sự kiện của ca (end + late_grace); null khi dòng không gắn ca. Trước mốc này `incomplete` có thể chỉ là đang làm. */
  windowEnd: Date | null;
  /** Ngày trong lịch nghỉ lễ của công ty; null = ngày thường. Ca không chấm công ở ngày lễ VẪN có status "absent". */
  dayType: "holiday" | null;
  /** Phút nghỉ đã trừ (C2); `breakRecorded` = lấy từ lần chấm nghỉ, không thì theo mẫu ca. */
  breakMinutes: number;
  breakRecorded: boolean;
  /** Phút vào sau giờ bắt đầu ca và ra trước giờ hết ca; null khi chưa đủ giờ vào, giờ ra. */
  lateMinutes: number | null;
  earlyMinutes: number | null;
  /** Mẫu ca của dòng: tên, thời lượng và phút nghỉ quy định; null khi dòng không gắn ca. */
  shift: { name: string; minutes: number; breakMinutes: number } | null;
}

/** Đồng bộ (không async): gọi không cần await nên không thể vô tình bỏ qua kiểm quyền. */
function requireHr(actor: ActorContext, id: string): void {
  if (!can(actor, "period.manage", { companyId: actor.companyId }))
    throw new AppError("FORBIDDEN", 403, tr("err.attendance.banKhongCoQuyenQuanLy"), {
      action: "period.manage",
      object: { type: "attendance_period", id },
    });
}

/**
 * Sự kiện cần xác minh trong kỳ, xét theo NGÀY NGHIỆP VỤ của ca (ca qua đêm thuộc ngày bắt đầu); chưa gán ca → ngày lịch.
 * Xuất ra để test EXPLAIN (DB-PERF-001).
 */
export const NEEDS_REVIEW_SQL = `SELECT e.id, e.employee_id,
       COALESCE(a.business_date, (e.device_time AT TIME ZONE $4)::date)::text AS d FROM attendance_event e
     LEFT JOIN shift_assignment a ON a.id = e.shift_assignment_id AND a.company_id = e.company_id
     WHERE e.company_id = $1 AND e.status = 'needs_review' AND e.voided_by_adjustment_id IS NULL
     AND COALESCE(a.business_date, (e.device_time AT TIME ZONE $4)::date) BETWEEN $2::date AND $3::date`;

export async function createPeriod(
  tx: Queryable,
  actor: ActorContext,
  p: { code: string; startDate: string; endDate: string },
): Promise<string> {
  requireHr(actor, p.code);
  try {
    const { rows } = await tx.query<{ id: string }>(
      "INSERT INTO attendance_period (company_id, code, start_date, end_date) VALUES ($1, $2, $3, $4) RETURNING id",
      [actor.companyId, p.code, p.startDate, p.endDate],
    );
    await auditDecision(tx, actor, "period.create", "attendance_period", rows[0]!.id, { after: p });
    return rows[0]!.id;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "23505" || code === "23P01")
      throw new AppError("PERIOD_OVERLAP", 409, tr("err.attendance.kyCongTrungMaHoacChong"));
    throw err;
  }
}

/** `lock`: true = FOR UPDATE (chuyển bước, khoá, ghi giải trình); "share" = chỉ chờ những thao tác đó xong. */
export async function loadPeriod(
  db: Queryable,
  companyId: string,
  periodId: string,
  lock: boolean | "share" = false,
): Promise<Period> {
  const { rows } = await db.query<{
    id: string;
    code: string;
    start_date: string;
    end_date: string;
    status: PeriodStatus;
    current_version: number;
    review_deadline: string | null;
  }>(
    // sql-interp-allow: `lock` là giá trị nội bộ, chỉ chọn giữa "FOR SHARE", "FOR UPDATE" và rỗng.
    `SELECT * FROM attendance_period WHERE company_id = $1 AND id = $2 ${lock === "share" ? "FOR SHARE" : lock ? "FOR UPDATE" : ""}`,
    [companyId, periodId],
  );
  const r = rows[0];
  if (!r) throw new AppError("NOT_FOUND", 404, tr("err.attendance.khongTimThayKyCong"));
  return {
    id: r.id,
    code: r.code,
    startDate: r.start_date,
    endDate: r.end_date,
    status: r.status,
    currentVersion: r.current_version,
    reviewDeadline: r.review_deadline,
  };
}

// ---- Tính số liệu ------------------------------------------------------------------------------------------------

/** Đi muộn, về sớm so với giờ ca, tính theo giờ đến và giờ về; nghỉ sát hai đầu ca không phải đi muộn, về sớm. */
function lateEarly(r: ShiftResult): Pick<Line, "lateMinutes" | "earlyMinutes"> {
  if (r.status !== "ok" || !r.arrivedAt || !r.leftAt) return { lateMinutes: null, earlyMinutes: null };
  return {
    lateMinutes: Math.max(0, msToMinutes(r.arrivedAt.getTime() - r.shiftStart.getTime())),
    earlyMinutes: Math.max(0, msToMinutes(r.shiftEnd.getTime() - r.leftAt.getTime())),
  };
}

export async function computeLines(
  db: Queryable,
  companyId: string,
  start: string,
  end: string,
  employee?: string | readonly string[],
): Promise<Line[]> {
  const employeeIds = typeof employee === "string" ? [employee] : employee;
  const empFilter = employeeIds ? "AND a.employee_id = ANY($4::uuid[])" : "";
  const params: unknown[] = [companyId, start, end];
  if (employeeIds) params.push(employeeIds);
  // Nạp thêm ca của ngày liền trước/liền sau: ca kề ranh kỳ cần chúng để chia khoảng có mặt cho đúng (không xuất thành dòng).
  const asgParams: unknown[] = [companyId, addDays(start, -1), addDays(end, 1)];
  if (employeeIds) asgParams.push(employeeIds);
  const asg = await db.query<{
    id: string;
    employee_id: string;
    business_date: string;
    start_time: string;
    end_time: string;
    name: string;
    break_minutes: number;
    early_grace_minutes: number;
    late_grace_minutes: number;
    tz: string;
  }>(
    // sql-interp-allow: `empFilter` là hằng "AND a.employee_id = ANY($4::uuid[])" hoặc rỗng; danh sách id đi qua tham số $4.
    `SELECT a.id, a.employee_id, a.business_date, s.name, to_char(s.start_time, 'HH24:MI') AS start_time,
            to_char(s.end_time, 'HH24:MI') AS end_time, s.break_minutes, s.early_grace_minutes, s.late_grace_minutes, s.tz
     FROM shift_assignment a JOIN shift_template s ON s.id = a.shift_template_id
     WHERE a.company_id = $1 AND a.business_date BETWEEN $2::date AND $3::date ${empFilter}
     ORDER BY a.employee_id, a.business_date, s.start_time`,
    asgParams,
  );
  const evParams: unknown[] = [companyId, addDays(start, -1), addDays(end, 2)];
  if (employeeIds) evParams.push(employeeIds);
  const ev = await db.query<{
    id: string;
    employee_id: string;
    kind: ShiftEvent["kind"];
    device_time: Date;
    device: string | null;
  }>(
    // sql-interp-allow: mảnh lọc là hằng nội bộ ("AND employee_id = ANY($4::uuid[])" hoặc rỗng); giá trị đi qua tham số $4.
    `SELECT id, employee_id, kind, device_time, device FROM attendance_event
     WHERE company_id = $1 AND status = 'accepted' AND voided_by_adjustment_id IS NULL
       AND device_time >= $2::date AND device_time < $3::date ${employeeIds ? "AND employee_id = ANY($4::uuid[])" : ""}`,
    evParams,
  );
  const byEmp = new Map<string, ShiftEvent[]>();
  for (const e of ev.rows) {
    (byEmp.get(e.employee_id) ?? byEmp.set(e.employee_id, []).get(e.employee_id)!).push({
      id: e.id,
      kind: e.kind,
      at: e.device_time,
      device: e.device,
    });
  }
  // OT và phép đã duyệt từ ngày nghỉ việc (`terminated_on` = ngày đầu tiên không còn làm) không phải công: người đó không còn làm (S-ID-39).
  const ot = await db.query<{ employee_id: string; business_date: string; m: string }>(
    // sql-interp-allow: mảnh lọc là hằng nội bộ ("AND employee_id = ANY($4::uuid[])" hoặc rỗng); giá trị đi qua tham số $4.
    `SELECT employee_id, business_date, sum(minutes) AS m FROM ot_request r
     WHERE company_id = $1 AND status = 'approved' AND business_date BETWEEN $2::date AND $3::date
       AND NOT EXISTS (SELECT 1 FROM employee x WHERE x.id = r.employee_id AND x.terminated_on <= r.business_date)
     ${employeeIds ? "AND employee_id = ANY($4::uuid[])" : ""} GROUP BY 1, 2`,
    params,
  );
  // Phút nghỉ phép tính vào ngày (giờ nghiệp vụ) bắt đầu của đơn đã duyệt.
  const lvParams: unknown[] = [companyId, start, end, BUSINESS_TZ];
  if (employeeIds) lvParams.push(employeeIds);
  const lv = await db.query<{ employee_id: string; d: string; m: string }>(
    // sql-interp-allow: mảnh lọc là hằng nội bộ ("AND employee_id = ANY($5::uuid[])" hoặc rỗng); giá trị đi qua tham số $5.
    `SELECT employee_id, (start_at AT TIME ZONE $4)::date::text AS d, sum(minutes) AS m FROM leave_request r
     WHERE company_id = $1 AND status = 'approved'
       AND (start_at AT TIME ZONE $4)::date BETWEEN $2::date AND $3::date
       AND NOT EXISTS (SELECT 1 FROM employee x WHERE x.id = r.employee_id AND x.terminated_on <= (r.start_at AT TIME ZONE $4)::date)
     ${employeeIds ? "AND employee_id = ANY($5::uuid[])" : ""} GROUP BY 1, 2`,
    lvParams,
  );
  const key = (e: string, d: string) => `${e}|${d}`;
  const otMap = new Map(ot.rows.map((r) => [key(r.employee_id, r.business_date), Number(r.m)]));
  const lvMap = new Map(lv.rows.map((r) => [key(r.employee_id, r.d), Number(r.m)]));
  const shiftsOf = new Map<string, { ids: string[]; defs: ShiftDefinition[] }>();
  for (const a of asg.rows) {
    const s = shiftsOf.get(a.employee_id) ?? { ids: [], defs: [] };
    shiftsOf.set(a.employee_id, s);
    s.ids.push(a.id);
    s.defs.push({
      businessDate: a.business_date,
      start: a.start_time,
      end: a.end_time,
      breakMinutes: a.break_minutes,
      tz: a.tz,
      earlyGraceMinutes: a.early_grace_minutes,
      lateGraceMinutes: a.late_grace_minutes,
    });
  }
  const results = new Map<string, ShiftResult>();
  for (const [emp, s] of shiftsOf)
    computeShifts(s.defs, byEmp.get(emp) ?? []).forEach((r, i) => results.set(s.ids[i]!, r));

  const hol = await db.query<{ d: string }>(
    "SELECT holiday_date AS d FROM holiday WHERE company_id = $1 AND holiday_date BETWEEN $2::date AND $3::date",
    [companyId, start, end],
  );
  const holidays = new Set(hol.rows.map((r) => r.d));
  const dayType = (d: string) => (holidays.has(d) ? ("holiday" as const) : null);
  /** Phần của dòng không gắn ca (chỉ phép, chỉ OT). */
  const noShift = (d: string) => ({
    missing: null,
    windowEnd: null,
    dayType: dayType(d),
    breakMinutes: 0,
    breakRecorded: false,
    lateMinutes: null,
    earlyMinutes: null,
    shift: null,
  });

  const lines: Line[] = [];
  const seen = new Set<string>();
  for (const a of asg.rows) {
    if (a.business_date < start || a.business_date > end) continue;
    const k = key(a.employee_id, a.business_date);
    const first = !seen.has(k);
    seen.add(k);
    const r = results.get(a.id)!;
    const missing = r.exceptions.some((e) => e.code === "MISSING_CHECKOUT") ? "checkout" : "checkin";
    lines.push({
      employeeId: a.employee_id,
      businessDate: a.business_date,
      shiftAssignmentId: a.id,
      status: r.status,
      presentMinutes: r.presentMinutes,
      // OT và phép của ngày gán vào ca đầu tiên trong ngày (không cộng trùng khi một ngày có nhiều ca).
      otApprovedMinutes: first ? (otMap.get(k) ?? 0) : 0,
      leaveMinutes: first ? (lvMap.get(k) ?? 0) : 0,
      missing: r.status === "incomplete" ? missing : null,
      windowEnd: new Date(r.shiftEnd.getTime() + minutesToMs(a.late_grace_minutes)),
      dayType: dayType(a.business_date),
      breakMinutes: r.breakMinutesApplied,
      breakRecorded: r.breakMode === "recorded",
      ...lateEarly(r),
      shift: {
        name: a.name,
        minutes: msToMinutes(r.shiftEnd.getTime() - r.shiftStart.getTime()),
        breakMinutes: a.break_minutes,
      },
    });
  }
  for (const [k, m] of lvMap) {
    if (seen.has(k)) continue;
    seen.add(k);
    const [employeeId2, d] = k.split("|") as [string, string];
    lines.push({
      employeeId: employeeId2,
      businessDate: d,
      shiftAssignmentId: null,
      status: "leave_only",
      presentMinutes: null,
      otApprovedMinutes: otMap.get(k) ?? 0,
      leaveMinutes: m,
      ...noShift(d),
    });
  }
  // OT đã duyệt vào ngày không có ca, không có phép (vd trực CN) — không được mất khỏi bảng công (review PR #8 #1).
  for (const [k, m] of otMap) {
    if (seen.has(k)) continue;
    const [employeeId3, d] = k.split("|") as [string, string];
    lines.push({
      employeeId: employeeId3,
      businessDate: d,
      shiftAssignmentId: null,
      status: "ot_only",
      presentMinutes: null,
      otApprovedMinutes: m,
      leaveMinutes: 0,
      ...noShift(d),
    });
  }
  return lines.sort((a, b) =>
    a.employeeId === b.employeeId
      ? a.businessDate < b.businessDate
        ? -1
        : 1
      : a.employeeId < b.employeeId
        ? -1
        : 1,
  );
}

// ---- Ngoại lệ chặn khoá --------------------------------------------------------------------------------------------

export interface PeriodException {
  ref: string;
  kind: "MISSING_CHECKOUT" | "MISSING_CHECKIN" | "NEEDS_REVIEW" | "PENDING_REQUEST";
  employeeId: string;
  /** Ngày nghiệp vụ (YYYY-MM-DD). */
  date: string;
  note: string | null;
}

/** Số liệu sống của kỳ: dòng công và ngoại lệ từ cùng một lần tính. */
export interface PeriodFacts {
  lines: Line[];
  exceptions: PeriodException[];
}

export const periodExceptions = async (
  db: Queryable,
  companyId: string,
  p: Period,
): Promise<PeriodException[]> => (await periodFacts(db, companyId, p)).exceptions;

/** `employeeIds`: chỉ những người này; bỏ trống = cả công ty. */
export async function periodFacts(
  db: Queryable,
  companyId: string,
  p: Period,
  employeeIds?: readonly string[],
): Promise<PeriodFacts> {
  const lines = await computeLines(db, companyId, p.startDate, p.endDate, employeeIds);
  const only = employeeIds && new Set(employeeIds);
  const wanted = <T extends { employee_id: string }>(rows: T[]) =>
    only ? rows.filter((r) => only.has(r.employee_id)) : rows;
  const out: PeriodException[] = [];
  for (const l of lines)
    if (l.status === "incomplete") {
      // Khoá riêng cho thiếu giờ vào: ngày hai ca, giải trình "thiếu giờ ra" của ca này không che ca kia.
      const ref = `line:${l.employeeId}:${l.businessDate}`;
      out.push({
        ref: l.missing === "checkin" ? `${ref}:in` : ref,
        kind: l.missing === "checkin" ? "MISSING_CHECKIN" : "MISSING_CHECKOUT",
        employeeId: l.employeeId,
        date: l.businessDate,
        note: null,
      });
    }
  const review = await db.query<{ id: string; employee_id: string; d: string }>(NEEDS_REVIEW_SQL, [
    companyId,
    p.startDate,
    p.endDate,
    BUSINESS_TZ,
  ]);
  for (const r of wanted(review.rows))
    out.push({
      ref: `event:${r.id}`,
      kind: "NEEDS_REVIEW",
      employeeId: r.employee_id,
      date: r.d,
      note: null,
    });
  const pending = await db.query<{ ref: string; employee_id: string; d: string }>(
    `SELECT 'leave:' || id AS ref, employee_id, (start_at AT TIME ZONE $4)::date::text AS d FROM leave_request WHERE company_id = $1 AND status = 'pending'
       AND (start_at AT TIME ZONE $4)::date BETWEEN $2::date AND $3::date
     UNION ALL
     SELECT 'ot:' || id, employee_id, business_date::text FROM ot_request WHERE company_id = $1 AND status = 'pending'
       AND business_date BETWEEN $2::date AND $3::date`,
    [companyId, p.startDate, p.endDate, BUSINESS_TZ],
  );
  for (const r of wanted(pending.rows))
    out.push({ ref: r.ref, kind: "PENDING_REQUEST", employeeId: r.employee_id, date: r.d, note: null });
  // Đơn sửa công chờ: xác định kỳ NGAY LÚC KIỂM theo ngày nghiệp vụ, không dùng `period_id` lưu lúc đề nghị (đơn gửi trước khi
  // HR tạo kỳ có period_id NULL và sẽ lọt). Lọc thô nới một ngày mỗi bên cho ca qua đêm, rồi tính ngày nghiệp vụ từng đơn.
  const adjustments = await db.query<{
    id: string;
    employee_id: string;
    at: Date;
    kind: ShiftEvent["kind"];
    target_event_id: string | null;
    device: string | null;
  }>(
    `SELECT j.id, j.employee_id, COALESCE(j.new_at, e.device_time) AS at, COALESCE(j.new_kind, e.kind) AS kind,
            j.target_event_id, e.device
     FROM attendance_adjustment j LEFT JOIN attendance_event e ON e.id = j.target_event_id AND e.company_id = j.company_id
     WHERE j.company_id = $1 AND j.status = 'pending'
       AND (COALESCE(j.new_at, e.device_time) AT TIME ZONE $4)::date BETWEEN $2::date - 1 AND $3::date + 1
     ORDER BY j.created_at, j.id`,
    [companyId, p.startDate, p.endDate, BUSINESS_TZ],
  );
  for (const j of wanted(adjustments.rows)) {
    const d = await businessDateOf(
      db,
      companyId,
      j.employee_id,
      j.at,
      j.kind,
      j.target_event_id ? { eventId: j.target_event_id, device: j.device } : {},
    );
    if (d >= p.startDate && d <= p.endDate)
      out.push({
        ref: `adjustment:${j.id}`,
        kind: "PENDING_REQUEST",
        employeeId: j.employee_id,
        date: d,
        note: null,
      });
  }
  const notes = await db.query<{ ref: string; note: string }>(
    "SELECT ref, note FROM period_exception_note WHERE period_id = $1",
    [p.id],
  );
  const noteMap = new Map(notes.rows.map((n) => [n.ref, n.note]));
  return { lines, exceptions: out.map((e) => ({ ...e, note: noteMap.get(e.ref) ?? null })) };
}

/** Nhân viên mà một ngoại lệ nói tới, theo dạng `ref` của `periodFacts`; ref lạ hoặc không còn đối tượng → null. */
async function employeeOfRef(db: Queryable, companyId: string, ref: string): Promise<string | null> {
  const parts = ref.split(":");
  const id = parseUuid(parts[1]);
  if (id === null) return null;
  if (parts[0] === "line") return id;
  const { rows } = await db.query<{ employee_id: string }>(
    `SELECT employee_id FROM attendance_event WHERE $3 = 'event' AND company_id = $1 AND id = $2
     UNION ALL SELECT employee_id FROM leave_request WHERE $3 = 'leave' AND company_id = $1 AND id = $2
     UNION ALL SELECT employee_id FROM ot_request WHERE $3 = 'ot' AND company_id = $1 AND id = $2
     UNION ALL SELECT employee_id FROM attendance_adjustment WHERE $3 = 'adjustment' AND company_id = $1 AND id = $2`,
    [companyId, id, parts[0]],
  );
  return rows[0]?.employee_id ?? null;
}

/**
 * Ghi/đổi giải trình cho một ngoại lệ ĐANG CÓ của kỳ chưa khoá (khoá hàng kỳ: không chen với `lockPeriod`).
 * `previous` = giải trình người dùng đang nhìn thấy (null = chưa có); khác bản hiện tại → 409, không ghi đè bản của người khác.
 */
export async function explainException(
  tx: Queryable,
  actor: ActorContext,
  periodId: string,
  ref: string,
  note: string,
  previous?: string | null,
) {
  requireHr(actor, periodId);
  const p = await loadPeriod(tx, actor.companyId, periodId, true);
  if (note.trim() === "") throw new AppError("VALIDATION", 422, tr("err.shared.canNoiDungGiaiTrinh"));
  if (p.status === "locked")
    throw new AppError("INVALID_STATE", 409, tr("err.attendance.kyDaKhoaKhongGiaiTrinh"));
  // Chỉ tính người của ngoại lệ này: dòng kỳ đang bị khoá, tính cả công ty sẽ chặn duyệt đơn của mọi người trong lúc đó.
  const who = await employeeOfRef(tx, actor.companyId, ref);
  const hit =
    who === null
      ? undefined
      : (await periodFacts(tx, actor.companyId, p, [who])).exceptions.find((e) => e.ref === ref);
  if (!hit) throw new AppError("NOT_FOUND", 404, tr("err.attendance.ngoaiLeKhongCon"));
  if (previous !== undefined && previous !== hit.note)
    throw new AppError("VERSION_CONFLICT", 409, tr("err.attendance.giaiTrinhDaDoi"));
  await tx.query(
    `INSERT INTO period_exception_note (period_id, ref, note, created_by_user_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT (period_id, ref) DO UPDATE SET note = EXCLUDED.note, created_by_user_id = EXCLUDED.created_by_user_id`,
    [periodId, ref, note, actor.userId],
  );
  await auditDecision(tx, actor, "period.explain", "attendance_period", periodId, {
    after: { ref },
    reason: note,
  });
}

// ---- Chuyển trạng thái, khoá, xuất -------------------------------------------------------------------------------

/**
 * Chuyển kỳ sang bước KẾ TIẾP (không nhảy, không lùi). Bước cuối (khoá) dùng `lockPeriod`. Mở đối chiếu phải kèm hạn
 * `reviewDeadline` (từ hôm nay); hạn chỉ để thông báo, không tự chuyển bước. Sang bước quản lý đã xác nhận thì mọi người có ngoại lệ hoặc
 * đang báo sai phải được quản lý xác nhận đúng số liệu hiện hành (S-AT-70).
 */
export async function advancePeriod(
  tx: Queryable,
  actor: ActorContext,
  periodId: string,
  to: PeriodStatus,
  reviewDeadline: string | null = null,
) {
  requireHr(actor, periodId);
  const p = await loadPeriod(tx, actor.companyId, periodId, true);
  const next = PERIOD_FLOW[PERIOD_FLOW.indexOf(p.status) + 1];
  if (to === "locked") throw new AppError("INVALID_STATE", 409, tr("err.attendance.khoaKyDungThaoTacKhoa"));
  if (to !== next)
    throw new AppError(
      "INVALID_STATE",
      409,
      tr("err.attendance.periodStepMismatch", {
        status: p.status,
        next: next ?? tr("err.attendance.noNextStep"),
      }),
    );
  if (to === "manager_confirmed")
    await requireSettled(tx, actor.companyId, p, await periodFacts(tx, actor.companyId, p));
  const today = localDate(new Date());
  if (to === "employee_review" && (reviewDeadline === null || reviewDeadline < today))
    throw new AppError("VALIDATION", 422, tr("err.attendance.hanDoiChieuDaQua"));
  // Kỳ mở đối chiếu trước khi có cột hạn: ghi ngày đóng đối chiếu, để lúc khoá không nhầm với kỳ được miễn xác nhận hồi tố.
  const deadline =
    to === "employee_review"
      ? reviewDeadline
      : (p.reviewDeadline ?? (to === "manager_confirmed" ? today : null));
  await tx.query("UPDATE attendance_period SET status = $2, review_deadline = $3 WHERE id = $1", [
    periodId,
    to,
    deadline,
  ]);
  await auditDecision(tx, actor, "period.advance", "attendance_period", periodId, {
    before: { status: p.status },
    after: { status: to, reviewDeadline: deadline },
  });
}

export async function lockPeriod(
  tx: Queryable,
  actor: ActorContext,
  periodId: string,
): Promise<{ version: number; checksum: string }> {
  requireHr(actor, periodId);
  const p = await loadPeriod(tx, actor.companyId, periodId, true);
  if (p.status !== "hr_closed")
    throw new AppError("INVALID_STATE", 409, tr("err.attendance.chiKhoaKyDaDuocHr"));
  const { lines, exceptions } = await periodFacts(tx, actor.companyId, p);
  const open = exceptions.filter((e) => !e.note);
  if (open.length > 0)
    throw new AppError("PERIOD_HAS_EXCEPTIONS", 409, tr("err.attendance.conNgoaiLeChuaXuLy"), {
      exceptions: open.map((e) => ({ ref: e.ref, kind: e.kind, employeeId: e.employeeId })),
    });
  await requireSettled(tx, actor.companyId, p, { lines, exceptions });
  await insertLines(tx, p.id, 1, lines);
  await tx.query(
    "UPDATE attendance_period SET status = 'locked', locked_at = now(), locked_by_user_id = $2, current_version = 1 WHERE id = $1",
    [p.id, actor.userId],
  );
  const exp = await writeExport(tx, actor, p, 1, null);
  await auditDecision(tx, actor, "period.lock", "attendance_period", p.id, {
    after: { version: 1, checksum: exp.checksum },
  });
  return { version: 1, checksum: exp.checksum };
}

/** Nội dung các dòng theo ngày, dạng so sánh được (hai lần tính cùng thứ tự dòng). */
function byDate(lines: Line[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of lines) out.set(l.businessDate, (out.get(l.businessDate) ?? "") + JSON.stringify(l));
  return out;
}

/** Số dòng tối đa mỗi câu INSERT khi chốt kỳ (giới hạn kích thước tham số mảng; 200×31 dòng = 7 câu). */
const LINE_BATCH = 1000;

/**
 * Ghi dòng công theo lô (AUD-PERF-001): mỗi lô một câu `INSERT … SELECT … FROM unnest(...)`, giá trị đi qua tham số mảng.
 * `WITH ORDINALITY` + `ORDER BY` giữ thứ tự chèn (id tăng) đúng thứ tự `lines`, như vòng lặp từng dòng trước đây.
 */
async function insertLines(tx: Queryable, periodId: string, version: number, lines: Line[]) {
  for (let i = 0; i < lines.length; i += LINE_BATCH) {
    const batch = lines.slice(i, i + LINE_BATCH);
    await tx.query(
      `INSERT INTO period_line (period_id, version, employee_id, business_date, shift_assignment_id, status, present_minutes,
         ot_approved_minutes, leave_minutes, day_type)
       SELECT $1, $2, u.employee_id, u.business_date, u.shift_assignment_id, u.status, u.present_minutes,
         u.ot_approved_minutes, u.leave_minutes, u.day_type
       FROM unnest($3::uuid[], $4::date[], $5::uuid[], $6::text[], $7::int[], $8::int[], $9::int[], $10::text[])
         WITH ORDINALITY AS u(employee_id, business_date, shift_assignment_id, status, present_minutes,
           ot_approved_minutes, leave_minutes, day_type, ord)
       ORDER BY u.ord`,
      [
        periodId,
        version,
        batch.map((l) => l.employeeId),
        batch.map((l) => l.businessDate),
        batch.map((l) => l.shiftAssignmentId),
        batch.map((l) => l.status),
        batch.map((l) => l.presentMinutes),
        batch.map((l) => l.otApprovedMinutes),
        batch.map((l) => l.leaveMinutes),
        batch.map((l) => l.dayType),
      ],
    );
  }
}

const CSV_HEADER = [
  "ma_nv",
  "ho_ten",
  "ngay",
  "trang_thai",
  "co_mat_phut",
  "ot_duyet_phut",
  "nghi_phep_phut",
  "loai_ngay",
];

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  // Chống CSV injection khi mở bằng Excel: ô bắt đầu bằng = + - @ được thêm nháy đơn.
  const safe = /^[=+\-@\t\r\n]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

async function writeExport(
  tx: Queryable,
  actor: ActorContext,
  p: Period,
  version: number,
  reason: string | null,
) {
  const { rows } = await tx.query<{
    code: string;
    full_name: string;
    business_date: string;
    status: string;
    present_minutes: number | null;
    ot: string;
    lv: string;
    day_type: string | null;
  }>(
    `SELECT e.code, e.full_name, l.business_date, l.status, l.present_minutes,
            l.ot_approved_minutes AS ot, l.leave_minutes AS lv, l.day_type
     FROM period_line l JOIN employee e ON e.id = l.employee_id
     WHERE l.period_id = $1 AND l.version = $2 ORDER BY e.code, l.business_date, l.shift_assignment_id NULLS LAST`,
    [p.id, version],
  );
  const body = [CSV_HEADER.join(",")]
    .concat(
      rows.map((r) =>
        [r.code, r.full_name, r.business_date, r.status, r.present_minutes, r.ot, r.lv, r.day_type]
          .map(csvCell)
          .join(","),
      ),
    )
    .join("\r\n");
  const content = "﻿" + body + "\r\n";
  const checksum = createHash("sha256").update(content, "utf8").digest("hex");
  await tx.query(
    `INSERT INTO period_export (period_id, version, generated_by_user_id, row_count, checksum, content, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [p.id, version, actor.userId, rows.length, checksum, content, reason],
  );
  return { checksum, rowCount: rows.length };
}

export interface ExportFile {
  periodCode: string;
  version: number;
  generatedAt: Date;
  generatedByUserId: string;
  rowCount: number;
  checksum: string;
  content: string;
}

/** Bản xuất (mặc định phiên bản mới nhất) — HR hoặc kế toán đọc bảng công đã khoá. */
export async function getExport(
  db: Queryable,
  actor: ActorContext,
  periodId: string,
  version?: number,
): Promise<ExportFile> {
  const res = { companyId: actor.companyId };
  if (!can(actor, "period.manage", res) && !can(actor, "period.read_locked", res))
    throw new AppError("FORBIDDEN", 403, tr("err.attendance.banKhongCoQuyenXemBang"), {
      action: "period.read_locked",
      object: { type: "attendance_period", id: periodId },
    });
  const p = await loadPeriod(db, actor.companyId, periodId);
  if (p.status !== "locked")
    throw new AppError("INVALID_STATE", 409, tr("err.attendance.kyChuaKhoaChuaCoBan"));
  const { rows } = await db.query<{
    version: number;
    generated_at: Date;
    generated_by_user_id: string;
    row_count: number;
    checksum: string;
    content: string;
  }>("SELECT * FROM period_export WHERE period_id = $1 AND version = $2", [
    p.id,
    version ?? p.currentVersion,
  ]);
  const r = rows[0];
  if (!r) throw new AppError("NOT_FOUND", 404, tr("err.attendance.khongCoPhienBanXuatNay"));
  return {
    periodCode: p.code,
    version: r.version,
    generatedAt: r.generated_at,
    generatedByUserId: r.generated_by_user_id,
    rowCount: r.row_count,
    checksum: r.checksum,
    content: r.content,
  };
}

// ---- Sửa công ------------------------------------------------------------------------------------------------------

export interface AdjustmentInput {
  employeeId: string;
  action: "add_event" | "void_event";
  targetEventId?: string;
  newKind?: ShiftEvent["kind"];
  newAt?: Date;
  reason: string;
}

async function periodOfDate(db: Queryable, companyId: string, date: string, lock = false) {
  const { rows } = await db.query<{ id: string; status: PeriodStatus }>(
    // sql-interp-allow: `lock` là boolean nội bộ, chỉ chọn giữa "FOR UPDATE" và rỗng.
    `SELECT id, status FROM attendance_period WHERE company_id = $1 AND $2::date BETWEEN start_date AND end_date
     ${lock ? "FOR UPDATE" : ""}`,
    [companyId, date],
  );
  return rows[0] ?? null;
}

/** Ngày nghiệp vụ của một thời điểm: ngày của ca được giao chứa nó (ca qua đêm), không thì ngày lịch giờ VN. */
export async function businessDateOf(
  db: Queryable,
  companyId: string,
  employeeId: string,
  t: Date,
  kind?: ShiftEvent["kind"],
  mark: EventMark = {},
): Promise<string> {
  const a = await findAssignment(db, companyId, employeeId, t, kind, mark);
  return a?.business_date ?? localDate(t);
}

/**
 * Thay đổi số liệu công của `employeeId` ở ngày nghiệp vụ `date` (duyệt điều chỉnh/OT/nghỉ, huỷ nghỉ): xác định kỳ
 * NGAY LÚC DUYỆT dưới khoá kỳ (không dùng cờ lưu lúc đề nghị — review PR #8 #2). Kỳ đã khoá → bắt buộc quyền HR;
 * trả hàm `finish` để gọi SAU khi ghi thay đổi: phát hành phiên bản số liệu + xuất mới (trả số phiên bản, null nếu không có).
 * `groupDates`: ngày của các ca liền kề — một cặp vào–ra vắt qua ranh kỳ đổi được cả kỳ bên cạnh; kỳ bên cạnh đã khoá mà có
 * dòng đổi thì cũng đòi quyền HR (chưa đủ quyền → ném lỗi, cả giao dịch lùi) và phát hành lại.
 */
export async function guardPeriodChange(
  tx: Queryable,
  actor: ActorContext,
  employeeId: string,
  date: string,
  reason: string,
  groupDates: readonly string[] = [],
): Promise<{ finish: () => Promise<number | null> }> {
  const locked = new Map<string, { own: boolean; before: Line[] }>();
  // Khoá theo thứ tự ngày để hai người duyệt cùng lúc không khoá chéo nhau.
  for (const d of [...new Set([date, ...groupDates])].sort()) {
    const p = await periodOfDate(tx, actor.companyId, d, true);
    if (p?.status !== "locked") continue;
    const seen = locked.get(p.id);
    if (d === date) requireHr(actor, p.id);
    if (seen) seen.own ||= d === date;
    else {
      const { startDate, endDate } = await loadPeriod(tx, actor.companyId, p.id);
      const before = await computeLines(tx, actor.companyId, startDate, endDate, employeeId);
      locked.set(p.id, { own: d === date, before });
    }
  }
  const finish = async () => {
    let version: number | null = null;
    for (const [id, { own, before }] of locked) {
      const v = await reissueAfterAdjustment(tx, actor, id, employeeId, before, own ? date : null, reason);
      if (own || version === null) version = v;
    }
    return version;
  };
  return { finish };
}

/**
 * Đề nghị sửa công (chính chủ hoặc người quản lý) — có trước/sau, lý do; sau khoá đánh dấu post_lock. Quyền xét theo phòng ban của nhân
 * viên ở NGÀY CÔNG (`scope_date`, xác định một lần lúc gửi), nên hộp duyệt, quyết định, thông báo và bình luận luôn cùng một người duyệt.
 */
export async function requestAdjustment(
  tx: Queryable,
  actor: ActorContext,
  a: AdjustmentInput,
): Promise<string> {
  const self = a.employeeId === actor.employeeId;
  const voided =
    a.action === "void_event" && a.targetEventId !== undefined
      ? (
          await tx.query<{ kind: ShiftEvent["kind"]; device_time: Date; device: string | null }>(
            "SELECT kind, device_time, device FROM attendance_event WHERE company_id = $1 AND id = $2 AND employee_id = $3",
            [actor.companyId, a.targetEventId, a.employeeId],
          )
        ).rows[0]
      : undefined;
  // Giờ, loại, thiết bị của lần chấm gốc không đổi được (trigger ở DB) nên đọc trước khi khoá là đủ. Chưa biết ngày công → xét theo hôm
  // nay: người ngoài phạm vi nhận 403 trước khi biết lần chấm có thật hay không.
  const when = voided?.device_time ?? (a.action === "add_event" ? a.newAt : undefined);
  const scopeDate = when
    ? await businessDateOf(
        tx,
        actor.companyId,
        a.employeeId,
        when,
        voided?.kind ?? a.newKind,
        voided ? { eventId: a.targetEventId, device: voided.device } : {},
      )
    : undefined;
  const res = await employeeResource(tx, actor.companyId, a.employeeId, scopeDate);
  await requireOn(tx, actor, self ? "adjustment.request_own" : "attendance.approve", res, {
    type: "employee",
    id: a.employeeId,
  });
  await requirePendingRoom(tx, actor.companyId, a.employeeId);
  if (a.reason.trim() === "") throw new AppError("VALIDATION", 422, tr("err.attendance.suaCongCanLyDo"));
  let before: unknown = null;
  let after: unknown;
  // Trường không thuộc thao tác → 422 rõ ràng, không âm thầm bỏ và không để ràng buộc DB ném lỗi 500.
  if (a.action === "void_event") {
    if (a.targetEventId === undefined || a.newKind !== undefined || a.newAt !== undefined)
      throw new AppError("VALIDATION", 422, tr("err.attendance.huySuKienSaiTruong"));
    const { rows } = await tx.query<{
      kind: ShiftEvent["kind"];
      device_time: Date;
      status: string;
      voided_by_adjustment_id: string | null;
    }>(
      "SELECT kind, device_time, status, voided_by_adjustment_id FROM attendance_event WHERE company_id = $1 AND id = $2 AND employee_id = $3 FOR UPDATE",
      [actor.companyId, a.targetEventId, a.employeeId],
    );
    const t = rows[0];
    if (!t) throw new AppError("NOT_FOUND", 404, tr("err.attendance.khongTimThaySuKienCua"));
    if (t.voided_by_adjustment_id)
      throw new AppError("INVALID_STATE", 409, tr("err.attendance.suKienDaBiHuy"));
    // Khoá hàng sự kiện ở trên: hai lần gửi cùng lúc cũng chỉ có một đề nghị huỷ đang chờ.
    const waiting = await tx.query(
      "SELECT 1 FROM attendance_adjustment WHERE company_id = $1 AND target_event_id = $2 AND status = 'pending'",
      [actor.companyId, a.targetEventId],
    );
    if (waiting.rows.length > 0)
      throw new AppError("INVALID_STATE", 409, tr("err.attendance.dangChoHuySuKien"));
    before = { kind: t.kind, at: t.device_time.toISOString(), status: t.status };
    after = { voided: true };
  } else {
    if (a.targetEventId !== undefined)
      throw new AppError("VALIDATION", 422, tr("err.attendance.themSuKienThuaSuKienGoc"));
    if (a.newKind === undefined || a.newAt === undefined)
      throw new AppError("VALIDATION", 422, tr("err.attendance.thieuLoaiVaThoiDiemSu"));
    // Sự kiện thêm tay không được ở tương lai (dung sai 5 phút cho lệch đồng hồ): chặn "chấm ra 23:59" khai trước.
    if (a.newAt.getTime() > Date.now() + minutesToMs(5))
      throw new AppError("VALIDATION", 422, tr("err.attendance.thoiDiemSuKienTuongLai"));
    after = { kind: a.newKind, at: a.newAt.toISOString() };
  }
  // Hai nhánh trên đã từ chối mọi trường hợp không có lần chấm, nên tới đây ngày công luôn có.
  const period = await periodOfDate(tx, actor.companyId, scopeDate!);
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO attendance_adjustment (company_id, employee_id, action, target_event_id, new_kind, new_at, reason, before, after,
       post_lock, period_id, created_by_user_id, scope_date) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [
      actor.companyId,
      a.employeeId,
      a.action,
      a.targetEventId ?? null,
      a.newKind ?? null,
      a.newAt ?? null,
      a.reason,
      JSON.stringify(before),
      JSON.stringify(after),
      period?.status === "locked",
      period?.id ?? null,
      actor.userId,
      scopeDate,
    ],
  );
  await auditDecision(tx, actor, "adjustment.request", "attendance_adjustment", rows[0]!.id, {
    before,
    after,
    reason: a.reason,
  });
  return rows[0]!.id;
}

export async function decideAdjustment(
  tx: Queryable,
  actor: ActorContext,
  id: string,
  decision: "approve" | "reject",
  note?: string | null,
): Promise<{ newExportVersion: number | null }> {
  const { rows } = await tx.query<{
    employee_id: string;
    action: "add_event" | "void_event";
    target_event_id: string | null;
    new_kind: ShiftEvent["kind"] | null;
    new_at: Date | null;
    status: string;
    post_lock: boolean;
    period_id: string | null;
    created_by_user_id: string;
    reason: string;
    scope_date: string | null;
  }>("SELECT * FROM attendance_adjustment WHERE company_id = $1 AND id = $2 FOR UPDATE", [
    actor.companyId,
    id,
  ]);
  const adj = rows[0];
  if (!adj) throw new AppError("NOT_FOUND", 404, tr("err.attendance.khongTimThayDeNghiSua"));
  const res = await employeeResource(tx, actor.companyId, adj.employee_id, adj.scope_date ?? undefined);
  await requireOn(tx, actor, "attendance.approve", res, { type: "attendance_adjustment", id });
  requireNotSelf(actor, adj.created_by_user_id, adj.employee_id);
  if (adj.status !== "pending")
    throw new AppError("INVALID_STATE", 409, tr("err.attendance.deNghiDaDuocXuLy"));
  if (decision === "reject" && !note?.trim())
    throw new AppError("VALIDATION", 422, tr("err.shared.tuChoiCanLyDo"));
  let newExportVersion: number | null = null;
  if (decision === "approve") {
    let at = adj.new_at;
    let kind = adj.new_kind;
    let mark: EventMark = {};
    if (adj.action === "void_event") {
      const t = await tx.query<{ device_time: Date; kind: ShiftEvent["kind"]; device: string | null }>(
        "SELECT device_time, kind, device FROM attendance_event WHERE id = $1",
        [adj.target_event_id],
      );
      at = t.rows[0]!.device_time;
      kind = t.rows[0]!.kind;
      mark = { eventId: adj.target_event_id, device: t.rows[0]!.device };
    }
    // Kỳ xác định lúc DUYỆT theo ngày nghiệp vụ; kỳ đã khoá → chỉ HR, phát hành phiên bản mới.
    const asg = await findAssignment(tx, actor.companyId, adj.employee_id, at!, kind!, mark);
    const guard = await guardPeriodChange(
      tx,
      actor,
      adj.employee_id,
      asg?.business_date ?? localDate(at!),
      // Chỉ mã đề nghị: period_export không sửa được nên không chép lý do (văn bản tự do của nhân viên) vào đó.
      tr("msg.attendance.adjustmentPeriodRef", { id }),
      asg?.groupDates,
    );
    if (adj.action === "add_event") {
      // Ghép cặp theo thiết bị (C1): sự kiện thêm tay phải mang thiết bị của lần vào/ra mà nó khép lại, nếu không vẫn "thiếu giờ".
      const device = asg ? await manualEventDevice(tx, adj.employee_id, asg, kind!, at!) : null;
      await tx.query(
        `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time,
           server_received_at, source, shift_assignment_id, status, device)
         VALUES ($1, $2, $3, 'adjustment', $4, $5, now(), 'manual_request', $6, 'accepted', $7)`,
        [actor.companyId, adj.employee_id, `adj:${id}`, adj.new_kind, adj.new_at, asg?.id ?? null, device],
      );
    } else {
      const u = await tx.query(
        "UPDATE attendance_event SET voided_by_adjustment_id = $2 WHERE id = $1 AND voided_by_adjustment_id IS NULL",
        [adj.target_event_id, id],
      );
      if (u.rowCount === 0) throw new AppError("INVALID_STATE", 409, tr("err.attendance.suKienDaBiHuyBoi"));
    }
    newExportVersion = await guard.finish();
    if (newExportVersion !== null)
      await tx.query("UPDATE attendance_adjustment SET post_lock = true WHERE id = $1", [id]);
  }
  await tx.query(
    "UPDATE attendance_adjustment SET status = $2, decided_by_user_id = $3, decided_at = now(), decision_note = $4 WHERE id = $1",
    [id, decision === "approve" ? "approved" : "rejected", actor.userId, note ?? null],
  );
  await notifyDecision(tx, actor, "adjustment", id, adj.employee_id, decision);
  await auditDecision(tx, actor, `adjustment.${decision}`, "attendance_adjustment", id, {
    reason: note ?? null,
  });
  return { newExportVersion };
}

/**
 * Sau khoá: phiên bản số liệu mới = bản hiện tại, chỉ thay dòng ở những NGÀY mà thay đổi vừa duyệt làm đổi kết quả của nhân
 * viên đó (`before` = số liệu tính ngay trước thay đổi); xuất phiên bản mới. Ngày khác giữ nguyên số đã chốt dù cách tính hay
 * mẫu ca đã đổi từ lúc khoá — kỳ khoá không được trôi số liệu theo một điều chỉnh không liên quan. Ngày của chính thay đổi
 * (`date`; null = kỳ bên cạnh) luôn được thay: số đã chốt có thể sai trong khi số tính trước và sau thay đổi giống nhau.
 * Kỳ bên cạnh không có dòng nào đổi → không phát hành, trả null.
 */
async function reissueAfterAdjustment(
  tx: Queryable,
  actor: ActorContext,
  periodId: string,
  employeeId: string,
  before: Line[],
  date: string | null,
  reason: string,
): Promise<number | null> {
  const p = await loadPeriod(tx, actor.companyId, periodId, true);
  const next = p.currentVersion + 1;
  const after = await computeLines(tx, actor.companyId, p.startDate, p.endDate, employeeId);
  const old = byDate(before);
  const now = byDate(after);
  const changed = [...new Set([...old.keys(), ...now.keys()])].filter((d) => old.get(d) !== now.get(d));
  if (date !== null && !changed.includes(date)) changed.push(date);
  if (changed.length === 0) return null;
  requireHr(actor, p.id);
  await tx.query(
    `INSERT INTO period_line (period_id, version, employee_id, business_date, shift_assignment_id, status, present_minutes,
       ot_approved_minutes, leave_minutes, note, day_type)
     SELECT period_id, $2, employee_id, business_date, shift_assignment_id, status, present_minutes, ot_approved_minutes,
       leave_minutes, note, day_type FROM period_line WHERE period_id = $1 AND version = $3
       AND NOT (employee_id = $4 AND business_date = ANY($5::date[]))`,
    [p.id, next, p.currentVersion, employeeId, changed],
  );
  await insertLines(
    tx,
    p.id,
    next,
    after.filter((l) => changed.includes(l.businessDate)),
  );
  await tx.query("UPDATE attendance_period SET current_version = $2 WHERE id = $1", [p.id, next]);
  await writeExport(tx, actor, p, next, reason);
  return next;
}
