// uuid ở biên HTTP: một kiểu dùng chung, luôn trả chữ thường. PostgreSQL so uuid không phân biệt hoa thường, còn mã so chuỗi (tự duyệt,
// tự khoá tài khoản) và khoá theo chuỗi (`att:<id>`): để nguyên chữ HOA thì chính mình bị coi là người khác.
import { z } from "zod";

/** Trường uuid của thân request và query. */
export const uuidField = (error?: string) =>
  z.uuid(error === undefined ? undefined : { error }).toLowerCase();

const field = uuidField();
/** Đoạn uuid trên đường dẫn; sai dạng → null (nơi gọi trả 404). */
export const parseUuid = (v: unknown): string | null => field.safeParse(v).data ?? null;
