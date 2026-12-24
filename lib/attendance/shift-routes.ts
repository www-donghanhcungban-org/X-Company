// Route ca làm việc: GET/POST /api/app/attendance/shifts, POST /api/app/attendance/shifts/remove,
// POST /api/app/attendance/shifts/:id/remove, POST /api/app/attendance/shift-templates[/:id].
import { z } from "zod";
import { getPool, withTx } from "../db/index.ts";
import { json, readJson, withActor, type GuardOptions, type RateLimit } from "../http/index.ts";
import { t } from "../i18n/index.ts";
import { dateField } from "../nen/date-field.ts";
import { AppError } from "../nen/app-error.ts";
import { parsePage } from "../nen/pagination.ts";
import { restNote, restWarnings } from "./rest-warnings.ts";
import {
  assignShifts,
  createShiftTemplate,
  listShifts,
  removeShift,
  removeShifts,
  SHIFT_MAX_EMPLOYEES,
  updateShiftTemplate,
} from "./shifts.ts";
import { parseUuid, uuidField } from "../nen/uuid.ts";

const IDEMPOTENT: GuardOptions = { idempotent: true };
/** Giao, bỏ ca hàng loạt: mỗi lần tới hàng nghìn dòng ca. */
const BULK: RateLimit = { bucket: "shifts.bulk", max: 30, windowSec: 60 };

const date = dateField(t("err.shared.ngayKhongHopLe"));
const time = z
  .string({ error: t("err.shared.gioKhongHopLe") })
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, t("err.shared.gioKhongHopLe"));
/** Mã ngắn trong danh mục (mẫu ca, loại nghỉ): chữ không dấu, số, gạch; lưu chữ hoa. */
export const CodeField = z
  .string({ error: t("err.shared.maKhongHopLe") })
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9_-]{1,20}$/, t("err.shared.maKhongHopLe"));
export const NameField = z
  .string({ error: t("err.shared.tenKhongHopLe") })
  .trim()
  .min(1, t("err.shared.tenKhongHopLe"))
  .max(100, t("err.shared.tenKhongHopLe"));
export const VersionField = z
  .number({ error: t("err.shared.thieuPhienBan") })
  .int()
  .positive();
const minutes = (max: number) => {
  const error = t("err.shared.soPhutTrongKhoang", { max });
  return z.number({ error }).int(error).min(0, error).max(max, error);
};

export const ShiftTemplateBody = z.object({
  code: CodeField,
  name: NameField,
  start_time: time,
  end_time: time,
  break_minutes: minutes(480),
  early_grace_minutes: minutes(720),
  late_grace_minutes: minutes(720),
});

export const ShiftTemplateUpdateBody = ShiftTemplateBody.omit({ code: true })
  .partial()
  .extend({ version: VersionField, active: z.boolean().optional() });

const WEEKDAYS = ["1", "2", "3", "4", "5", "6", "7"] as const;
/** Khoảng ngày × nhân viên × mẫu ca, dùng cho cả giao và bỏ giao hàng loạt. */
export const ShiftRangeBody = z.object({
  employee_ids: z
    .array(uuidField(t("err.shared.chonNhanVien")), { error: t("err.shared.chonNhanVien") })
    .min(1, t("err.shared.chonNhanVien"))
    .max(SHIFT_MAX_EMPLOYEES, t("err.shared.quaNhieuNhanVien", { max: SHIFT_MAX_EMPLOYEES })),
  shift_template_id: uuidField(t("err.attendance.chonMauCa")),
  from: date,
  to: date,
  /** Thứ trong tuần: "1" = Thứ Hai … "7" = Chủ nhật; bỏ trống = mọi ngày. */
  weekdays: z
    .array(z.enum(WEEKDAYS, t("err.attendance.chonThu")))
    .min(1, t("err.attendance.chonThu"))
    .nullish(),
});
export const AssignShiftsBody = ShiftRangeBody.extend({
  worksite_id: uuidField(t("err.attendance.diaDiemKhongDungDuoc")).nullish(),
});

const range = (b: z.output<typeof ShiftRangeBody>) => ({
  employeeIds: b.employee_ids,
  shiftTemplateId: b.shift_template_id,
  from: b.from,
  to: b.to,
  weekdays: b.weekdays?.map(Number) ?? null,
});

