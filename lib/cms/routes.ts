// Route CMS nội bộ (day-du-7): POST /api/app/cms/media, GET /api/app/cms/media/:id (ảnh); GET/POST /api/app/cms/pages; POST /api/app/cms/pages/:id/{draft,slug,archive,restore};
// POST /api/app/cms/revisions/:id/{save,submit,approve,return,publish,unschedule}. Quyền trên tài nguyên công ty: cms.edit (soạn),
// cms.approve (duyệt, xuất bản, gỡ, khôi phục, đổi đường dẫn). Mọi thao tác trên trang/phiên bản có sẵn gửi `tag` của bản đang xem.
import { z } from "zod";
import { can } from "../authz/index.ts";
import { getPool, withTx } from "../db/index.ts";
import {
  authorize,
  json,
  readFormCapped,
  readJson,
  withActor,
  type ActorRequestContext,
} from "../http/index.ts";
import { AppError } from "../nen/app-error.ts";
import { parsePage } from "../nen/pagination.ts";
import { containsNul, SLUG_MAX } from "../nen/text.ts";
import { kb, mb } from "../nen/units.ts";
import { t } from "../i18n/index.ts";
import {
  contentOfVersion,
  listAdminPages,
  lockPageAt,
  lockRevisionAt,
  PAGE_FILTERS,
  type PageFilter,
} from "./admin.ts";
import {
  approve,
  archivePage,
  changeSlug,
  createDraft,
  createPage,
  PAGE_TYPES,
  publish,
  restoreVersion,
  returnToDraft,
  submitForReview,
  unschedule,
  updateDraft,
  type CmsActor,
  type Content,
} from "./index.ts";
import { getMedia, MAX_MEDIA_BYTES, mediaResponse, uploadMedia } from "./media.ts";
import { parseUuid, uuidField } from "../nen/uuid.ts";

const invalid = t("err.shared.giaTriKhongHopLe");
const tooLong = (max: number) => t("err.shared.quaDai", { max });
const text = (max: number) => z.string(invalid).max(max, tooLong(max)).nullish();
const reason = z
  .string(t("err.shared.canLyDo"))
  .trim()
  .min(1, t("err.shared.canLyDo"))
  .max(1000, tooLong(1000));
const Tagged = z.object({ tag: z.string(invalid).regex(/^[0-9a-f]{64}$/, invalid) });

const BODY_MAX_CHARS = 200_000; // CHECK của cms_revision.body_markdown
const ContentBody = z.object({
  title: z
    .string(t("err.cms.tieuDeKhongDuocTrong"))
    .trim()
    .min(1, t("err.cms.tieuDeKhongDuocTrong"))
    .max(200, tooLong(200)),
  summary: text(500),
  body_markdown: text(BODY_MAX_CHARS),
  seo_title: text(200),
  seo_description: text(500),
  canonical_url: text(500),
  /** Ảnh đại diện (id trả về khi tải ảnh lên); bỏ trống = không có. */
  cover_media_id: uuidField(t("err.cms.khongTimThayAnh")).nullish(),
});
export const CreatePageBody = ContentBody.extend({
  type: z.enum(PAGE_TYPES, t("err.cms.loaiTrangKhongHopLe")),
  /** Bỏ trống với trang chủ, giới thiệu, liên hệ. */
  slug: text(SLUG_MAX),
});

const VersionBody = Tagged.extend({ version: z.int(invalid).positive(invalid) });
/** Thân của từng hành động — khoá là đoạn cuối đường dẫn. */
export const PAGE_ACTIONS = {
  draft: VersionBody,
  slug: Tagged.extend({ slug: z.string(t("err.cms.canDuongDan")).max(SLUG_MAX, tooLong(SLUG_MAX)) }),
  archive: Tagged.extend({ reason }),
  restore: VersionBody,
};
export const REVISION_ACTIONS = {
  save: Tagged.extend(ContentBody.shape),
  submit: Tagged,
  approve: Tagged,
  return: Tagged.extend({ reason }),
  publish: Tagged.extend({
    /** Hẹn giờ (ISO UTC, phải ở tương lai); bỏ trống = xuất bản ngay. */
    publish_at: z.iso.datetime({ offset: true, error: t("err.cms.gioHenKhongHopLe") }).nullish(),
  }),
  unschedule: Tagged,
};
type PageAction = keyof typeof PAGE_ACTIONS;
type RevisionAction = keyof typeof REVISION_ACTIONS;

