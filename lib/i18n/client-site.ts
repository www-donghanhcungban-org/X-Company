// Bộ dịch cho client của website công khai: chỉ `messages/vi.site.json`, không kèm chuỗi lõi vì biểu mẫu công khai không dùng (xem client.ts).
import site from "../../messages/vi.site.json";
import { createTranslator } from "./core.ts";

export const t = createTranslator(site);
