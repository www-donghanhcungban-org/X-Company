// Ô ngày nghiệp vụ `YYYY-MM-DD` cho schema phía máy chủ. `z.iso.date` nhận cả năm 0000 (PostgreSQL không có) và năm 9999 (cộng một
// ngày ra chuỗi không đọc được): để lọt là 500 thay vì lỗi nhập. Chuỗi ISO so được theo thứ tự chữ.
// Biểu mẫu đơn từ dùng chung với client có bản zod/mini riêng ở lib/attendance/request-schema.pure.ts (giữ JS client nhỏ).
import { z } from "zod";
import { t } from "../i18n/index.ts";

/** `abort`: sai dạng thì dừng, không báo thêm lỗi khoảng năm cho cùng một ô. */
export const dateField = (error?: string) =>
  z.iso
    .date({ abort: true, ...(error === undefined ? {} : { error }) })
    .refine((v) => v >= "1900-01-01" && v <= "2100-12-31", t("validation.admin.dateRange"));
