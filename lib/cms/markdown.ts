// Markdown → HTML cho website: toàn bộ việc sinh HTML/kiểm URL nằm ở lib/web/safe-html.ts (FE-SEC-001/002, T8).
import { parseMarkdown, renderSafeHtml } from "../web/safe-html.ts";
import { t as tr } from "../i18n/index.ts";

/** Địa chỉ công khai của ảnh, dùng trong Markdown. */
export const PUBLIC_MEDIA_PATH = "/api/public/media/";
/** Ảnh xem trong app: có xác thực, thấy được cả ảnh chưa công khai. */
export const PREVIEW_MEDIA_PATH = "/api/app/cms/media/";

export function renderMarkdown(source: string): string {
  return renderSafeHtml(source);
}

/** Bản xem trước: ảnh của bản chưa xuất bản trả 404 ở địa chỉ công khai nên lấy qua địa chỉ có xác thực. */
export function renderPreview(source: string): string {
  // Dấu " trong chữ luôn được thoát thành &quot; nên chuỗi này chỉ có ở thuộc tính src thật.
  return renderMarkdown(source).replaceAll(`src="${PUBLIC_MEDIA_PATH}`, `src="${PREVIEW_MEDIA_PATH}`);
}

export interface ContentWarning {
  code: "IMAGE_MISSING_ALT";
  message: string;
}

/** Cảnh báo khi duyệt (không chặn): ảnh thiếu văn bản thay thế (WCAG 1.1.1). */
export function lintMarkdown(source: string): ContentWarning[] {
  const warnings: ContentWarning[] = [];
  const walk = (tokens: ReturnType<typeof parseMarkdown>) => {
    for (const t of tokens) {
      if (t.type === "image" && t.content.trim() === "") {
        warnings.push({
          code: "IMAGE_MISSING_ALT",
          message: tr("msg.cms.imageMissingAlt", { src: t.attrGet("src") ?? "" }),
        });
      }
      if (t.children) walk(t.children);
    }
  };
  walk(parseMarkdown(source));
  return warnings;
}
