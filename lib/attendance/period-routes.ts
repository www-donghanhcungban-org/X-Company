// Route kỳ công (F-006): GET/POST /api/app/periods, POST /periods/:id/{advance,confirm,lock,explain,receipt}, GET /periods/:id/{exceptions,export};
// POST /api/app/holidays[/remove] (lịch nghỉ lễ); và POST /api/app/attendance/location-proof (cờ "cần bằng chứng vị trí" có ngày hiệu lực). Quyền kiểm trong hàm nghiệp vụ.
import { z } from "zod";
import { getPool, withTx } from "../db/index.ts";
import { json, readJson, withActor, type GuardOptions, type RateLimit } from "../http/index.ts";
import { t } from "../i18n/index.ts";
import { dateField } from "../nen/date-field.ts";
import { AppError } from "../nen/app-error.ts";
import { parsePage } from "../nen/pagination.ts";
import { addDays } from "./compute.ts";
import { addHoliday, removeHoliday } from "./holidays.ts";
import { advancePeriod, createPeriod, explainException, lockPeriod } from "./period.ts";
import { confirmPeriod } from "./period-confirm.ts";
import { downloadExport, listExceptions, listPeriods, receiveExport } from "./period-view.ts";
import { carriedNote, setLocationProof } from "./policy.ts";
import { parseUuid, uuidField } from "../nen/uuid.ts";

const IDEMPOTENT: GuardOptions = { idempotent: true };
/** Khoá kỳ và xuất bảng công tính lại công cả công ty. */
const LOCK: RateLimit = { bucket: "period.lock", max: 10, windowSec: 60 };
const EXPORT: GuardOptions = { rateLimit: { bucket: "period.export", max: 10, windowSec: 60 } };

/** Trần độ dài kỳ: chốt kỳ tính lại mọi ca trong khoảng, gõ nhầm năm không được thành phép tính nhiều năm. */
const MAX_PERIOD_DAYS = 62;

const date = dateField(t("err.attendance.ngayKhongHopLe"));

export const PeriodCreateBody = z
  .object({
    code: z
      .string({ error: t("err.attendance.maKyBatBuoc") })
      .trim()
      .min(1, t("err.attendance.maKyBatBuoc"))
      .max(50, t("err.attendance.maKyQuaDai")),
    start_date: date,
    end_date: date,
  })
  .refine((b) => b.end_date >= b.start_date, {
    message: t("err.attendance.ngayCuoiTruocNgayDau"),
    path: ["end_date"],
  })
  .refine((b) => b.end_date < b.start_date || b.end_date < addDays(b.start_date, MAX_PERIOD_DAYS), {
    message: t("err.attendance.kyQuaDai", { days: MAX_PERIOD_DAYS }),
    path: ["end_date"],
  });

/** `to` là bước người dùng đang thấy là kế tiếp; kỳ đã được người khác chuyển → 409. */
export const PeriodAdvanceBody = z
  .object({
    to: z.enum(["employee_review", "manager_confirmed", "hr_closed"], {
      error: t("err.attendance.buocKhongHopLe"),
    }),
    /** Hạn đối chiếu: bắt buộc khi `to` là employee_review, không nhận ở bước khác. */
    review_deadline: date.nullish(),
  })
  .refine((b) => (b.to === "employee_review") === (b.review_deadline != null), {
    message: t("err.attendance.hanDoiChieuKhiMo"),
    path: ["review_deadline"],
  });

export const PeriodExplainBody = z.object({
  ref: z.string({ error: t("err.attendance.ngoaiLeKhongCon") }).max(100, t("err.attendance.ngoaiLeKhongCon")),
  note: z
    .string({ error: t("err.shared.canNoiDungGiaiTrinh") })
    .trim()
    .min(1, t("err.shared.canNoiDungGiaiTrinh"))
    .max(1000, t("err.attendance.giaiTrinhQuaDai")),
  /** Giải trình đang hiện trên màn hình (null = chưa có): khác bản hiện tại → 409. */
  previous_note: z.string().max(1000).nullable(),
});

/** Nhân viên xác nhận công của mình, hoặc (có `employee_id`) quản lý xác nhận công của nhân viên đó. */
export const PeriodConfirmBody = z
  .object({
    decision: z.enum(["confirmed", "disputed"], { error: t("err.attendance.chonDungHoacSai") }),
    note: z
      .string({ error: t("err.shared.giaTriKhongHopLe") })
      .trim()
      .max(1000, t("err.shared.quaDai", { max: 1000 }))
      .nullish(),
    /** Dấu số liệu đang hiện trên màn hình; khác hiện hành → 409. */
    line_hash: z
      .string({ error: t("err.shared.thieuPhienBan") })
      .regex(/^[0-9a-f]{64}$/, t("err.shared.thieuPhienBan")),
    employee_id: uuidField(t("err.attendance.khongTimThayNhanVien")).nullish(),
    /** Quản lý: số của lần báo sai đang trả lời; bỏ trống khi nhân viên không báo sai. */
    dispute_id: z
      .number({ error: t("err.shared.giaTriKhongHopLe") })
      .int()
      .positive()
      .nullish(),
  })
  .refine((b) => b.decision !== "disputed" || !!b.note, {
    message: t("err.attendance.baoSaiCanGhiChu"),
    path: ["note"],
  });

