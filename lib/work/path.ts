// Id trong đường dẫn API: handler nhận Request thô (không phụ thuộc Next) nên đọc từ pathname.
import { AppError } from "../nen/app-error.ts";
import { t } from "../i18n/index.ts";
import { parseUuid } from "../nen/uuid.ts";

/** Đoạn thứ `fromEnd` tính từ cuối đường dẫn (0 = đoạn cuối); không phải UUID → 404 như đối tượng không tồn tại. */
export function pathId(req: Request, fromEnd: number): string {
  const parts = new URL(req.url).pathname.split("/");
  const id = parseUuid(parts[parts.length - 1 - fromEnd]);
  if (id === null) throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThay"));
  return id;
}
