// Phần ĐỌC của kỳ công cho HR, kế toán và người duyệt công (F-006): danh sách kỳ, chi tiết, ngoại lệ có phân trang, phiên bản xuất, tải CSV.
// Kỳ công là dữ liệu cả công ty nên quyền xét ở phạm vi công ty: `period.manage` thấy mọi kỳ; `period.read_locked` chỉ thấy kỳ đã
// khoá; người duyệt công (`attendance.approve`) thấy kỳ đang đối chiếu để xác nhận, còn từng nhân viên lọc theo
// phạm vi (period-confirm.ts). Tải CSV cần THÊM `export.sensitive` (R6: không suy ra từ vai trò nào).
import { can, canSomewhere, type ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import {
  getExport,
  PERIOD_FLOW,
  periodFacts,
  type ExportFile,
  type Period,
  type PeriodException,
  type PeriodFacts,
  type PeriodStatus,
} from "./period.ts";
import { shortBreaks } from "./rest-warnings.ts";
import { auditDecision, requireOn } from "./scope.ts";

/** Các bước mà quản lý còn xác nhận công được: từ lúc mở đối chiếu tới trước khi khoá. */
export const REVIEWABLE: readonly PeriodStatus[] = ["employee_review", "manager_confirmed", "hr_closed"];

export const canManagePeriods = (a: ActorContext): boolean =>
  can(a, "period.manage", { companyId: a.companyId });
export const canReadPeriods = (a: ActorContext): boolean =>
  canManagePeriods(a) || can(a, "period.read_locked", { companyId: a.companyId });
export const canExportPeriods = (a: ActorContext): boolean =>
  canReadPeriods(a) && can(a, "export.sensitive", { companyId: a.companyId });

export const canReviewPeriods = (a: ActorContext): boolean => canSomewhere(a, "attendance.approve");
/** Mở được trang Kỳ công. */
export const canViewPeriods = (a: ActorContext): boolean => canReadPeriods(a) || canReviewPeriods(a);

/** Các bước của kỳ mà người này được thấy. */
function visibleStatuses(a: ActorContext): readonly PeriodStatus[] {
  if (canManagePeriods(a)) return PERIOD_FLOW;
  return [...(canReviewPeriods(a) ? REVIEWABLE : []), ...(canReadPeriods(a) ? (["locked"] as const) : [])];
}

async function requireRead(db: Queryable, actor: ActorContext, id: string | null): Promise<void> {
  if (!canViewPeriods(actor))
    await requireOn(
      db,
      actor,
      "period.read_locked",
      { companyId: actor.companyId },
      { type: "attendance_period", id: id ?? "*" },
    );
}

export interface PeriodRow {
  id: string;
  code: string;
  start_date: string;
  end_date: string;
  status: PeriodStatus;
  current_version: number;
  locked_at: Date | null;
  review_deadline: string | null;
}

/** Kỳ mới nhất trước, chỉ những bước người này được thấy (`visibleStatuses`). */
export async function listPeriods(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
): Promise<Page<PeriodRow>> {
  await requireRead(db, actor, null);
  const { rows } = await db.query<PeriodRow>(
    `SELECT id, code, start_date, end_date, status, current_version, locked_at, review_deadline FROM attendance_period WHERE company_id = $1 AND status = ANY($2::text[])
     ORDER BY start_date DESC, id LIMIT $3 OFFSET $4`,
    [actor.companyId, visibleStatuses(actor), fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

/** Một kỳ; không có, công ty khác, hoặc ở bước người này không được thấy → 404. */
export async function getPeriod(db: Queryable, actor: ActorContext, id: string): Promise<PeriodRow> {
  await requireRead(db, actor, id);
  const { rows } = await db.query<PeriodRow>(
    `SELECT id, code, start_date, end_date, status, current_version, locked_at, review_deadline FROM attendance_period WHERE company_id = $1 AND id = $2 AND status = ANY($3::text[])`,
    [actor.companyId, id, visibleStatuses(actor)],
  );
  if (!rows[0]) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayKyCong"));
  return rows[0];
}

export interface ExceptionItem {
  ref: string;
  kind: PeriodException["kind"];
  date: string;
  employee_code: string;
  employee_name: string;
  /** Giải trình đã ghi; null = chưa có (còn chặn khoá). */
  note: string | null;
  /** Chỉ với sự kiện cần xác minh: loại, giờ chấm và mã lý do. */
  event: { kind: string; at: Date; reason: string | null } | null;
}
export interface ExceptionPage extends Page<ExceptionItem> {
  total: number;
  /** Số ngoại lệ chưa giải trình: còn > 0 thì chưa khoá được. */
  open: number;
}

export const toPeriod = (r: PeriodRow): Period => ({
  id: r.id,
  code: r.code,
  startDate: r.start_date,
  endDate: r.end_date,
  status: r.status,
  currentVersion: r.current_version,
  reviewDeadline: r.review_deadline,
});

/** Số liệu sống của kỳ cho người quản lý kỳ; kỳ đã khoá → rỗng (số đã chốt nằm ở bản xuất). Trang gọi một lần rồi truyền cho các danh sách. */
export async function loadFacts(db: Queryable, actor: ActorContext, id: string): Promise<PeriodFacts> {
  await requireOn(
    db,
    actor,
    "period.manage",
    { companyId: actor.companyId },
    { type: "attendance_period", id },
  );
  const r = await getPeriod(db, actor, id);
  return r.status === "locked"
    ? { lines: [], exceptions: [] }
    : periodFacts(db, actor.companyId, toPeriod(r));
}

type Person = { id: string; code: string; full_name: string };
async function people(
  db: Queryable,
  companyId: string,
  ids: readonly string[],
): Promise<Map<string, Person>> {
  const { rows } = await db.query<Person>(
    "SELECT id, code, full_name FROM employee WHERE company_id = $1 AND id = ANY($2::uuid[])",
    [companyId, [...new Set(ids)]],
  );
  return new Map(rows.map((e) => [e.id, e]));
}

export interface ShortBreakItem {
  employee_code: string;
  employee_name: string;
  date: string;
  shift_name: string;
  actual_minutes: number;
  required_minutes: number;
}

/** Ca có nghỉ ghi nhận ngắn hơn nghỉ của mẫu ca (S-AT-73), theo ngày rồi mã nhân viên. Chỉ cảnh báo, không chặn chốt công. */
export async function listShortBreaks(
  db: Queryable,
  actor: ActorContext,
  id: string,
  page: PageRequest,
  facts?: PeriodFacts,
): Promise<Page<ShortBreakItem> & { total: number }> {
  const all = shortBreaks((facts ?? (await loadFacts(db, actor, id))).lines);
  const who = await people(
    db,
    actor.companyId,
    all.map((x) => x.employeeId),
  );
  const items = all
    .map((x) => ({
      employee_code: who.get(x.employeeId)?.code ?? "",
      employee_name: who.get(x.employeeId)?.full_name ?? "",
      date: x.businessDate,
      shift_name: x.shiftName,
      actual_minutes: x.actualMinutes,
      required_minutes: x.requiredMinutes,
    }))
    .sort((a, b) => (`${a.date}|${a.employee_code}` < `${b.date}|${b.employee_code}` ? -1 : 1));
  return { ...toPage(items.slice(page.offset, page.offset + fetchLimit(page)), page), total: all.length };
}

/** Ngoại lệ của kỳ tính ngay lúc đọc (cùng hàm với lúc khoá), xếp theo mã nhân viên rồi ngày. Kỳ đã khoá → rỗng. */
export async function listExceptions(
  db: Queryable,
  actor: ActorContext,
  id: string,
  page: PageRequest,
  facts?: PeriodFacts,
): Promise<ExceptionPage> {
  const all = (facts ?? (await loadFacts(db, actor, id))).exceptions;
  const who = await people(
    db,
    actor.companyId,
    all.map((e) => e.employeeId),
  );
  const key = (e: PeriodException) => `${who.get(e.employeeId)?.code ?? ""}\n${e.date}\n${e.ref}`;
  const sorted = all.map((e) => ({ e, k: key(e) })).sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
  const slice = toPage(
    sorted.slice(page.offset, page.offset + fetchLimit(page)).map((x) => x.e),
    page,
  );
  const eventIds = slice.items.filter((e) => e.kind === "NEEDS_REVIEW").map((e) => e.ref.slice(6)); // bỏ "event:"
  const ev = await db.query<{ id: string; kind: string; at: Date; reason: string | null }>(
    `SELECT id, kind, device_time AS at, review_reason AS reason FROM attendance_event
     WHERE company_id = $1 AND id = ANY($2::uuid[])`,
    [actor.companyId, eventIds],
  );
  const events = new Map(ev.rows.map((e) => [`event:${e.id}`, { kind: e.kind, at: e.at, reason: e.reason }]));
  return {
    ...slice,
    items: slice.items.map((e) => ({
      ref: e.ref,
      kind: e.kind,
      date: e.date,
      employee_code: who.get(e.employeeId)?.code ?? "",
      employee_name: who.get(e.employeeId)?.full_name ?? "",
      note: e.note,
      event: events.get(e.ref) ?? null,
    })),
    total: all.length,
    open: all.filter((e) => e.note === null).length,
  };
}

export interface ExportRow {
  version: number;
  generated_at: Date;
  row_count: number;
  checksum: string;
  /** Lý do phát hành lại; chỉ trả cho người quản lý kỳ (có thể nhắc việc riêng của nhân viên). */
  reason: string | null;
  /** Ai đã xác nhận nhận đúng phiên bản này, sớm nhất trước; rỗng = chưa nhận. */
  receipts: { name: string; received_at: string }[];
  /** Chính người xem đã xác nhận nhận. */
  received: boolean;
}

/** Các phiên bản xuất của một kỳ, mới nhất trước (không kèm nội dung). */
export async function listExports(
  db: Queryable,
  actor: ActorContext,
  id: string,
  page: PageRequest,
): Promise<Page<ExportRow>> {
  await getPeriod(db, actor, id);
  const { rows } = await db.query<ExportRow>(
    `SELECT x.version, x.generated_at, x.row_count, x.checksum, CASE WHEN $2 THEN x.reason END AS reason,
            r.receipts, r.received
     FROM period_export x
     CROSS JOIN LATERAL (
       SELECT COALESCE(json_agg(json_build_object('name', u.display_name, 'received_at', c.received_at)
                ORDER BY c.received_at, c.user_id), '[]') AS receipts,
              COALESCE(bool_or(c.user_id = $5), false) AS received
       FROM period_receipt c JOIN app_user u ON u.id = c.user_id
       WHERE c.period_id = x.period_id AND c.version = x.version
     ) r
     WHERE x.period_id = $1 ORDER BY x.version DESC LIMIT $3 OFFSET $4`,
    [id, canManagePeriods(actor), fetchLimit(page), page.offset, actor.userId],
  );
  return toPage(rows, page);
}

/**
 * Kế toán xác nhận đã nhận đúng phiên bản xuất: cùng quyền với tải CSV, mã kiểm phải khớp phiên bản đó. Gửi lại là không đổi gì (giữ
 * lần nhận đầu). Phiên bản phát hành sau điều chỉnh cần xác nhận riêng.
 */
export async function receiveExport(
  tx: Queryable,
  actor: ActorContext,
  id: string,
  version: number,
  checksum: string,
): Promise<void> {
  await getPeriod(tx, actor, id);
  await requireOn(
    tx,
    actor,
    "export.sensitive",
    { companyId: actor.companyId },
    { type: "attendance_period", id },
  );
  const f = await getExport(tx, actor, id, version);
  if (f.checksum !== checksum)
    throw new AppError("CHECKSUM_MISMATCH", 409, t("err.attendance.maKiemKhongKhop"));
  const r = await tx.query(
    `INSERT INTO period_receipt (company_id, period_id, version, checksum, user_id) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (period_id, version, user_id) DO NOTHING`,
    [actor.companyId, id, version, checksum, actor.userId],
  );
  if (r.rowCount === 0) return;
  await auditDecision(tx, actor, "period.receive", "attendance_period", id, { after: { version, checksum } });
}

/** Tải CSV: đọc được kỳ + `export.sensitive`; mỗi lần tải ghi audit (ai, kỳ, phiên bản, checksum) trong cùng giao dịch. */
export async function downloadExport(
  tx: Queryable,
  actor: ActorContext,
  id: string,
  version?: number,
): Promise<ExportFile> {
  await getPeriod(tx, actor, id);
  await requireOn(
    tx,
    actor,
    "export.sensitive",
    { companyId: actor.companyId },
    { type: "attendance_period", id },
  );
  const f = await getExport(tx, actor, id, version);
  await auditDecision(tx, actor, "period.export", "attendance_period", id, {
    after: { version: f.version, checksum: f.checksum, rowCount: f.rowCount },
  });
  return f;
}
