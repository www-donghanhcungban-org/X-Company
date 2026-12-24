// Đối chiếu bảng công (F-006): nhân viên xác nhận hoặc báo sai công của CHÍNH MÌNH khi kỳ ở bước rà soát; quản lý xác nhận, trả lời trong
// phạm vi `attendance.approve`, không cho chính mình, tới trước khi khoá. Xác nhận chỉ thêm (bảng cấm UPDATE/DELETE), dòng mới nhất thắng.
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { localDate } from "../nen/time.ts";
import {
  reviewPeople,
  unsettled,
  type Decision,
  type Mark,
  type MarkState,
  type PersonReview,
} from "./confirmations.ts";
import {
  loadPeriod,
  periodFacts,
  type Line,
  type Period,
  type PeriodException,
  type PeriodFacts,
} from "./period.ts";
import { getPeriod, REVIEWABLE, toPeriod, type PeriodRow } from "./period-view.ts";
import { actionScope, auditDecision, employeeResource, requireOn } from "./scope.ts";
import { lockEmployees } from "./shifts.ts";

export interface ConfirmInput {
  /** Có = quản lý xác nhận công của người này; không có = nhân viên xác nhận công của mình. */
  employeeId: string | null;
  decision: Decision;
  note: string | null;
  /** Dấu số liệu đang hiện trên màn hình (nhân viên: `hash`, quản lý: `managerSeen`); khác hiện hành → 409. */
  lineHash: string;
  /** Quản lý: lần báo sai đang thấy trên màn hình; nhân viên vừa báo sai (hoặc báo lại) → 409 để không trả lời điều chưa đọc. */
  disputeId: number | null;
}

