// Route giờ dự án (F-009, AT08): GET|POST /api/app/timesheets (giờ của chính mình), GET|POST /api/app/reconcile (đối chiếu với
// công, giải trình chênh lệch). Duyệt giờ đi qua hộp Phê duyệt: POST /api/app/approvals/timesheet/:id/:decision.
import { z } from "zod";
import { getPool, withTx } from "../db/index.ts";
import { EMPLOYEE_WRITE, json, readJson, withActor, type GuardOptions } from "../http/index.ts";
import { AppError } from "../nen/app-error.ts";
import { parsePage } from "../nen/pagination.ts";
import { localDate } from "../nen/time.ts";
import { MS_PER_DAY } from "../nen/units.ts";
import { t } from "../i18n/index.ts";
import { dateField } from "../nen/date-field.ts";
import { ExplainBody, TimesheetBody } from "./schemas.ts";
import { explainDay, listMyTimesheets, logTime, reconcile } from "./timesheet.ts";
import { uuidField } from "../nen/uuid.ts";

/** POST ghi nghiệp vụ: bắt buộc Idempotency-Key (ARC-INT-001, BE-API-008). */
const IDEMPOTENT: GuardOptions = { idempotent: true };

/** Khoảng đối chiếu tối đa: một kỳ công. Dài hơn phải tính lại công của nhiều tháng trong một request. */
export const RECONCILE_MAX_DAYS = 31;

/** Khai giờ hoặc giải trình cho ngày chưa tới là khai khống. */
function requirePast(date: string): void {
  if (date > localDate(new Date())) throw new AppError("VALIDATION", 422, t("err.work.ngayChuaToi"));
}

export const getTimesheets = withActor(async (ctx) =>
  json(await listMyTimesheets(getPool(), ctx.actor, parsePage(new URL(ctx.req.url).searchParams))),
);

export const postTimesheet = withActor(
  async (ctx) => {
    const b = TimesheetBody.parse(await readJson(ctx.req));
    requirePast(b.business_date);
    const id = await withTx((tx) =>
      logTime(tx, ctx.actor, {
        taskId: b.task_id,
        businessDate: b.business_date,
        minutes: b.minutes,
        note: b.note,
      }),
    );
    return json({ id }, 201);
  },
  { ...IDEMPOTENT, rateLimit: EMPLOYEE_WRITE },
);

const Range = z.object({ employee_id: uuidField(), from: dateField(), to: dateField() });

export const getReconcile = withActor(async (ctx) => {
  const q = new URL(ctx.req.url).searchParams;
  const r = Range.parse({
    employee_id: q.get("employee_id") ?? ctx.actor.employeeId,
    from: q.get("from"),
    to: q.get("to"),
  });
  const days = Math.round((Date.parse(r.to) - Date.parse(r.from)) / MS_PER_DAY) + 1;
  if (days < 1 || days > RECONCILE_MAX_DAYS)
    throw new AppError("VALIDATION", 400, t("err.work.khoangDoiChieu", { max: RECONCILE_MAX_DAYS }));
  const items = await reconcile(getPool(), ctx.actor, r.employee_id, r.from, r.to);
  return json({
    items: items.map((d) => ({
      business_date: d.businessDate,
      present_minutes: d.presentMinutes,
      ot_approved_minutes: d.otApprovedMinutes,
      project_approved_minutes: d.projectApprovedMinutes,
      project_pending_minutes: d.projectPendingMinutes,
      diff_minutes: d.diffMinutes,
      note: d.note,
      warnings: d.warnings,
    })),
  });
});

export const postExplain = withActor(
  async (ctx) => {
    const b = ExplainBody.parse(await readJson(ctx.req));
    requirePast(b.business_date);
    await withTx((tx) => explainDay(tx, ctx.actor, b.employee_id, b.business_date, b.note));
    return json({ ok: true });
  },
  { ...IDEMPOTENT, rateLimit: EMPLOYEE_WRITE },
);
