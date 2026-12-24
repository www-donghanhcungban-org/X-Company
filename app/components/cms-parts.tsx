// Nhãn và ô nhập dùng chung của các trang CMS nội bộ (server component).
import { Field } from "@/app/components/ui";
import type { Content, PageType, RevisionStatus } from "@/lib/cms";
import type { PageFilter, RevisionState } from "@/lib/cms/admin";
import type { MediaRow } from "@/lib/cms/media";
import { t } from "@/lib/i18n";
import { formatDateTime } from "@/lib/i18n/format";

export const TYPE_LABEL: Record<PageType, string> = {
  home: t("content.type.home"),
  about: t("content.type.about"),
  service: t("content.type.service"),
  project: t("content.type.project"),
  capability: t("content.type.capability"),
  news: t("content.type.news"),
  job: t("content.type.job"),
  contact: t("content.type.contact"),
  page: t("content.type.page"),
};
export const STATE_LABEL: Record<PageFilter, string> = {
  live: t("content.state.live"),
  scheduled: t("content.state.scheduled"),
  archived: t("content.state.archived"),
  unpublished: t("content.state.unpublished"),
  in_review: t("content.state.in_review"),
};
export const STATE_TONE = {
  live: "ok",
  scheduled: "warn",
  archived: "err",
  unpublished: undefined,
} as const;
export const STATUS_LABEL: Record<RevisionStatus, string> = {
  draft: t("content.status.draft"),
  in_review: t("content.status.in_review"),
  approved: t("content.status.approved"),
  published: t("content.status.published"),
};

/** Nhãn và màu trạng thái của một phiên bản (lịch sử, trang phiên bản). */
export const REVISION_LABEL: Record<RevisionState, string> = {
  draft: STATUS_LABEL.draft,
  in_review: STATUS_LABEL.in_review,
  approved: STATUS_LABEL.approved,
  live: t("content.hist.live"),
  scheduled: t("content.hist.scheduled"),
  archived: t("content.hist.archived"),
  replaced: t("content.hist.replaced"),
};
export const REVISION_TONE: Partial<Record<RevisionState, "ok" | "warn">> = {
  live: "ok",
  scheduled: "warn",
};

/** Số ảnh mới nhất có trong ô chọn ảnh đại diện. */
export const COVER_CHOICES = 100;

/** Ô nội dung của một phiên bản; `value` = nội dung đang có (soạn tiếp), không có = trang mới. `media` = ảnh chọn được. */
export function ContentFields({ value, media }: { value?: Content; media: readonly MediaRow[] }) {
  const cover = value?.coverMediaId ?? "";
  return (
    <>
      <Field
        name="title"
        label={t("content.field.title")}
        required
        maxLength={200}
        defaultValue={value?.title}
      />
      <Field
        name="summary"
        label={t("content.field.summary")}
        rows={2}
        maxLength={500}
        defaultValue={value?.summary ?? undefined}
      />
      <Field
        name="body_markdown"
        label={t("content.field.body")}
        hint={t("content.field.bodyHint")}
        rows={16}
        maxLength={200_000}
        defaultValue={value?.bodyMarkdown}
      />
      <Field
        name="cover_media_id"
        label={t("content.field.cover")}
        hint={t("content.field.coverHint")}
        defaultValue={cover}
        options={[
          { value: "", label: t("content.field.noCover") },
          // Ảnh đang dùng cũ hơn danh sách: giữ lại để lưu bản nháp không làm mất ảnh.
          ...(cover !== "" && !media.some((m) => m.id === cover)
            ? [{ value: cover, label: t("content.field.currentCover") }]
            : []),
          ...media.map((m) => ({ value: m.id, label: `${m.alt} · ${formatDateTime(m.created_at)}` })),
        ]}
      />
      <Field
        name="seo_title"
        label={t("content.field.seoTitle")}
        maxLength={200}
        defaultValue={value?.seoTitle ?? undefined}
      />
      <Field
        name="seo_description"
        label={t("content.field.seoDescription")}
        rows={2}
        maxLength={500}
        defaultValue={value?.seoDescription ?? undefined}
      />
      <Field
        name="canonical_url"
        type="url"
        label={t("content.field.canonical")}
        maxLength={500}
        defaultValue={value?.canonicalUrl ?? undefined}
      />
    </>
  );
}
