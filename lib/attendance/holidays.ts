// Lịch nghỉ lễ do HR nhập (F-006, S-AT-64). Mặc định rỗng: ứng dụng không biết sẵn ngày lễ nào. Ngày lễ chỉ đổi cách GỌI TÊN dòng công
// (ca không chấm công hiện "Nghỉ lễ" thay vì "Vắng"); không đổi số phút, không thêm hệ số trả lương. Ngày thuộc kỳ đã khoá thì không
// thêm, không bỏ được: loại ngày đã chốt vào `period_line`.
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { auditDecision, requireOn } from "./scope.ts";

export interface Holiday {
  holiday_date: string;
  name: string;
}

const requireHr = (db: Queryable, actor: ActorContext, id: string) =>
  requireOn(db, actor, "period.manage", { companyId: actor.companyId }, { type: "holiday", id });

/** Ngày mới nhất trước. */
export async function listHolidays(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
): Promise<Page<Holiday>> {
  await requireHr(db, actor, "*");
  const { rows } = await db.query<Holiday>(
    "SELECT holiday_date, name FROM holiday WHERE company_id = $1 ORDER BY holiday_date DESC LIMIT $2 OFFSET $3",
    [actor.companyId, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

/** Khoá chia sẻ dòng kỳ: đang khoá kỳ thì chờ xong mới đọc trạng thái (cùng thứ tự kỳ → audit với `lockPeriod`). */
async function requireOpenPeriod(tx: Queryable, companyId: string, date: string): Promise<void> {
  const { rows } = await tx.query<{ code: string; status: string }>(
    "SELECT code, status FROM attendance_period WHERE company_id = $1 AND $2::date BETWEEN start_date AND end_date FOR SHARE",
    [companyId, date],
  );
  const p = rows[0];
  if (p?.status === "locked")
    throw new AppError("PERIOD_LOCKED", 409, t("err.attendance.kyDaKhoaKhongDoiLe", { code: p.code }));
}

export async function addHoliday(
  tx: Queryable,
  actor: ActorContext,
  date: string,
  name: string,
): Promise<void> {
  await requireHr(tx, actor, date);
  await requireOpenPeriod(tx, actor.companyId, date);
  const r = await tx.query(
    `INSERT INTO holiday (company_id, holiday_date, name, created_by_user_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT (company_id, holiday_date) DO NOTHING`,
    [actor.companyId, date, name, actor.userId],
  );
  if (r.rowCount === 0) throw new AppError("DUPLICATE", 409, t("err.attendance.ngayLeDaCo"));
  await auditDecision(tx, actor, "holiday.add", "holiday", date, { after: { name } });
}

export async function removeHoliday(tx: Queryable, actor: ActorContext, date: string): Promise<void> {
  await requireHr(tx, actor, date);
  await requireOpenPeriod(tx, actor.companyId, date);
  const { rows } = await tx.query<{ name: string }>(
    "DELETE FROM holiday WHERE company_id = $1 AND holiday_date = $2 RETURNING name",
    [actor.companyId, date],
  );
  if (!rows[0]) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayNgayLe"));
  await auditDecision(tx, actor, "holiday.remove", "holiday", date, { before: { name: rows[0].name } });
}