/** Id ở đoạn thứ `fromEnd` tính từ cuối đường dẫn; không phải UUID → 404. */
export function pathId(req: Request, fromEnd: number): string {
  const id = parseUuid(new URL(req.url).pathname.split("/").at(-fromEnd));
  if (id === null) throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThay"));
  return id;
}

/** Số cảnh báo nghỉ tối đa trong phản hồi giao ca; đủ danh sách ở màn Ca làm việc. */
const REST_WARNINGS_MAX = 50;

const ShiftQuery = z.object({
  from: date,
  to: date,
  employee: uuidField(t("err.attendance.khongTimThayNhanVien")).optional(),
});

export const getShifts = withActor(async (ctx) => {
  const q = new URL(ctx.req.url).searchParams;
  const f = ShiftQuery.parse({
    from: q.get("from") ?? undefined,
    to: q.get("to") ?? undefined,
    employee: q.get("employee") ?? undefined,
  });
  const p = await listShifts(
    getPool(),
    ctx.actor,
    { from: f.from, to: f.to, employeeId: f.employee },
    parsePage(q),
  );
  return json({
    ...p,
    items: p.items.map((s) => ({
      id: s.id,
      employee_id: s.employeeId,
      employee_code: s.employeeCode,
      employee_name: s.employeeName,
      business_date: s.businessDate,
      shift_name: s.shiftName,
      start: s.start,
      end: s.end,
      worksite: s.worksite,
    })),
  });
});

export const postShifts = withActor(
  async (ctx) => {
    const b = AssignShiftsBody.parse(await readJson(ctx.req));
    const done = await withTx((tx) =>
      assignShifts(tx, ctx.actor, { ...range(b), worksiteId: b.worksite_id }),
    );
    // Ngoài giao dịch: chỉ cảnh báo, không giữ khoá nhân viên và khoá audit trong lúc tính.
    const warnings = await restWarnings(getPool(), ctx.actor, {
      from: b.from,
      to: b.to,
      action: "shift.manage",
      employeeIds: b.employee_ids,
    });
    return json(
      {
        ...done,
        rest_note: restNote(warnings),
        rest_warning_count: warnings.length,
        rest_warnings: warnings.slice(0, REST_WARNINGS_MAX).map((w) => ({
          shift_assignment_id: w.shiftAssignmentId,
          employee_id: w.employeeId,
          employee_code: w.employeeCode,
          business_date: w.businessDate,
          code: w.code,
          actual_minutes: w.actualMinutes,
          required_minutes: w.requiredMinutes,
        })),
      },
      201,
    );
  },
  { ...IDEMPOTENT, rateLimit: BULK },
);

export const postShiftsRemove = withActor(
  async (ctx) => {
    const b = ShiftRangeBody.parse(await readJson(ctx.req));
    return json(await withTx((tx) => removeShifts(tx, ctx.actor, range(b))));
  },
  { ...IDEMPOTENT, rateLimit: BULK },
);

export const postShiftRemove = withActor(async (ctx) => {
  const id = pathId(ctx.req, 2);
  await withTx((tx) => removeShift(tx, ctx.actor, id));
  return json({ ok: true });
}, IDEMPOTENT);

export const postShiftTemplate = withActor(async (ctx) => {
  const b = ShiftTemplateBody.parse(await readJson(ctx.req));
  const id = await withTx((tx) =>
    createShiftTemplate(tx, ctx.actor, {
      code: b.code,
      name: b.name,
      startTime: b.start_time,
      endTime: b.end_time,
      breakMinutes: b.break_minutes,
      earlyGraceMinutes: b.early_grace_minutes,
      lateGraceMinutes: b.late_grace_minutes,
    }),
  );
  return json({ id }, 201);
}, IDEMPOTENT);

export const postShiftTemplateUpdate = withActor(async (ctx) => {
  const id = pathId(ctx.req, 1);
  const b = ShiftTemplateUpdateBody.parse(await readJson(ctx.req));
  const version = await withTx((tx) =>
    updateShiftTemplate(tx, ctx.actor, id, b.version, {
      name: b.name,
      startTime: b.start_time,
      endTime: b.end_time,
      breakMinutes: b.break_minutes,
      earlyGraceMinutes: b.early_grace_minutes,
      lateGraceMinutes: b.late_grace_minutes,
      active: b.active,
    }),
  );
  return json({ id, version });
}, IDEMPOTENT);
