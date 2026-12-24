// Bộ dịch cho client của khu nội bộ: lõi + `messages/vi.app.json` (xem client.ts). Hai tệp không chung nhóm khoá cấp một nên trải phẳng là đủ;
// trùng nhóm thì khoá lõi biến mất khỏi kiểu và tsc đỏ ở nơi dùng.
import core from "../../messages/vi.json";
import app from "../../messages/vi.app.json";
import { createTranslator } from "./core.ts";

export const t = createTranslator({ ...core, ...app });
