// Route: POST /api/public/inquiries, POST /api/public/applications (công khai);
// GET /api/app/inquiries (sales), GET /api/app/applications (hr) — S-WEB-05 tách quyền ứng viên.
// Hộp tiếp nhận (day-du-8): POST /api/app/inquiries/:id/{update,convert}, POST /api/app/inquiry-routes[/:id/delete] (sales);
// POST /api/app/applications/:id/status, GET /api/app/applications/:id/files/:fileId (hr).
import { z } from "zod";
import { getPool, withTx } from "../db/index.ts";
import {
  authorize,
  clientIp,
  json,
  publicRoute,
  readJson,
  withActor,
  type ActorRequestContext,
} from "../http/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { siteCompanyId } from "../site/index.ts";
import {
  ApplicationInput,
  checkRate,
  InquiryInput,
  submitApplication,
  submitInquiry,
  updateInquiry,
} from "./index.ts";
import { convertInquiry } from "./convert.ts";
import { ProjectCreateBody } from "../work/schemas.ts";
import {
  APPLICATION_STATUSES,
  deleteInquiryRoute,
  listApplicationRows,
  listInquiryRows,
  readApplicationFile,
  setInquiryRoute,
  updateApplicationStatus,
} from "./inbox.ts";
import { parsePage } from "../nen/pagination.ts";
import { SLUG_MAX } from "../nen/text.ts";
import { kb } from "../nen/units.ts";
import { parseUuid, uuidField } from "../nen/uuid.ts";

export const postInquiry = publicRoute(async ({ req, requestId }) => {
  const ip = clientIp(req);
  await checkRate(getPool(), "inquiry", ip);
  const input = InquiryInput.parse(await readJson(req, kb(16)));
  const r = await submitInquiry(getPool(), siteCompanyId(), input, { ip, requestId });
  return json({ code: r.code }, r.created ? 201 : 200);
});

export const postApplication = publicRoute(async ({ req, requestId }) => {
  const ip = clientIp(req);
  await checkRate(getPool(), "application", ip);
  const input = ApplicationInput.parse(await readJson(req, kb(24)));
  const r = await submitApplication(getPool(), siteCompanyId(), input, { ip, requestId });
  return json({ code: r.code }, r.created ? 201 : 200);
});

export const listInquiries = withActor(async (ctx) => {
  await authorize(ctx, "inquiry.manage", { companyId: ctx.actor.companyId }, { type: "inquiry" });
  const page = parsePage(new URL(ctx.req.url).searchParams);
  return json(await listInquiryRows(getPool(), ctx.actor.companyId, {}, page));
});

export const listApplications = withActor(async (ctx) => {
  await authorize(ctx, "application.read", { companyId: ctx.actor.companyId }, { type: "job_application" });
  const page = parsePage(new URL(ctx.req.url).searchParams);
  return json(await listApplicationRows(getPool(), ctx.actor.companyId, {}, page));
});

const invalid = t("err.shared.giaTriKhongHopLe");
const uuid = uuidField(invalid);

/** Đoạn thứ `fromEnd` tính từ cuối đường dẫn (1 = cuối) phải là uuid; không thì 404. */
function pathId(req: Request, fromEnd: number): string {
  const id = parseUuid(new URL(req.url).pathname.split("/").at(-fromEnd));
  if (id === null) throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThay"));
  return id;
}
const actorOf = (ctx: ActorRequestContext) => ({
  userId: ctx.actor.userId,
  companyId: ctx.actor.companyId,
  requestId: ctx.requestId,
});
const authorizeInquiry = (ctx: ActorRequestContext, type: string, id?: string) =>
  authorize(ctx, "inquiry.manage", { companyId: ctx.actor.companyId }, { type, id });

export const InquiryUpdateBody = z.object({
  /** Số dòng lịch sử đang thấy (chống ghi đè). */
  version: z.int(invalid).nonnegative(invalid),
  status: z.enum(["new", "assigned", "in_progress", "qualified", "closed"], invalid),
  assignee_user_id: uuid.nullable(),
  note: z
    .string(invalid)
    .trim()
    .max(2000, t("err.shared.quaDai", { max: 2000 }))
    .nullish(),
});

