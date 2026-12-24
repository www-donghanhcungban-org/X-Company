// Route chấm công: POST /api/app/attendance/events (Idempotency-Key bắt buộc), POST /api/app/attendance/events/:id/review,
// GET /api/app/attendance/qr/:worksiteId.
import { z } from "zod";
import { getPool, withTx } from "../db/index.ts";
import {
  authorize,
  isValidIdempotencyKey,
  json,
  readJson,
  withActor,
  type ActorRequestContext,
} from "../http/index.ts";
import { AppError } from "../nen/app-error.ts";
import { recordEvent } from "./events.ts";
import { reviewReasonText } from "./labels.ts";
import { reviewEvent } from "./review.ts";
import { pathId } from "./shift-routes.ts";
import { dateTimeField } from "../nen/date-field.ts";
import { BUSINESS_TZ } from "../nen/time.ts";
import { issueWorksiteQr, qrScanSvg } from "./qr-display.ts";
import { kb } from "../nen/units.ts";
import { t } from "../i18n/index.ts";
import { parseUuid, uuidField } from "../nen/uuid.ts";

/** Thân POST /api/app/attendance/events — xuất ra cho hợp đồng OpenAPI (scripts/gen-openapi.ts). */
export const EventBody = z.object({
  kind: z.enum(["in", "out", "break_start", "break_end"]),
  /** Bỏ trống = giờ máy chủ lúc nhận (trang quét QR, chỉ gửi trực tuyến); bản ghi từ hàng chờ bắt buộc có. Ngoài năm 1900–2100 → 400. */
  device_time: dateTimeField().optional(),
  source: z.enum(["qr", "gps", "kiosk"]),
  queued: z.boolean().optional(),
  device: z.string().max(100).nullish(),
  worksite_id: uuidField().nullish(),
  qr: z.string().max(1000).nullish(),
  geo: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
      accuracy_m: z.number().nonnegative().max(100000),
      captured_at: z.iso.datetime({ offset: true }),
    })
    .nullish(),
});

/** Nhân viên còn làm việc (chưa nghỉ việc) — thu hồi tư cách nhân viên chặn chấm công kể cả bản gửi muộn (AT05). */
async function activeEmployee(ctx: ActorRequestContext): Promise<string> {
  const employeeId = ctx.actor.employeeId;
  if (!employeeId) throw new AppError("NO_EMPLOYEE", 403, t("err.shared.taiKhoanKhongGanHoSo"));
  const { rows } = await getPool().query<{ ended: boolean }>(
    "SELECT terminated_on IS NOT NULL AND terminated_on <= (now() AT TIME ZONE $2)::date AS ended FROM employee WHERE id = $1",
    [employeeId, BUSINESS_TZ],
  );
  if (!rows[0] || rows[0].ended)
    throw new AppError("EMPLOYMENT_ENDED", 403, t("err.attendance.hoSoNhanVienKhongCon"));
  return employeeId;
}

/** Trần độ dài khoá theo CHECK của `attendance_event.idempotency_key` (migration 0008). */
const ATTENDANCE_KEY_MAX = 100;

export async function handleEvent(
  ctx: ActorRequestContext,
  body: unknown,
  idempotencyKey: string | null,
  queued = false,
) {
  const employeeId = await activeEmployee(ctx);
  await authorize(ctx, "attendance.write_own", {
    companyId: ctx.actor.companyId,
    ownerEmployeeId: employeeId,
  });
  if (!isValidIdempotencyKey(idempotencyKey, ATTENDANCE_KEY_MAX))
    throw new AppError("IDEMPOTENCY_KEY_REQUIRED", 400, t("err.attendance.thieuIdempotencyKeyHopLe"));
  const b = EventBody.parse(body);
  const late = queued || !!b.queued;
  if (b.device_time === undefined && late)
    throw new AppError("VALIDATION", 400, t("err.attendance.hangChoThieuGio"));
  return recordEvent(
    getPool(),
    { userId: ctx.actor.userId, companyId: ctx.actor.companyId, employeeId, requestId: ctx.requestId },
    {
      idempotencyKey,
      kind: b.kind,
      deviceTime: b.device_time === undefined ? new Date() : new Date(b.device_time),
      serverTimed: b.device_time === undefined,
      source: b.source,
      queued: late,
      device: b.device ?? null,
      worksiteId: b.worksite_id ?? null,
      qr: b.qr ?? null,
      geo: b.geo
        ? {
            lat: b.geo.lat,
            lng: b.geo.lng,
            accuracyM: b.geo.accuracy_m,
            capturedAt: new Date(b.geo.captured_at),
          }
        : null,
    },
  );
}

export function eventResponseBody(r: Awaited<ReturnType<typeof recordEvent>>) {
  return {
    event_id: r.eventId,
    status: r.status,
    review_reason: r.reviewReason,
    review_text:
      r.status === "rejected"
        ? t("msg.attendance.clockRejected")
        : r.reviewReason && reviewReasonText(r.reviewReason),
    server_received_at: r.serverReceivedAt.toISOString(),
    shift_assignment_id: r.shiftAssignmentId,
    geo_stored: r.geoStored,
  };
}

// AUD-XFEAT-004: cùng trần với /sync (60 lượt/phút/người dùng) — nhu cầu thật vài lượt/ngày; hàng chờ ngoại tuyến đi /sync.
const EVENT_LIMIT = { bucket: "attendance.event", max: 60, windowSec: 60 };

export const postEvent = withActor(
  async (ctx) => {
    const r = await handleEvent(ctx, await readJson(ctx.req, kb(8)), ctx.req.headers.get("idempotency-key"));
    return json(eventResponseBody(r), r.replayed ? 200 : 201);
  },
  { rateLimit: EVENT_LIMIT },
);

/** Thân POST /api/app/attendance/events/:id/review — xuất ra cho hợp đồng OpenAPI. */
export const ReviewBody = z.object({
  decision: z.enum(["accept", "reject"]),
  note: z
    .string(t("err.attendance.xacMinhCanLyDo"))
    .trim()
    .min(1, t("err.attendance.xacMinhCanLyDo"))
    .max(1000, t("err.attendance.lyDoQuaDai", { max: 1000 })),
});

export const postReview = withActor(
  async (ctx) => {
    const id = pathId(ctx.req, 2);
    const b = ReviewBody.parse(await readJson(ctx.req));
    await withTx((tx) => reviewEvent(tx, ctx.actor, id, b.decision, b.note));
    return json({ ok: true });
  },
  { idempotent: true },
);

export const getQr = withActor(async (ctx) => {
  const worksiteId = parseUuid(new URL(ctx.req.url).pathname.split("/").pop());
  if (worksiteId === null) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayDiaDiem"));
  const qr = await issueWorksiteQr(getPool(), ctx.actor, worksiteId);
  return json({
    token: qr.token,
    ttl_sec: qr.ttlSec,
    expires_at: qr.expiresAt.toISOString(),
    svg: qrScanSvg(qr.token),
  });
});