/** Thứ tự khoá: nhân viên (chung khoá với chấm công) → kỳ (chia sẻ, chờ nếu đang chuyển bước hoặc khoá) → audit. */
export async function confirmPeriod(
  tx: Queryable,
  actor: ActorContext,
  periodId: string,
  i: ConfirmInput,
): Promise<void> {
  const stage = i.employeeId === null ? "employee" : "manager";
  const target = i.employeeId ?? actor.employeeId;
  if (target === null) throw new AppError("NO_EMPLOYEE", 403, t("err.shared.taiKhoanKhongGanHoSo"));
  const resource = await employeeResource(tx, actor.companyId, target);
  const employeeId = resource.ownerEmployeeId;
  await requireOn(tx, actor, stage === "employee" ? "attendance.write_own" : "attendance.approve", resource, {
    type: "employee",
    id: employeeId,
  });
  if (stage === "manager" && employeeId === actor.employeeId)
    throw new AppError("SELF_APPROVAL", 409, t("err.attendance.khongTuXacNhanCong"));
  const text = (i.note ?? "").trim();
  const note = text === "" ? null : text;
  if (i.decision === "disputed" && note === null)
    throw new AppError("VALIDATION", 422, t("err.attendance.baoSaiCanGhiChu"));

  await lockEmployees(tx, [employeeId]);
  const p = await loadPeriod(tx, actor.companyId, periodId, "share");
  if (stage === "employee" ? p.status !== "employee_review" : !REVIEWABLE.includes(p.status))
    throw new AppError(
      "INVALID_STATE",
      409,
      stage === "employee" ? t("err.attendance.khongConDoiChieu") : t("err.attendance.kyKhongNhanXacNhan"),
    );
  const facts = await periodFacts(tx, actor.companyId, p, [employeeId]);
  const now = (await reviewPeople(tx, actor.companyId, p.id, facts, [employeeId])).get(employeeId)!;
  if (i.lineHash !== (stage === "manager" ? now.managerSeen : now.hash))
    throw new AppError("VERSION_CONFLICT", 409, t("err.attendance.bangCongDaDoi"));
  if (stage === "manager") {
    const dispute = openDispute(now);
    if ((dispute?.id ?? null) !== i.disputeId)
      throw new AppError("VERSION_CONFLICT", 409, t("err.attendance.nhanVienVuaBaoLai"));
    if (dispute !== null && note === null)
      throw new AppError("VALIDATION", 422, t("err.attendance.traLoiBaoSai"));
  }
  await tx.query(
    `INSERT INTO period_confirmation (company_id, period_id, employee_id, stage, decision, note, line_hash, actor_user_id, exception_refs)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      actor.companyId,
      p.id,
      employeeId,
      stage,
      i.decision,
      note,
      now.hash,
      actor.userId,
      stage === "manager" ? now.exceptions.map((e) => e.ref) : null,
    ],
  );
  // Ghi chú là văn bản tự do của người lao động: ở lại bảng xác nhận, không chép vào nhật ký (không xoá được).
  await auditDecision(tx, actor, "period.confirm", "attendance_period", p.id, {
    after: { employeeId, stage, decision: i.decision, lines: now.hash },
  });
}

/** Lần báo sai còn hiệu lực của nhân viên (lần gần nhất của họ là báo sai); null = không có. */
const openDispute = (x: PersonReview): Mark | null =>
  x.employee?.decision === "disputed" ? x.employee : null;

// ---- Đọc: bảng công của một người -----------------------------------------------------------------------------------

export interface SheetLine {
  key: string;
  date: string;
  shiftName: string | null;
  status: Line["status"];
  missing: Line["missing"];
  dayType: Line["dayType"];
  presentMinutes: number | null;
  /** null = không có trong số đã chốt (kỳ khoá chỉ lưu có mặt, làm thêm, nghỉ phép). */
  breakMinutes: number | null;
  lateMinutes: number | null;
  earlyMinutes: number | null;
  otApprovedMinutes: number;
  leaveMinutes: number;
}

export interface Sheet {
  period: PeriodRow;
  lines: SheetLine[];
  exceptions: Pick<PeriodException, "ref" | "kind" | "date">[];
  /** null = kỳ đã khoá, chỉ xem số đã chốt. */
  review: PersonReview | null;
  /** Lần báo sai quản lý cần trả lời. */
  dispute: Mark | null;
}

async function lockedLines(db: Queryable, p: PeriodRow, employeeId: string): Promise<SheetLine[]> {
  const { rows } = await db.query<{
    id: string;
    business_date: string;
    name: string | null;
    status: Line["status"];
    day_type: Line["dayType"];
    present_minutes: number | null;
    ot_approved_minutes: number;
    leave_minutes: number;
  }>(
    `SELECT l.id, l.business_date, s.name, l.status, l.day_type, l.present_minutes, l.ot_approved_minutes, l.leave_minutes
     FROM period_line l LEFT JOIN shift_assignment a ON a.id = l.shift_assignment_id
     LEFT JOIN shift_template s ON s.id = a.shift_template_id
     WHERE l.period_id = $1 AND l.version = $2 AND l.employee_id = $3 ORDER BY l.business_date, s.start_time, l.id`,
    [p.id, p.current_version, employeeId],
  );
  return rows.map((r) => ({
    key: r.id,
    date: r.business_date,
    shiftName: r.name,
    status: r.status,
    missing: null,
    dayType: r.day_type,
    presentMinutes: r.present_minutes,
    breakMinutes: null,
    lateMinutes: null,
    earlyMinutes: null,
    otApprovedMinutes: r.ot_approved_minutes,
    leaveMinutes: r.leave_minutes,
  }));
}

async function sheetOf(
  db: Queryable,
  companyId: string,
  period: PeriodRow,
  employeeId: string,
): Promise<Sheet> {
  if (period.status === "locked")
    return {
      period,
      lines: await lockedLines(db, period, employeeId),
      exceptions: [],
      review: null,
      dispute: null,
    };
  const facts = await periodFacts(db, companyId, toPeriod(period), [employeeId]);
  const review = (await reviewPeople(db, companyId, period.id, facts, [employeeId])).get(employeeId)!;
  return {
    period,
    lines: facts.lines.map((l) => ({
      key: `${l.businessDate}:${l.shiftAssignmentId ?? ""}`,
      date: l.businessDate,
      shiftName: l.shift?.name ?? null,
      status: l.status,
      missing: l.missing,
      dayType: l.dayType,
      presentMinutes: l.presentMinutes,
      breakMinutes: l.shift === null || l.presentMinutes === null ? null : l.breakMinutes,
      lateMinutes: l.lateMinutes,
      earlyMinutes: l.earlyMinutes,
      otApprovedMinutes: l.otApprovedMinutes,
      leaveMinutes: l.leaveMinutes,
    })),
    exceptions: facts.exceptions.map((e) => ({ ref: e.ref, kind: e.kind, date: e.date })),
    review,
    dispute: openDispute(review),
  };
}

/** Các kỳ đã mở đối chiếu của công ty, kỳ đang đối chiếu trước, rồi mới nhất trước. Kỳ đang mở thì nhân viên chưa thấy. */
export async function myPeriods(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
): Promise<Page<PeriodRow>> {
  const { rows } = await db.query<PeriodRow>(
    `SELECT id, code, start_date, end_date, status, current_version, locked_at, review_deadline
     FROM attendance_period WHERE company_id = $1 AND status <> 'open'
     ORDER BY (status = 'employee_review') DESC, start_date DESC, id LIMIT $2 OFFSET $3`,
    [actor.companyId, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

/** Bảng công của CHÍNH MÌNH trong một kỳ đã mở đối chiếu; kỳ khác → 404. */
export async function mySheet(db: Queryable, actor: ActorContext, periodId: string): Promise<Sheet> {
  if (actor.employeeId === null) throw new AppError("NO_EMPLOYEE", 403, t("err.shared.taiKhoanKhongGanHoSo"));
  const { rows } = await db.query<PeriodRow>(
    `SELECT id, code, start_date, end_date, status, current_version, locked_at, review_deadline
     FROM attendance_period WHERE company_id = $1 AND id = $2 AND status <> 'open'`,
    [actor.companyId, periodId],
  );
  if (!rows[0]) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayKyCong"));
  return sheetOf(db, actor.companyId, rows[0], actor.employeeId);
}

// ---- Đọc: phần của quản lý ------------------------------------------------------------------------------------------

export interface PersonRow {
  employeeId: string;
  code: string;
  name: string;
  state: MarkState;
  managerState: MarkState;
  exceptions: number;
  /** Còn cần quản lý xác nhận (chặn chuyển bước hoặc khoá). */
  waiting: boolean;
}
export interface PeoplePage extends Page<PersonRow> {
  counts: Record<MarkState, number>;
  waiting: number;
}

/** Nhân viên actor được xác nhận công (`attendance.approve`), theo nơi làm việc hôm nay, cùng quyết định với `can()` lúc ghi. */
async function approvable(db: Queryable, actor: ActorContext) {
  const s = actionScope(actor, "attendance.approve");
  const { rows } = await db.query<{ id: string; code: string; full_name: string }>(
    `SELECT e.id, e.code, e.full_name FROM employee e
     LEFT JOIN employment_history h ON h.employee_id = e.id AND h.valid_from <= $5::date AND (h.valid_to IS NULL OR h.valid_to > $5::date)
     LEFT JOIN department d ON d.id = h.department_id
     WHERE e.company_id = $1 AND ($2 OR d.id = ANY($3::uuid[]) OR d.branch_id = ANY($4::uuid[]))`,
    [actor.companyId, s.company, s.departmentIds, s.branchIds, localDate(new Date())],
  );
  return { all: s.company, who: new Map(rows.map((r) => [r.id, r])) };
}

/** Tình trạng đối chiếu của từng người trong phạm vi; người còn cần quản lý xác nhận đứng trước, rồi theo mã. */
export async function periodPeople(
  db: Queryable,
  actor: ActorContext,
  period: PeriodRow,
  page: PageRequest,
  facts?: PeriodFacts,
): Promise<PeoplePage> {
  const { all, who } = await approvable(db, actor);
  const ids = all ? undefined : [...who.keys()];
  const p: Period = toPeriod(period);
  const data = facts ?? (await periodFacts(db, actor.companyId, p, ids));
  const people = [...(await reviewPeople(db, actor.companyId, p.id, data)).values()].filter((x) =>
    who.has(x.employeeId),
  );
  const waiting = new Set(unsettled(p, people).map((x) => x.employeeId));
  const counts: Record<MarkState, number> = { none: 0, confirmed: 0, disputed: 0, stale: 0 };
  for (const x of people) counts[x.state]++;
  const rows = people
    .map((x) => ({
      employeeId: x.employeeId,
      code: who.get(x.employeeId)!.code,
      name: who.get(x.employeeId)!.full_name,
      state: x.state,
      managerState: x.managerState,
      exceptions: x.exceptions.length,
      waiting: waiting.has(x.employeeId),
    }))
    .sort((a, b) =>
      a.waiting === b.waiting ? (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) : a.waiting ? -1 : 1,
    );
  return {
    ...toPage(rows.slice(page.offset, page.offset + fetchLimit(page)), page),
    counts,
    waiting: waiting.size,
  };
}

/** Bảng công của một nhân viên trong phạm vi, để quản lý xem trước khi xác nhận; kỳ hoặc người ngoài phạm vi → 403/404. */
export async function personSheet(
  db: Queryable,
  actor: ActorContext,
  periodId: string,
  target: string,
): Promise<Sheet & { employeeId: string; code: string; name: string }> {
  const resource = await employeeResource(db, actor.companyId, target);
  const employeeId = resource.ownerEmployeeId;
  await requireOn(db, actor, "attendance.approve", resource, { type: "employee", id: employeeId });
  const period = await getPeriod(db, actor, periodId);
  if (!REVIEWABLE.includes(period.status))
    throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayKyCong"));
  const { rows } = await db.query<{ code: string; full_name: string }>(
    "SELECT code, full_name FROM employee WHERE company_id = $1 AND id = $2",
    [actor.companyId, employeeId],
  );
  return {
    ...(await sheetOf(db, actor.companyId, period, employeeId)),
    employeeId,
    code: rows[0]!.code,
    name: rows[0]!.full_name,
  };
}