export const postInquiryUpdate = withActor(
  async (ctx) => {
    const id = pathId(ctx.req, 2);
    await authorizeInquiry(ctx, "inquiry", id);
    const b = InquiryUpdateBody.parse(await readJson(ctx.req, kb(16)));
    await withTx((tx) =>
      updateInquiry(tx, actorOf(ctx), id, {
        status: b.status,
        assigneeUserId: b.assignee_user_id,
        note: b.note,
        expectedVersion: b.version,
      }),
    );
    return json({ ok: true });
  },
  { idempotent: true },
);

export const postInquiryConvert = withActor(
  async (ctx) => {
    const id = pathId(ctx.req, 2);
    await authorizeInquiry(ctx, "inquiry", id);
    const b = ProjectCreateBody.parse(await readJson(ctx.req, kb(4)));
    const projectId = await withTx((tx) =>
      convertInquiry(
        tx,
        ctx.actor,
        id,
        {
          code: b.code,
          name: b.name,
          managerEmployeeId: b.manager_employee_id,
          startDate: b.start_date,
          dueDate: b.due_date,
        },
        ctx.requestId,
      ),
    );
    return json({ id: projectId }, 201);
  },
  { idempotent: true },
);

export const InquiryRouteBody = z.object({
  /** null = quy tắc mặc định cho mọi yêu cầu không khớp dịch vụ nào. */
  service_slug: z
    .string(invalid)
    .regex(/^[a-z0-9-]+$/, t("err.inquiry.maDichVuKhongHopLe"))
    .max(SLUG_MAX, t("err.shared.quaDai", { max: SLUG_MAX }))
    .nullable(),
  assignee_user_id: uuid,
  /** Người đang được giao mà màn hình thấy; null = chưa có quy tắc. */
  current_assignee_user_id: uuid.nullable(),
});

export const postInquiryRoute = withActor(
  async (ctx) => {
    await authorizeInquiry(ctx, "inquiry_route");
    const b = InquiryRouteBody.parse(await readJson(ctx.req, kb(4)));
    const id = await withTx((tx) =>
      setInquiryRoute(tx, actorOf(ctx), b.service_slug, b.assignee_user_id, b.current_assignee_user_id),
    );
    return json({ id });
  },
  { idempotent: true },
);

export const postInquiryRouteDelete = withActor(
  async (ctx) => {
    const id = pathId(ctx.req, 2);
    await authorizeInquiry(ctx, "inquiry_route", id);
    await withTx((tx) => deleteInquiryRoute(tx, actorOf(ctx), id));
    return json({ ok: true });
  },
  { idempotent: true },
);

export const ApplicationStatusBody = z.object({
  /** Trạng thái màn hình đang thấy (chống ghi đè). */
  from: z.enum(APPLICATION_STATUSES, invalid),
  to: z.enum(APPLICATION_STATUSES, invalid),
});

export const postApplicationStatus = withActor(
  async (ctx) => {
    const id = pathId(ctx.req, 2);
    await authorize(
      ctx,
      "application.manage",
      { companyId: ctx.actor.companyId },
      { type: "job_application", id },
    );
    const b = ApplicationStatusBody.parse(await readJson(ctx.req, kb(4)));
    await withTx((tx) => updateApplicationStatus(tx, actorOf(ctx), id, b.from, b.to));
    return json({ ok: true });
  },
  { idempotent: true },
);

/** Tệp (CV) của hồ sơ: chỉ qua đường này, kiểm quyền mỗi lần tải và ghi audit ai đã tải. */
export const getApplicationFile = withActor(async (ctx) => {
  const [fileId, id] = [pathId(ctx.req, 1), pathId(ctx.req, 3)];
  await authorize(
    ctx,
    "application.read",
    { companyId: ctx.actor.companyId },
    { type: "job_application", id },
  );
  const f = await readApplicationFile(getPool(), actorOf(ctx), id, fileId);
  return new Response(new Uint8Array(f.data), {
    status: 200,
    headers: {
      "content-type": f.mime,
      "content-length": String(f.data.length),
      "content-disposition": `attachment; filename="${f.name}"`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
});
