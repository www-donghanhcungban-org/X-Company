// Phần ĐỌC của kỳ công cho HR và kế toán (F-006): danh sách kỳ, chi tiết, ngoại lệ có phân trang, phiên bản xuất, tải CSV.
// Kỳ công là dữ liệu cả công ty nên quyền xét ở phạm vi công ty: `period.manage` thấy mọi kỳ; `period.read_locked` chỉ thấy kỳ đã
// khoá. Tải CSV cần THÊM `export.sensitive` (R6: không suy ra từ vai trò nào).
import { can, type ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import {
  getExport,
  periodExceptions,
  type ExportFile,
  type Period,
  type PeriodException,
  type PeriodStatus,
} from "./period.ts";
import { auditDecision, requireOn } from "./scope.ts";

export const canManagePeriods = (a: ActorContext): boolean =>
  can(a, "period.manage", { companyId: a.companyId });
export const canReadPeriods = (a: ActorContext): boolean =>
  canManagePeriods(a) || can(a, "period.read_locked", { companyId: a.companyId });
export const canExportPeriods = (a: ActorContext): boolean =>
  canReadPeriods(a) && can(a, "export.sensitive", { companyId: a.companyId });

async function requireRead(db: Queryable, actor: ActorContext, id: string | null): Promise<void> {
  if (!canManagePeriods(actor))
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

/** Kỳ mới nhất trước. Người chỉ có quyền đọc bảng đã khoá không thấy kỳ đang xử lý. */
export async function listPeriods(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
): Promise<Page<PeriodRow>> {
  await requireRead(db, actor, null);
  const { rows } = await db.query<PeriodRow>(
    `SELECT id, code, start_date, end_date, status, current_version, locked_at, review_deadline FROM attendance_period WHERE company_id = $1 AND ($2 OR status = 'locked')
     ORDER BY start_date DESC, id LIMIT $3 OFFSET $4`,
    [actor.companyId, canManagePeriods(actor), fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

/** Một kỳ; không có, công ty khác, hoặc chưa khoá với người chỉ đọc → 404. */
export async function getPeriod(db: Queryable, actor: ActorContext, id: string): Promise<PeriodRow> {
  await requireRead(db, actor, id);
  const { rows } = await db.query<PeriodRow>(
    `SELECT id, code, start_date, end_date, status, current_version, locked_at, review_deadline FROM attendance_period WHERE company_id = $1 AND id = $2 AND ($3 OR status = 'locked')`,
    [actor.companyId, id, canManagePeriods(actor)],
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

/** Ngoại lệ của kỳ tính ngay lúc đọc (cùng hàm với lúc khoá), xếp theo mã nhân viên rồi ngày. Kỳ đã khoá → rỗng. */
export async function listExceptions(
  db: Queryable,
  actor: ActorContext,
  id: string,
  page: PageRequest,
): Promise<ExceptionPage> {
  await requireOn(
    db,
    actor,
    "period.manage",
    { companyId: actor.companyId },
    { type: "attendance_period", id },
  );
  const r = await getPeriod(db, actor, id);
  const p: Period = {
    id: r.id,
    code: r.code,
    startDate: r.start_date,
    endDate: r.end_date,
    status: r.status,
    currentVersion: r.current_version,
    reviewDeadline: r.review_deadline,
  };
  const all = r.status === "locked" ? [] : await periodExceptions(db, actor.companyId, p);
  const emp = await db.query<{ id: string; code: string; full_name: string }>(
    "SELECT id, code, full_name FROM employee WHERE company_id = $1 AND id = ANY($2::uuid[])",
    [actor.companyId, [...new Set(all.map((e) => e.employeeId))]],
  );
  const who = new Map(emp.rows.map((e) => [e.id, e]));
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
    `SELECT version, generated_at, row_count, checksum, CASE WHEN $2 THEN reason END AS reason
     FROM period_export WHERE period_id = $1 ORDER BY version DESC LIMIT $3 OFFSET $4`,
    [id, canManagePeriods(actor), fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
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