/** Kế toán gửi lại đúng phiên bản và mã kiểm SHA-256 của tệp đã nhận. */
export const PeriodReceiptBody = z.object({
  version: z
    .number({ error: t("err.attendance.phienBanKhongHopLe") })
    .int(t("err.attendance.phienBanKhongHopLe"))
    .min(1, t("err.attendance.phienBanKhongHopLe"))
    .max(999_999_999, t("err.attendance.phienBanKhongHopLe")),
  checksum: z
    .string({ error: t("err.attendance.maKiemSaiDang") })
    .regex(/^[0-9a-f]{64}$/, t("err.attendance.maKiemSaiDang")),
});

export const HolidayBody = z.object({
  holiday_date: date,
  name: z
    .string({ error: t("err.shared.tenKhongHopLe") })
    .trim()
    .min(1, t("err.shared.tenKhongHopLe"))
    .max(100, t("err.shared.tenKhongHopLe")),
});
export const HolidayRemoveBody = z.object({ holiday_date: date });

export const LocationProofBody = z.object({
  require: z.boolean({ error: t("err.attendance.chonBatHoacTat") }),
  effective_on: date,
});

/** Id kỳ ở đoạn áp cuối đường dẫn /api/app/periods/:id/<thao tác>. */
function periodId(req: Request): string {
  const id = parseUuid(new URL(req.url).pathname.split("/").at(-2));
  if (id === null) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayKyCong"));
  return id;
}

export const getPeriods = withActor(async (ctx) =>
  json(await listPeriods(getPool(), ctx.actor, parsePage(new URL(ctx.req.url).searchParams))),
);

export const postPeriod = withActor(async (ctx) => {
  const b = PeriodCreateBody.parse(await readJson(ctx.req));
  const id = await withTx((tx) =>
    createPeriod(tx, ctx.actor, { code: b.code, startDate: b.start_date, endDate: b.end_date }),
  );
  return json({ id }, 201);
}, IDEMPOTENT);

export const postAdvance = withActor(async (ctx) => {
  const id = periodId(ctx.req);
  const b = PeriodAdvanceBody.parse(await readJson(ctx.req));
  await withTx((tx) => advancePeriod(tx, ctx.actor, id, b.to, b.review_deadline));
  return json({ ok: true });
}, IDEMPOTENT);

export const postLock = withActor(
  async (ctx) => {
    const id = periodId(ctx.req);
    return json(await withTx((tx) => lockPeriod(tx, ctx.actor, id)));
  },
  { ...IDEMPOTENT, rateLimit: LOCK },
);

export const postExplain = withActor(async (ctx) => {
  const id = periodId(ctx.req);
  const b = PeriodExplainBody.parse(await readJson(ctx.req));
  await withTx((tx) => explainException(tx, ctx.actor, id, b.ref, b.note, b.previous_note));
  return json({ ok: true });
}, IDEMPOTENT);

export const getExceptions = withActor(async (ctx) => {
  const page = parsePage(new URL(ctx.req.url).searchParams);
  return json(await listExceptions(getPool(), ctx.actor, periodId(ctx.req), page));
});

export const getPeriodExport = withActor(async (ctx) => {
  const id = periodId(ctx.req);
  const raw = new URL(ctx.req.url).searchParams.get("version");
  if (raw !== null && !/^[1-9][0-9]{0,8}$/.test(raw))
    throw new AppError("VALIDATION", 400, t("err.attendance.phienBanKhongHopLe"));
  const f = await withTx((tx) => downloadExport(tx, ctx.actor, id, raw === null ? undefined : Number(raw)));
  const name = encodeURIComponent(`bang-cong-${f.periodCode}-v${f.version}.csv`);
  return new Response(f.content, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="bang-cong.csv"; filename*=UTF-8''${name}`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      etag: `"${f.checksum}"`,
    },
  });
}, EXPORT);

export const postConfirm = withActor(async (ctx) => {
  const id = periodId(ctx.req);
  const b = PeriodConfirmBody.parse(await readJson(ctx.req));
  await withTx((tx) =>
    confirmPeriod(tx, ctx.actor, id, {
      employeeId: b.employee_id ?? null,
      decision: b.decision,
      note: b.note ?? null,
      lineHash: b.line_hash,
      disputeId: b.dispute_id ?? null,
    }),
  );
  return json({ ok: true });
}, IDEMPOTENT);

export const postReceipt = withActor(async (ctx) => {
  const id = periodId(ctx.req);
  const b = PeriodReceiptBody.parse(await readJson(ctx.req));
  await withTx((tx) => receiveExport(tx, ctx.actor, id, b.version, b.checksum));
  return json({ ok: true });
}, IDEMPOTENT);

export const postHoliday = withActor(async (ctx) => {
  const b = HolidayBody.parse(await readJson(ctx.req));
  await withTx((tx) => addHoliday(tx, ctx.actor, b.holiday_date, b.name));
  return json({ ok: true }, 201);
}, IDEMPOTENT);

export const postHolidayRemove = withActor(async (ctx) => {
  const b = HolidayRemoveBody.parse(await readJson(ctx.req));
  await withTx((tx) => removeHoliday(tx, ctx.actor, b.holiday_date));
  return json({ ok: true });
}, IDEMPOTENT);

export const postLocationProof = withActor(async (ctx) => {
  const b = LocationProofBody.parse(await readJson(ctx.req));
  const change = await withTx((tx) => setLocationProof(tx, ctx.actor, b.require, b.effective_on));
  return json({ valid_from: change.from.toISOString(), carried_note: carriedNote(change) });
}, IDEMPOTENT);
