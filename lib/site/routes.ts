// Route công khai của website: GET /api/public/media/:id. Ảnh của bản nháp, bản hẹn giờ, trang đã gỡ hoặc công ty khác đều 404 như nhau.
import { getPublicMedia, mediaResponse } from "../cms/media.ts";
import { getPool } from "../db/index.ts";
import { publicRoute } from "../http/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { siteCompanyId } from "./index.ts";
import { parseUuid } from "../nen/uuid.ts";

export const getSiteMedia = publicRoute(async ({ req }) => {
  const id = parseUuid(new URL(req.url).pathname.split("/").pop());
  const m = id === null ? null : await getPublicMedia(getPool(), siteCompanyId(), id);
  if (m === null) throw new AppError("NOT_FOUND", 404, t("err.cms.khongTimThayAnh"));
  // Trình duyệt giữ được bản đã tải nhưng phải hỏi lại mỗi lần: gỡ trang thì ảnh hết xem được ngay.
  return mediaResponse(req, m, "public, no-cache");
});
