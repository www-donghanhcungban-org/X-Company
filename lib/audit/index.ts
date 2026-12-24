// Nhật ký kiểm toán (F-002): ghi trong CÙNG giao dịch với thay đổi nghiệp vụ, chuỗi băm tuyến tính theo công ty.
// hash = sha256(prev_hash + "\n" + canonicalJson(bản ghi)); khoá advisory theo chuỗi để hai giao dịch không chen nhau.
import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { Queryable } from "../db/index.ts";
import { currentLogContext } from "../nen/log.ts";
import { t } from "../i18n/index.ts";

export const GENESIS = "0".repeat(64);
const SENSITIVE_KEY = /pass|token|secret|hash|totp|otp|cookie|session/i;
// i18n-ignore: dấu che ổn định ghi vào bản ghi nhật ký (nằm trong dữ liệu được băm, không đổi theo ngôn ngữ)
export const MASK = "[đã che]";

export interface AuditInput {
  actorUserId: string | null;
  companyId: string | null;
  action: string;
  objectType: string;
  objectId?: string | null;
  reason?: string | null;
  result?: "ok" | "denied" | "error";
  before?: unknown;
  after?: unknown;
  requestId?: string | null;
  /** Nguồn request (CMP-AUDIT-002). Không truyền = lấy từ ngữ cảnh request hiện tại; `null` = không có. */
  sourceIp?: string | null;
  userAgent?: string | null;
}

export interface AuditRecord {
  id: string;
  chainKey: string;
  occurredAt: string;
  actorUserId: string | null;
  companyId: string | null;
  action: string;
  objectType: string;
  objectId: string | null;
  reason: string | null;
  result: "ok" | "denied" | "error";
  before: unknown;
  after: unknown;
  requestId: string | null;
  /** Chỉ có mặt khi biết — bản ghi cũ (trước 0017) băm không có hai khoá này nên chuỗi vẫn hợp lệ. */
  sourceIp?: string;
  userAgent?: string;
  prevHash: string;
}

const MAX_UA = 300;

/** UA: bỏ ký tự điều khiển, cắt 300 ký tự; rỗng → undefined. */
export function cleanUserAgent(ua: string | null | undefined): string | undefined {
  const v = (ua ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, MAX_UA)
    .toWellFormed(); // cắt giữa cặp surrogate cũng ra surrogate lẻ
  return v === "" ? undefined : v;
}

/** Dạng chuẩn của IP do chính Postgres chuẩn hoá (băm theo dạng DB trả về); không phải IP hợp lệ ("direct") → undefined. */
async function canonicalIp(tx: Queryable, ip: string | null | undefined): Promise<string | undefined> {
  const bare = (ip ?? "").trim().replace(/%.*$/, "");
  if (bare === "" || isIP(bare) === 0) return undefined;
  const { rows } = await tx.query<{ ip: string }>("SELECT $1::inet::text AS ip", [bare]);
  return rows[0]?.ip.replace(/\/(32|128)$/, "");
}

/**
 * Che trường nhạy cảm (đệ quy) trước khi ghi before/after. Chuỗi và khoá được đưa về UTF-16 hợp lệ (`toWellFormed`): surrogate lẻ
 * bị Postgres từ chối ở jsonb, còn ở cột text thì lưu thành U+FFFD — băm chuỗi gốc sẽ lệch vĩnh viễn với bản đọc lại.
 */
export function maskSensitive(value: unknown): unknown {
  if (typeof value === "string") return value.toWellFormed();
  // Như JSON: Date không có thuộc tính liệt kê được, đệ quy sẽ ra `{}` và nhật ký mất mốc thời gian.
  if (value instanceof Date) return value.toJSON();
  if (Array.isArray(value)) return value.map(maskSensitive);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k.toWellFormed()] = SENSITIVE_KEY.test(k) ? MASK : maskSensitive(v);
    }
    return out;
  }
  return value;
}

/**
 * Trước/sau của trường cá nhân: nhật ký chỉ thêm, không xoá theo yêu cầu được, nên không chép giá trị — chỉ nêu trường nào đổi và
 * trước/sau trống (null) hay có giá trị (đã che). Trường không đổi không xuất hiện.
 */
export function maskedDiff(before: Record<string, string | null>, after: Record<string, string | null>) {
  const changed = Object.keys(after).filter((k) => (before[k] ?? null) !== after[k]);
  const seen = (v: string | null | undefined) => (v === null || v === undefined ? null : MASK);
  return {
    changed,
    before: Object.fromEntries(changed.map((k) => [k, seen(before[k])])),
    after: Object.fromEntries(changed.map((k) => [k, seen(after[k])])),
  };
}

/** JSON chuẩn hoá: khoá sắp xếp, không khoảng trắng — để băm ổn định. */
export function canonicalJson(value: unknown): string {
  if (value === undefined || value === null) return "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function hashRecord(rec: AuditRecord): string {
  return createHash("sha256")
    .update(rec.prevHash + "\n" + canonicalJson(rec))
    .digest("hex");
}

export function chainKeyOf(companyId: string | null): string {
  return companyId ?? "system";
}