const contentOf = (b: z.output<typeof ContentBody>): Content => ({
  title: b.title,
  summary: b.summary,
  bodyMarkdown: b.body_markdown ?? "",
  seoTitle: b.seo_title,
  seoDescription: b.seo_description,
  canonicalUrl: b.canonical_url,
  coverMediaId: b.cover_media_id,
});

const actorOf = (ctx: ActorRequestContext): CmsActor => ({
  userId: ctx.actor.userId,
  companyId: ctx.actor.companyId,
  requestId: ctx.requestId,
});
const need = (
  ctx: ActorRequestContext,
  action: "cms.edit" | "cms.approve",
  object: { type: string; id?: string } = { type: "cms_page" },
) => authorize(ctx, action, { companyId: ctx.actor.companyId }, object);

/** Người soạn và người duyệt (giám đốc không có cms.edit) đều xem được. */
const needView = async (ctx: ActorRequestContext, object?: { type: string; id?: string }) => {
  if (!can(ctx.actor, "cms.approve", { companyId: ctx.actor.companyId })) await need(ctx, "cms.edit", object);
};

/** `/…/:id/:action` → id là uuid và action thuộc bảng, không thì 404. */
function target<A extends string>(req: Request, actions: Record<A, unknown>): { id: string; action: A } {
  const parts = new URL(req.url).pathname.split("/");
  const action = parts.pop() ?? "";
  const id = parseUuid(parts.pop());
  if (id === null || !Object.hasOwn(actions, action))
    throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThay"));
  return { id, action: action as A };
}

export const getCmsPages = withActor(async (ctx) => {
  await needView(ctx);
  const q = new URL(ctx.req.url).searchParams;
  const state = q.get("state");
  if (state !== null && !(PAGE_FILTERS as readonly string[]).includes(state))
    throw new AppError("VALIDATION", 400, invalid);
  return json(await listAdminPages(getPool(), ctx.actor.companyId, state as PageFilter | null, parsePage(q)));
});

// Băm, bỏ metadata, mã hoá và ghi kho cho mỗi ảnh: đắt hơn route ghi thường.
const MEDIA_LIMIT = { bucket: "cms.media.post", max: 30, windowSec: 60 };

export const postCmsMedia = withActor(
  async (ctx) => {
    await need(ctx, "cms.edit", { type: "cms_media" });
    const form = await readFormCapped(ctx.req, MAX_MEDIA_BYTES + kb(64)).catch((e: unknown) => {
      if (e instanceof AppError && e.code === "PAYLOAD_TOO_LARGE")
        throw new AppError("PAYLOAD_TOO_LARGE", 413, t("err.cms.anhVuot5Mb"));
      throw e;
    });
    const file = form.get("file");
    const alt = form.get("alt");
    if (!(file instanceof File)) throw new AppError("VALIDATION", 422, t("err.files.thieuTep"));
    if (typeof alt === "string" && containsNul(alt))
      throw new AppError("VALIDATION", 400, t("err.shared.kyTuNul"));
    const id = await uploadMedia(getPool(), actorOf(ctx), {
      alt: typeof alt === "string" ? alt : "",
      data: Buffer.from(await file.arrayBuffer()),
    });
    return json({ id }, 201);
  },
  { idempotent: true, rateLimit: MEDIA_LIMIT },
);

/** Xem ảnh khi soạn và duyệt, kể cả ảnh chưa công khai. */
export const getCmsMedia = withActor(async (ctx) => {
  const id = parseUuid(new URL(ctx.req.url).pathname.split("/").pop());
  await needView(ctx, { type: "cms_media", id: id ?? undefined });
  const m = id === null ? null : await getMedia(getPool(), ctx.actor.companyId, id);
  if (m === null) throw new AppError("NOT_FOUND", 404, t("err.cms.khongTimThayAnh"));
  return mediaResponse(ctx.req, m, "private, no-store");
});

