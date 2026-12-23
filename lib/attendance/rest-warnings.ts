// Cảnh báo nghỉ theo luật (S-AT-12) trên ca ĐÃ GIAO: nghỉ giữa ca, nghỉ giữa hai ca, nghỉ tuần. Chỉ cảnh báo, không chặn giao ca.
// Tính lúc đọc từ `restViolations`, không lưu bảng riêng.
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { formatDate } from "../i18n/format.ts";
import type { Page, PageRequest } from "../nen/pagination.ts";
import { daysToMs } from "../nen/units.ts";
import { addDays } from "./compute.ts";
import { restViolations, rulesAt, type RestCode } from "./labor-rules.ts";
import { actionScope } from "./scope.ts";

export interface RestWarning {
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  /** Ca có vấn đề; nghỉ tuần: ca mở đầu bảy ngày. */
  shiftAssignmentId: string;
  businessDate: string;
  shiftName: string;
  code: RestCode;
  actualMinutes: number;
  requiredMinutes: number;
}

interface SpanRow {
  id: string;
  employee_id: string;
  employee_code: string;
  full_name: string;
  business_date: string;
  shift_name: string;
  start: Date;
  end: Date;
  break_minutes: number;
  visible: boolean;
}

/** Ngày xét thêm hai đầu: nghỉ tuần cần đủ bảy ngày quanh ca, nghỉ giữa hai ca cần ca liền trước và liền sau. */
const MARGIN_DAYS = 7;

/**
 * Cảnh báo chạm ít nhất một ca trong [from, to] của nhân viên actor quản lý theo `action` ở ngày của ca (hoặc đúng `employeeIds`,
 * khi nơi gọi vừa kiểm quyền trên từng người). Ca ngoài khoảng chỉ dùng để tính. Sắp theo ngày, mã nhân viên.
 */
export async function restWarnings(
  db: Queryable,
  actor: ActorContext,
  f: { from: string; to: string; action: "shift.manage" | "period.manage"; employeeIds?: readonly string[] },
): Promise<RestWarning[]> {
  const s = actionScope(actor, f.action);
  const { rows } = await db.query<SpanRow>(
    `WITH seen AS (
       SELECT a.id, a.employee_id FROM shift_assignment a
       LEFT JOIN employment_history h ON h.employee_id = a.employee_id AND h.valid_from <= a.business_date
         AND (h.valid_to IS NULL OR h.valid_to > a.business_date)
       LEFT JOIN department d ON d.id = h.department_id
       WHERE a.company_id = $1 AND a.business_date BETWEEN $2::date AND $3::date
         AND ($4::uuid[] IS NULL OR a.employee_id = ANY($4::uuid[]))
         AND ($5 OR d.id = ANY($6::uuid[]) OR d.branch_id = ANY($7::uuid[]))
     )
     SELECT a.id, a.employee_id, e.code AS employee_code, e.full_name, a.business_date, s.name AS shift_name, s.break_minutes,
            (a.business_date + s.start_time) AT TIME ZONE s.tz AS start,
            (a.business_date + s.end_time + CASE WHEN s.end_time <= s.start_time THEN interval '1 day' ELSE interval '0' END)
              AT TIME ZONE s.tz AS "end",
            EXISTS (SELECT 1 FROM seen v WHERE v.id = a.id) AS visible
     FROM shift_assignment a JOIN shift_template s ON s.id = a.shift_template_id JOIN employee e ON e.id = a.employee_id
     WHERE a.company_id = $1 AND a.business_date BETWEEN $8::date AND $9::date
       AND a.employee_id IN (SELECT employee_id FROM seen)
     ORDER BY a.employee_id, start, a.id`,
    [
      actor.companyId,
      f.from,
      f.to,
      f.employeeIds ?? null,
      s.company,
      s.departmentIds,
      s.branchIds,
      addDays(f.from, -MARGIN_DAYS),
      addDays(f.to, MARGIN_DAYS),
    ],
  );
  const byEmployee = new Map<string, SpanRow[]>();
  for (const r of rows) {
    const list = byEmployee.get(r.employee_id);
    if (list) list.push(r);
    else byEmployee.set(r.employee_id, [r]);
  }
  const rules = rulesAt(f.from);
  const out: RestWarning[] = [];
  for (const shifts of byEmployee.values()) {
    const spans = shifts.map((x) => ({ start: x.start, end: x.end, breakMinutes: x.break_minutes }));
    for (const v of restViolations(rules, spans)) {
      const at = shifts[v.index]!;
      const weekEnd = at.start.getTime() + daysToMs(7);
      const touched =
        v.code === "WEEKLY_REST"
          ? shifts.filter((x) => x.start >= at.start && x.start.getTime() < weekEnd)
          : v.code === "REST_BETWEEN_SHIFTS"
            ? shifts.slice(v.index - 1, v.index + 1)
            : [at];
      if (!touched.some((x) => x.visible)) continue;
      out.push({
        employeeId: at.employee_id,
        employeeCode: at.employee_code,
        employeeName: at.full_name,
        shiftAssignmentId: at.id,
        businessDate: at.business_date,
        shiftName: at.shift_name,
        code: v.code,
        actualMinutes: Math.floor(v.actual),
        requiredMinutes: v.required,
      });
    }
  }
  const key = (w: RestWarning) => `${w.businessDate}|${w.employeeCode}|${w.code}`;
  return out.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/** Cắt một trang từ danh sách đã tính. */
export function pageOfWarnings(all: readonly RestWarning[], page: PageRequest): Page<RestWarning> {
  const end = page.offset + page.limit;
  return {
    items: all.slice(page.offset, end),
    limit: page.limit,
    offset: page.offset,
    next_offset: all.length > end ? end : null,
  };
}

/** Số phút → "11 giờ 59 phút": không làm tròn, vì "nghỉ 12 giờ, cần 12 giờ" là câu vô nghĩa. */
export function durationText(minutes: number): string {
  const p = { hours: Math.floor(minutes / 60), minutes: minutes % 60 };
  if (p.hours === 0) return t("rest.minutes", p);
  return p.minutes === 0 ? t("rest.hours", p) : t("rest.hoursMinutes", p);
}

export function restWarningText(w: RestWarning): string {
  const p = { actual: durationText(w.actualMinutes), required: durationText(w.requiredMinutes) };
  if (w.code === "BREAK_TOO_SHORT") return t("rest.break", p);
  return w.code === "REST_BETWEEN_SHIFTS" ? t("rest.between", p) : t("rest.weekly", p);
}

/** Số ví dụ nêu trong câu tóm tắt sau khi giao ca. */
const NOTE_EXAMPLES = 3;

/** Câu tóm tắt nối sau "Đã giao ca": số cảnh báo và vài ví dụ; không có thì nói rõ là không có. */
export function restNote(all: readonly RestWarning[]): string {
  if (all.length === 0) return t("rest.none");
  const examples = all
    .slice(0, NOTE_EXAMPLES)
    .map((w) =>
      t("rest.example", { code: w.employeeCode, date: formatDate(w.businessDate), text: restWarningText(w) }),
    )
    .join("; ");
  return t("rest.note", { count: all.length, examples });
}