/** Ghi một sự kiện kiểm toán bằng `tx` của giao dịch nghiệp vụ. Trả id. */
export async function appendAudit(tx: Queryable, input: AuditInput): Promise<string> {
  const chainKey = chainKeyOf(input.companyId);
  const ctx = currentLogContext();
  const sourceIp = await canonicalIp(tx, input.sourceIp === undefined ? ctx.source_ip : input.sourceIp);
  const userAgent = cleanUserAgent(input.userAgent === undefined ? ctx.user_agent : input.userAgent);
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('audit:' || $1, 0))", [chainKey]);
  const last = await tx.query<{ hash: string }>(
    "SELECT hash FROM audit_event WHERE chain_key = $1 ORDER BY seq DESC LIMIT 1",
    [chainKey],
  );
  const rec: AuditRecord = {
    id: randomUUID(),
    chainKey,
    occurredAt: new Date().toISOString(),
    actorUserId: input.actorUserId,
    companyId: input.companyId,
    // Băm đúng giá trị DB sẽ trả lại (xem maskSensitive): mọi trường văn bản phải là UTF-16 hợp lệ TRƯỚC khi băm.
    action: input.action.toWellFormed(),
    objectType: input.objectType.toWellFormed(),
    objectId: input.objectId?.toWellFormed() ?? null,
    reason: input.reason?.toWellFormed() ?? null,
    result: input.result ?? "ok",
    before: input.before === undefined ? null : maskSensitive(input.before),
    after: input.after === undefined ? null : maskSensitive(input.after),
    requestId: (input.requestId ?? ctx.request_id)?.toWellFormed() ?? null,
    ...(sourceIp ? { sourceIp } : {}),
    ...(userAgent ? { userAgent } : {}),
    prevHash: last.rows[0]?.hash ?? GENESIS,
  };
  const hash = hashRecord(rec);
  await tx.query(
    `INSERT INTO audit_event (id, chain_key, occurred_at, actor_user_id, company_id, action, object_type, object_id,
       reason, result, before, after, request_id, prev_hash, hash, source_ip, user_agent)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [
      rec.id,
      rec.chainKey,
      rec.occurredAt,
      rec.actorUserId,
      rec.companyId,
      rec.action,
      rec.objectType,
      rec.objectId,
      rec.reason,
      rec.result,
      rec.before === null ? null : JSON.stringify(rec.before),
      rec.after === null ? null : JSON.stringify(rec.after),
      rec.requestId,
      rec.prevHash,
      hash,
      rec.sourceIp ?? null,
      rec.userAgent ?? null,
    ],
  );
  return rec.id;
}

interface Row {
  id: string;
  chain_key: string;
  occurred_at: Date;
  actor_user_id: string | null;
  company_id: string | null;
  action: string;
  object_type: string;
  object_id: string | null;
  reason: string | null;
  result: "ok" | "denied" | "error";
  before: unknown;
  after: unknown;
  request_id: string | null;
  prev_hash: string;
  hash: string;
  source_ip: string | null;
  user_agent: string | null;
}

export interface VerifyResult {
  ok: boolean;
  checked: number;
  firstBadId: string | null;
  problem: string | null;
}

/** Kiểm lại toàn bộ chuỗi (hoặc một chuỗi): mỗi hàng băm đúng và nối đúng hàng trước. */
export async function verifyAuditChain(db: Queryable, chainKey?: string): Promise<VerifyResult> {
  const hasKey = chainKey !== undefined && chainKey !== "";
  const { rows } = await db.query<Row>(
    // sql-interp-allow: mảnh WHERE là hằng nội bộ ("WHERE chain_key = $1" hoặc rỗng); chainKey đi qua tham số $1.
    `SELECT * FROM audit_event ${hasKey ? "WHERE chain_key = $1" : ""} ORDER BY chain_key, seq`,
    hasKey ? [chainKey] : [],
  );
  const lastHash = new Map<string, string>();
  let checked = 0;
  for (const r of rows) {
    const expectedPrev = lastHash.get(r.chain_key) ?? GENESIS;
    if (r.prev_hash !== expectedPrev) {
      return { ok: false, checked, firstBadId: r.id, problem: t("err.audit.chainBroken") };
    }
    const rec: AuditRecord = {
      id: r.id,
      chainKey: r.chain_key,
      occurredAt: r.occurred_at.toISOString(),
      actorUserId: r.actor_user_id,
      companyId: r.company_id,
      action: r.action,
      objectType: r.object_type,
      objectId: r.object_id,
      reason: r.reason,
      result: r.result,
      before: r.before,
      after: r.after,
      requestId: r.request_id,
      ...(r.source_ip ? { sourceIp: r.source_ip.replace(/\/(32|128)$/, "") } : {}),
      ...(r.user_agent ? { userAgent: r.user_agent } : {}),
      prevHash: r.prev_hash,
    };
    if (hashRecord(rec) !== r.hash) {
      return { ok: false, checked, firstBadId: r.id, problem: t("err.audit.contentTampered") };
    }
    lastHash.set(r.chain_key, r.hash);
    checked++;
  }
  return { ok: true, checked, firstBadId: null, problem: null };
}
