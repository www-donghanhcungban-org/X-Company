// Cảnh báo nghỉ theo luật (S-AT-12) trên ca ĐÃ GIAO: nghỉ giữa ca, nghỉ giữa hai ca, nghỉ tuần. Chỉ cảnh báo, không chặn giao ca.
// Tính lúc đọc từ `restViolations`, không lưu bảng riêng.
import { setImmediate } from "node:timers/promises";
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { formatDate } from "../i18n/format.ts";
import type { Page, PageRequest } from "../nen/pagination.ts";
import { daysToMs } from "../nen/units.ts";
import { BUSINESS_TZ } from "../nen/time.ts";
import { addDays, zonedToUtc } from "./compute.ts";
import { restViolations, rulesAt, type RestCode } from "./labor-rules.ts";
import type { Line } from "./period.ts";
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

/**
 * Ngày xét thêm hai đầu. Sau: bảy ngày tính từ một ca ở ngày cuối phải nằm trọn trong dữ liệu. Trước: chỉ sáu, để bảy ngày bắt đầu
 * từ mọi ca nạp thêm đều chạm ngày đầu của khoảng; lùi nữa thì chuỗi vi phạm nằm hẳn trước khoảng che mất chuỗi có chạm.
 */
const DAYS_BEFORE = 6;
const DAYS_AFTER = 7;
/** Tính xong ngần này nhân viên thì nhường vòng lặp sự kiện, để yêu cầu khác không chờ cả lần tính. */
const YIELD_EVERY = 10;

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
    // Một lượt quét: `visible` = ca trong khoảng và trong phạm vi; giữ mọi ca của người có ít nhất một ca như vậy. Tự nối lại bảng
    // ca thì PostgreSQL ước lượng sai và chọn vòng lặp lồng (8 giây cho 200 người × 62 ngày).
    `SELECT x.id, x.employee_id, e.code AS employee_code, e.full_name, x.business_date, s.name AS shift_name, s.break_minutes,
            (x.business_date + s.start_time) AT TIME ZONE s.tz AS start,
            (x.business_date + s.end_time + CASE WHEN s.end_time <= s.start_time THEN interval '1 day' ELSE interval '0' END)
              AT TIME ZONE s.tz AS "end", x.visible
     FROM (
       SELECT y.*, bool_or(y.visible) OVER (PARTITION BY y.employee_id) AS keep
       FROM (
         SELECT a.id, a.employee_id, a.business_date, a.shift_template_id,
                a.business_date BETWEEN $2::date AND $3::date
                  AND COALESCE($5 OR d.id = ANY($6::uuid[]) OR d.branch_id = ANY($7::uuid[]), false) AS visible
         FROM shift_assignment a
         LEFT JOIN employment_history h ON h.employee_id = a.employee_id AND h.valid_from <= a.business_date
           AND (h.valid_to IS NULL OR h.valid_to > a.business_date)
         LEFT JOIN department d ON d.id = h.department_id
         WHERE a.company_id = $1 AND a.business_date BETWEEN $8::date AND $9::date
           AND ($4::uuid[] IS NULL OR a.employee_id = ANY($4::uuid[]))
       ) y
     ) x JOIN shift_template s ON s.id = x.shift_template_id JOIN employee e ON e.id = x.employee_id
     WHERE x.keep AND (e.terminated_on IS NULL OR x.business_date < e.terminated_on)
     ORDER BY x.employee_id, start, x.id`,
    [
      actor.companyId,
      f.from,
      f.to,
      f.employeeIds ?? null,
      s.company,
      s.departmentIds,
      s.branchIds,
      addDays(f.from, -DAYS_BEFORE),
      addDays(f.to, DAYS_AFTER),
    ],
  );
  const byEmployee = new Map<string, SpanRow[]>();
  for (const r of rows) {
    const list = byEmployee.get(r.employee_id);
    if (list) list.push(r);
    else byEmployee.set(r.employee_id, [r]);
  }
  const rules = rulesAt(f.from);
  const completeUntil = zonedToUtc(addDays(f.to, DAYS_AFTER + 1), "00:00", BUSINESS_TZ);
  const out: RestWarning[] = [];
  let done = 0;
  for (const shifts of byEmployee.values()) {
    if (++done % YIELD_EVERY === 0) await setImmediate();
    const spans = shifts.map((x) => ({ start: x.start, end: x.end, breakMinutes: x.break_minutes }));
    for (const v of restViolations(rules, spans, BUSINESS_TZ, completeUntil)) {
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

export interface ShortBreak {
  employeeId: string;
  businessDate: string;
  shiftName: string;
  actualMinutes: number;
  requiredMinutes: number;
}

/**
 * Ca đủ dài để bắt buộc nghỉ (từ 6 giờ) có chấm nghỉ, mà số phút nghỉ ghi được ngắn hơn phút nghỉ của mẫu ca. Chỉ cảnh báo: số phút
 * công vẫn trừ đúng phần đã ghi (C2). Ca thiếu giờ ra chưa có khoảng có mặt để so nên bỏ qua (đã là ngoại lệ).
 */
export const shortBreaks = (lines: readonly Line[]): ShortBreak[] =>
  lines.flatMap((l) =>
    l.shift !== null &&
    l.status === "ok" &&
    l.breakRecorded &&
    l.shift.minutes >= rulesAt(l.businessDate).breakRequiredFromMinutes &&
    l.breakMinutes < l.shift.breakMinutes
      ? [
          {
            employeeId: l.employeeId,
            businessDate: l.businessDate,
            shiftName: l.shift.name,
            actualMinutes: l.breakMinutes,
            requiredMinutes: l.shift.breakMinutes,
          },
        ]
      : [],
  );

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
