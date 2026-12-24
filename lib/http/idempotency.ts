// Idempotency-Key cho POST ghi nghiệp vụ dưới /api/app/* (ARC-INT-001, BE-API-008) + giới hạn tần suất theo user
// (BE-REL-006). Dùng qua `withActor(handler, { idempotent: true, rateLimit })` — route không gọi trực tiếp.
//
// Luồng: (1) giao dịch ngắn dưới khoá advisory theo (công ty, user, khoá): chưa có → chèn `processing`; đã `done` cùng
// hash → phát lại nguyên văn; khác hash → 422; đang `processing` còn mới → 409. (2) chạy handler (các handler tự mở
// giao dịch nghiệp vụ của chúng). (3) 2xx → lưu phản hồi, `done`; lỗi/không-2xx → nhả khoá để thử lại được.
// Giới hạn đã biết: bước (3) là giao dịch riêng sau commit nghiệp vụ (handler tự `withTx`, không có giao dịch chung để
// bám) — nếu tiến trình chết đúng giữa hai commit, khoá còn `processing` tới hết STALE rồi cho chạy lại (có thể ghi
// trùng một lần, hiếm). Không áp cho chấm công/sync: chúng có khoá nghiệp vụ riêng trong DB (attendance_event
// UNIQUE theo idempotency_key / id bản ghi hàng chờ) nên đã idempotent theo bản ghi.
import { createHash, createHmac } from "node:crypto";
import { getPool, withTx } from "../db/index.ts";
import { sessionSecret } from "../nen/config.ts";
import { readCapped, readFormCapped } from "./body.ts";
import { AppError } from "../nen/app-error.ts";
import { log } from "../nen/log.ts";
import { mb } from "../nen/units.ts";
import { t } from "../i18n/index.ts";

export interface RateLimit {
  /** Nhóm đếm (mỗi nhóm route đắt một tên). */
  bucket: string;
  /** Số request tối đa mỗi cửa sổ. */
  max: number;
  windowSec: number;
}

/**
 * Đơn từ, giờ dự án, phản hồi và checklist của nhân viên: MỘT nhóm đếm cho mọi route, để đổi route không nhân lên hạn mức. Mỗi lần ghi khoá
 * chuỗi audit của cả công ty nên một người gửi liên tục làm chậm mọi người.
 */
export const EMPLOYEE_WRITE: RateLimit = { bucket: "employee.write", max: 60, windowSec: 60 };

export interface GuardOptions {
  /** true = bắt buộc header Idempotency-Key. */
  idempotent?: boolean;
  rateLimit?: RateLimit;
  /**
   * Trường bí mật chỉ hiện MỘT lần (mật khẩu tạm): bản lưu để phát lại có giá trị `null`, nên bí mật không vào bảng
   * idempotency_record (và sao lưu); gửi lại cùng khoá nhận phản hồi không có bí mật.
   */
  oneTimeFields?: readonly string[];
  /** true = dùng được khi tài khoản còn cờ buộc đổi mật khẩu tạm (chỉ đổi mật khẩu và đăng xuất). */
  allowPendingPassword?: boolean;
}

/** `processing` quá lâu coi như tiến trình đã chết, cho chạy lại (> statement_timeout 30 s × 2 + dư). */
const PROCESSING_STALE_SEC = 120;
/** Chặn đọc body khổng lồ khi băm; khớp trần tải lên (20 MB + biên). */
const MAX_HASH_BYTES = mb(21);
const KEY_RE = /^[\x21-\x7e]{8,255}$/;

/**
 * Luật khoá Idempotency dùng chung cho mọi route (AUD-XFEAT-003): 8–255 ký tự ASCII in được, không khoảng trắng.
 * `maxLen` hạ trần khi bảng đích có CHECK chặt hơn (attendance_event: 100).
 */
export function isValidIdempotencyKey(key: string | null | undefined, maxLen = 255): key is string {
  return typeof key === "string" && key.length <= maxLen && KEY_RE.test(key);
}

export interface GuardCtx {
  req: Request;
  actor: { userId: string; companyId: string };
}