export const postCmsPage = withActor(
  async (ctx) => {
    await need(ctx, "cms.edit");
    const b = CreatePageBody.parse(await readJson(ctx.req, mb(1)));
    const rev = await withTx((tx) =>
      createPage(tx, actorOf(ctx), { type: b.type, slug: b.slug ?? "" }, contentOf(b)),
    );
    return json({ id: rev.pageId, revision_id: rev.id }, 201);
  },
  { idempotent: true },
);

export const postCmsPageAction = withActor(
  async (ctx) => {
    const { id, action } = target<PageAction>(ctx.req, PAGE_ACTIONS);
    await need(ctx, action === "draft" ? "cms.edit" : "cms.approve", { type: "cms_page", id });
    const raw = await readJson(ctx.req);
    const a = actorOf(ctx);
    await withTx(async (tx) => {
      if (action === "draft") {
        const b = PAGE_ACTIONS.draft.parse(raw);
        await lockPageAt(tx, a, id, b.tag);
        await createDraft(tx, a, id, await contentOfVersion(tx, a, id, b.version));
      } else if (action === "slug") {
        const b = PAGE_ACTIONS.slug.parse(raw);
        await lockPageAt(tx, a, id, b.tag);
        await changeSlug(tx, a, id, b.slug);
      } else if (action === "archive") {
        const b = PAGE_ACTIONS.archive.parse(raw);
        await lockPageAt(tx, a, id, b.tag);
        await archivePage(tx, a, id, b.reason);
      } else {
        const b = PAGE_ACTIONS.restore.parse(raw);
        await lockPageAt(tx, a, id, b.tag);
        await restoreVersion(tx, a, id, b.version);
      }
    });
    return json({ ok: true });
  },
  { idempotent: true },
);

export const postCmsRevisionAction = withActor(
  async (ctx) => {
    const { id, action } = target<RevisionAction>(ctx.req, REVISION_ACTIONS);
    const edit = action === "save" || action === "submit";
    await need(ctx, edit ? "cms.edit" : "cms.approve", { type: "cms_revision", id });
    const raw = await readJson(ctx.req, mb(1));
    const a = actorOf(ctx);
    await withTx(async (tx) => {
      if (action === "save") {
        const b = REVISION_ACTIONS.save.parse(raw);
        await lockRevisionAt(tx, a, id, b.tag);
        await updateDraft(tx, a, id, contentOf(b));
      } else if (action === "submit") {
        const rev = await lockRevisionAt(tx, a, id, REVISION_ACTIONS.submit.parse(raw).tag);
        // Chỉ tác giả biết bản nháp đã xong hay chưa.
        if (rev.authorUserId !== a.userId)
          throw new AppError("NOT_AUTHOR", 403, t("err.cms.chiTacGiaDuocGuiDuyet"));
        await submitForReview(tx, a, id);
      } else if (action === "approve") {
        await lockRevisionAt(tx, a, id, REVISION_ACTIONS.approve.parse(raw).tag);
        await approve(tx, a, id);
      } else if (action === "return") {
        const b = REVISION_ACTIONS.return.parse(raw);
        await lockRevisionAt(tx, a, id, b.tag);
        await returnToDraft(tx, a, id, b.reason);
      } else if (action === "publish") {
        const b = REVISION_ACTIONS.publish.parse(raw);
        await lockRevisionAt(tx, a, id, b.tag);
        const now = new Date();
        const at = b.publish_at ? new Date(b.publish_at) : now;
        // Giờ lùi về trước bản đang hiện thì bản mới không bao giờ hiện: chỉ nhận giờ tương lai.
        if (at < now) throw new AppError("VALIDATION", 422, t("err.cms.gioHenPhaiOTuongLai"));
        await publish(tx, a, id, at);
      } else {
        await lockRevisionAt(tx, a, id, REVISION_ACTIONS.unschedule.parse(raw).tag);
        await unschedule(tx, a, id);
      }
    });
    return json({ ok: true });
  },
  { idempotent: true },
);
