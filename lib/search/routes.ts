// GET /api/app/search?q=
import { z } from "zod";
import { getPool } from "../db/index.ts";
import { json, withActor } from "../http/index.ts";
import { normalizeNfc } from "../nen/text.ts";
import { search, SearchQuery } from "./index.ts";

export const getSearch = withActor(
  async (ctx) => {
    const raw = new URL(ctx.req.url).searchParams.get("q") ?? "";
    // Đối tượng có tên trường để lỗi 400 chỉ đúng ô; NFC như thân JSON: tiêu đề lưu dạng NFC.
    const { q } = z.object({ q: SearchQuery }).parse({ q: normalizeNfc(raw) });
    return json(await search(getPool(), ctx.actor, q));
  },
  { rateLimit: { bucket: "search.get", max: 60, windowSec: 60 } },
);