/** JSON → chuỗi chuẩn hoá (khoá đối tượng sắp xếp) để cùng nội dung khác thứ tự khoá vẫn cùng hash. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/**
 * Vân tay request (method + route + body chuẩn hoá; multipart: trường + tên/nội dung tệp, biên giới multipart đổi mỗi lần gửi)
 * = HMAC-SHA256 với khoá riêng của server (dẫn xuất từ SESSION_SECRET, tách miền), KHÔNG phải SHA-256 trần:
 * body có thể chứa bí mật (mật khẩu/TOTP khi xác thực lại — `/api/app/me/delete`). Hash trần lưu ở `idempotency_record`
 * (lọt vào bản sao lưu chụp đúng lúc, hoặc nằm lại tới 24 h khi tiến trình chết) dò từ điển offline được, vô hiệu Argon2
 * (review #100). Có khoá server thì hash vô dụng nếu chỉ lộ DB.
 */
export async function requestHash(req: Request): Promise<string> {
  const key = createHmac("sha256", sessionSecret()).update("xc-idempotency-request-hash/v1").digest();
  const h = createHmac("sha256", key);
  h.update(`${req.method}\n${new URL(req.url).pathname}\n`);
  if ((req.headers.get("content-type") ?? "").startsWith("multipart/form-data")) {
    const form = await readFormCapped(req.clone(), MAX_HASH_BYTES);
    for (const [k, v] of [...form.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (typeof v === "string") h.update(`${k}=${v}\n`);
      else {
        const fileHash = createHash("sha256")
          .update(Buffer.from(await v.arrayBuffer()))
          .digest("hex");
        h.update(`${k}=file:${v.name}:${fileHash}\n`);
      }
    }
  } else {
    const text = new TextDecoder().decode(await readCapped(req.clone(), MAX_HASH_BYTES));
    let body = text;
    try {
      if (text !== "") body = canonicalJson(JSON.parse(text));
    } catch {
      // không phải JSON → băm nguyên văn; handler sẽ trả 400 BAD_JSON
    }
    h.update(body);
  }
  return h.digest("hex");
}

// Đồng hồ của cửa sổ đếm: null = now() của DB (production — một nguồn giờ cho mọi instance). Test cố định thời điểm
// để không vắt qua ranh giới cửa sổ giữa chừng (cửa sổ căn theo đồng hồ).
let rateClock: (() => Date) | null = null;
export function setRateClockForTest(fn: (() => Date) | null): void {
  rateClock = fn;
}

/** Đếm một lượt; vượt ngưỡng → 429 + retryAfter. Một câu lệnh upsert: nguyên tử giữa nhiều instance. */
export async function enforceRateLimit(userId: string, rl: RateLimit): Promise<void> {
  const r = await getPool().query<{ n: number; retry: number }>(
    `WITH t AS (SELECT COALESCE($4::timestamptz, now()) AS now)
     INSERT INTO api_rate_window (user_id, bucket, window_start, n)
     SELECT $1, $2, to_timestamp(floor(extract(epoch FROM t.now) / $3::int) * $3::int), 1 FROM t
     ON CONFLICT (user_id, bucket, window_start) DO UPDATE SET n = api_rate_window.n + 1
     RETURNING n, GREATEST(1, ceil(extract(epoch FROM window_start + make_interval(secs => $3::int)
       - (SELECT now FROM t))))::int AS retry`,
    [userId, rl.bucket, rl.windowSec, rateClock?.() ?? null],
  );
  const row = r.rows[0]!;
  if (row.n > rl.max) {
    log.warn("vượt giới hạn tần suất", { bucket: rl.bucket, actor_id: userId });
    throw new AppError("RATE_LIMITED", 429, t("err.http.banThaoTacQuaNhanhVui"), {
      retryAfter: row.retry,
    });
  }
}

type Claim = { kind: "run" } | { kind: "replay"; status: number; body: string };

async function claim(ctx: GuardCtx, key: string, hash: string): Promise<Claim> {
  const { companyId, userId } = ctx.actor;
  return withTx(async (tx) => {
    await tx.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('idem:' || $1 || '|' || $2 || '|' || $3, 0))",
      [companyId, userId, key],
    );
    const r = await tx.query<{
      request_hash: string;
      state: "processing" | "done";
      response_status: number | null;
      response_body: string | null;
      expired: boolean;
      stale: boolean;
    }>(
      `SELECT request_hash, state, response_status, response_body, expires_at <= now() AS expired,
              created_at <= now() - make_interval(secs => $4::int) AS stale
       FROM idempotency_record WHERE company_id = $1 AND user_id = $2 AND key = $3`,
      [companyId, userId, key, PROCESSING_STALE_SEC],
    );
    const row = r.rows[0];
    if (row && !row.expired) {
      if (row.request_hash !== hash)
        throw new AppError("IDEMPOTENCY_KEY_REUSED", 422, t("err.http.khoaIdempotencyKeyNayDaDung"));
      if (row.state === "done")
        return { kind: "replay", status: row.response_status!, body: row.response_body! };
      if (!row.stale)
        throw new AppError("IDEMPOTENCY_IN_PROGRESS", 409, t("err.http.yeuCauTrungKhoaDangDuoc"), {
          retryAfter: 1,
        });
    }
    await tx.query(
      `INSERT INTO idempotency_record (company_id, user_id, key, request_hash, state)
       VALUES ($1, $2, $3, $4, 'processing')
       ON CONFLICT (company_id, user_id, key) DO UPDATE
         SET request_hash = EXCLUDED.request_hash, state = 'processing', response_status = NULL,
             response_body = NULL, created_at = now(), expires_at = now() + interval '24 hours'`,
      [companyId, userId, key, hash],
    );
    return { kind: "run" };
  });
}

async function release(ctx: GuardCtx, key: string): Promise<void> {
  try {
    await getPool().query(
      "DELETE FROM idempotency_record WHERE company_id = $1 AND user_id = $2 AND key = $3 AND state = 'processing'",
      [ctx.actor.companyId, ctx.actor.userId, key],
    );
  } catch (err) {
    log.error("không nhả được khoá idempotency", { err }); // hết STALE sẽ tự cho chạy lại
  }
}

function redact(body: string, fields: readonly string[]): string {
  const o = JSON.parse(body) as Record<string, unknown>;
  for (const f of fields) o[f] = null;
  return JSON.stringify(o);
}

/** Bọc `run` bằng giới hạn tần suất và/hoặc idempotency theo `opts`. */
export async function guarded(
  ctx: GuardCtx,
  opts: GuardOptions,
  run: () => Promise<Response>,
): Promise<Response> {
  if (opts.rateLimit) await enforceRateLimit(ctx.actor.userId, opts.rateLimit);
  if (!opts.idempotent) return run();

  const key = ctx.req.headers.get("idempotency-key");
  if (key === null || key === "")
    throw new AppError("IDEMPOTENCY_KEY_REQUIRED", 400, t("err.http.thieuHeaderIdempotencyKey"));
  if (!isValidIdempotencyKey(key))
    throw new AppError("IDEMPOTENCY_KEY_REQUIRED", 400, t("err.http.idempotencyKeyPhaiGom8255"));

  const c = await claim(ctx, key, await requestHash(ctx.req));
  if (c.kind === "replay")
    return new Response(c.body, {
      status: c.status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "idempotent-replayed": "true",
      },
    });

  let res: Response;
  try {
    res = await run();
  } catch (err) {
    await release(ctx, key);
    throw err;
  }
  if (res.status < 200 || res.status > 299) {
    await release(ctx, key);
    return res;
  }
  const body = await res.text();
  const stored = opts.oneTimeFields ? redact(body, opts.oneTimeFields) : body;
  try {
    await getPool().query(
      `UPDATE idempotency_record SET state = 'done', response_status = $4, response_body = $5
       WHERE company_id = $1 AND user_id = $2 AND key = $3`,
      [ctx.actor.companyId, ctx.actor.userId, key, res.status, stored],
    );
  } catch (err) {
    log.error("không lưu được phản hồi idempotency", { err });
  }
  return new Response(body, { status: res.status, headers: res.headers });
}
