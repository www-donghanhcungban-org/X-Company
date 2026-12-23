// i18n-ignore-file: báo cáo/nhật ký cho vận hành (không tới người dùng cuối)
// Công cụ vận hành mã hoá lúc lưu (T-048): `backfill` mã hoá dữ liệu cũ, `rotateKeys` đọc bằng khoá cũ → ghi bằng khoá hiện hành,
// `rotateFiles` bọc lại khoá tệp. Với KMS_PROVIDER=transit (T-052): `rotateKeys`/`rotateFiles` dùng `rewrap` của KMS — DEK cũ đổi sang
// phiên bản khoá chủ mới MÀ KHÔNG đọc dữ liệu rõ (bản mã dữ liệu giữ nguyên; mỗi DEK chỉ một lời gọi KMS dù có bao nhiêu dòng chung nó),
// còn phong bì v1 cũ (khoá env) được mã hoá lại bằng KMS (cần khoá env cũ còn trong DATA_ENCRYPTION_KEYS). Cả ba: idempotent (chạy lại an toàn), theo lô (giao dịch ngắn, SKIP LOCKED / so-sánh-rồi-đặt), dừng
// giữa chừng rồi chạy lại tiếp được. Không bao giờ in bản rõ/khoá — báo cáo chỉ có số dòng.
// Chạy bằng `npm run -s crypto:rotate` / `crypto:backfill` (scripts/crypto-*.ts) với role ứng dụng (DATABASE_URL).
import { createReadStream, createWriteStream } from "node:fs";
import { open, readdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type pg from "pg";
import { withTx } from "../db/index.ts";
import {
  collect,
  decryptFileStream,
  encryptFileStream,
  FILE_HEAD_MAX_BYTES,
  FILE_MAGIC,
  isEncryptedFile,
  rewrapHeader,
  rewrapHeaderAsync,
} from "./file.ts";
import {
  ENCRYPTED_COLUMNS,
  bidxOf,
  openGeo,
  openGeoAsync,
  sealGeoAsync,
  sealTextAsync,
  type EncryptedColumn,
  type TextColumn,
} from "./columns.ts";
import {
  decryptField,
  encryptField,
  keyring,
  parseEnvelope,
  withWrappedDek,
  KMS_ENVELOPE_VERSION,
  type Keyring,
} from "./index.ts";
import { decryptFieldAsync, keyProvider, TransitProvider, type KeyProvider } from "./kms.ts";

export interface ColumnReport {
  target: string;
  encrypted: number;
  scrubbed: number;
  reindexed: number;
  /** Số dòng còn bản rõ chưa có bản mã (phải = 0 sau backfill). */
  remainingUnencrypted: number;
  /** Số dòng còn bản rõ (kể cả đã có bản mã) — = 0 sau `scrub`. */
  remainingPlain: number;
  /** Số dòng có bản mã (kiểm số dòng). */
  withEnc: number;
}

export interface BackfillOptions {
  batchSize?: number;
  /** Xoá bản rõ sau khi giải mã thử khớp (bước tách khỏi mã hoá để còn đường lùi). */
  scrub?: boolean;
  /** Tính lại chỉ mục mù cho dòng đã có bản mã (khi đổi DATA_INDEX_KEY). */
  reindex?: boolean;
}

const label = (c: EncryptedColumn) => (c.kind === "geo" ? `${c.table}.geo` : `${c.table}.${c.plain}`);
const BATCH = 200;

/** Điều kiện "có bản rõ" của mục tiêu. Tên bảng/cột lấy từ sổ đăng ký hằng (không phải đầu vào). */
function hasPlain(c: EncryptedColumn): string {
  return c.kind === "geo" ? "geo_lat IS NOT NULL" : `${c.plain} IS NOT NULL`;
}

async function counts(pool: pg.Pool, c: EncryptedColumn) {
  // sql-interp-allow: bảng/cột từ ENCRYPTED_COLUMNS (hằng trong mã), không có giá trị người dùng.
  const r = await pool.query<{ unenc: string; plain: string; withenc: string }>(
    `SELECT count(*) FILTER (WHERE ${hasPlain(c)} AND ${c.enc} IS NULL) AS unenc,
            count(*) FILTER (WHERE ${hasPlain(c)}) AS plain,
            count(*) FILTER (WHERE ${c.enc} IS NOT NULL) AS withenc
       FROM ${c.table}`,
  );
  const row = r.rows[0]!;
  return { unenc: Number(row.unenc), plain: Number(row.plain), withEnc: Number(row.withenc) };
}

interface Row {
  id: string;
  [k: string]: unknown;
}

/** Mã hoá một lô dòng chưa có bản mã. Trả số dòng đã mã hoá (0 = hết). */
async function encryptBatch(pool: pg.Pool, c: EncryptedColumn, size: number): Promise<number> {
  return withTx(async (tx) => {
    const cols = c.kind === "geo" ? c.plains.join(", ") : c.plain;
    // sql-interp-allow: bảng/cột từ ENCRYPTED_COLUMNS (hằng); số lô qua $1.
    const { rows } = await tx.query<Row>(
      `SELECT id::text AS id, ${cols} FROM ${c.table}
        WHERE ${hasPlain(c)} AND ${c.enc} IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [size],
    );
    for (const r of rows) {
      if (c.kind === "geo") {
        const g = openGeo(r.id, r);
        if (!g) continue;
        // sql-interp-allow: bảng/cột từ ENCRYPTED_COLUMNS (hằng); giá trị qua tham số.
        await tx.query(`UPDATE ${c.table} SET ${c.enc} = $2 WHERE id = $1 AND ${c.enc} IS NULL`, [
          r.id,
          await sealGeoAsync(r.id, g),
        ]);
      } else {
        const s = await sealTextAsync(c, r.id, r[c.plain] as string);
        // sql-interp-allow: bảng/cột từ ENCRYPTED_COLUMNS (hằng); giá trị qua tham số.
        await tx.query(
          `UPDATE ${c.table} SET ${c.enc} = $2${c.bidx ? `, ${c.bidx} = $3` : ""} WHERE id = $1 AND ${c.enc} IS NULL`,
          c.bidx ? [r.id, s.enc, s.bidx] : [r.id, s.enc],
        );
      }
    }
    return rows.length;
  }, pool);
}

/** Xoá bản rõ của lô dòng đã có bản mã — chỉ khi giải mã thử khớp bản rõ (nếu lệch: dừng, không xoá). */
async function scrubBatch(pool: pg.Pool, c: EncryptedColumn, size: number): Promise<number> {
  return withTx(async (tx) => {
    const cols = c.kind === "geo" ? c.plains.join(", ") : c.plain;
    // sql-interp-allow: bảng/cột từ ENCRYPTED_COLUMNS (hằng); số lô qua $1.
    const { rows } = await tx.query<Row>(
      `SELECT id::text AS id, ${cols}, ${c.enc} FROM ${c.table}
        WHERE ${hasPlain(c)} AND ${c.enc} IS NOT NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [size],
    );
    for (const r of rows) {
      if (c.kind === "geo") {
        const before = openGeo(r.id, { ...r, geo_enc: undefined });
        const now = await openGeoAsync(r.id, r);
        if (JSON.stringify(before) !== JSON.stringify(now))
          throw new Error(`bản mã ${label(c)} không khớp bản rõ (dòng ${r.id}) — dừng, không xoá bản rõ`);
        // sql-interp-allow: bảng từ ENCRYPTED_COLUMNS (hằng).
        await tx.query(
          `UPDATE ${c.table} SET geo_lat = NULL, geo_lng = NULL, geo_accuracy_m = NULL, geo_captured_at = NULL WHERE id = $1`,
          [r.id],
        );
      } else {
        const dec = await decryptFieldAsync(
          { table: c.table, column: c.enc, rowId: r.id },
          r[c.enc] as string,
        );
        if (dec !== r[c.plain])
          throw new Error(`bản mã ${label(c)} không khớp bản rõ (dòng ${r.id}) — dừng, không xoá bản rõ`);
        // sql-interp-allow: bảng/cột từ ENCRYPTED_COLUMNS (hằng).
        await tx.query(`UPDATE ${c.table} SET ${c.plain} = NULL WHERE id = $1`, [r.id]);
      }
    }
    return rows.length;
  }, pool);
}

/** Tính lại chỉ mục mù cho mọi dòng có bản mã (giải mã → HMAC bằng khoá chỉ mục hiện hành). */
async function reindexColumn(pool: pg.Pool, c: TextColumn, size: number): Promise<number> {
  if (c.bidx === undefined) return 0;
  let total = 0;
  let after: string | null = null;
  for (;;) {
    const page: number = await withTx(async (tx) => {
      // sql-interp-allow: bảng/cột từ ENCRYPTED_COLUMNS (hằng); khoá phân trang/lô qua tham số.
      const { rows } = await tx.query<Row>(
        `SELECT id::text AS id, ${c.enc}, ${c.bidx} FROM ${c.table}
          WHERE ${c.enc} IS NOT NULL AND ($1::uuid IS NULL OR id > $1::uuid) ORDER BY id LIMIT $2 FOR UPDATE`,
        [after, size],
      );
      for (const r of rows) {
        const plain = await decryptFieldAsync(
          { table: c.table, column: c.enc, rowId: r.id },
          r[c.enc] as string,
        );
        const next = bidxOf(c, plain);
        if (next !== r[c.bidx!]) {
          // sql-interp-allow: bảng/cột từ ENCRYPTED_COLUMNS (hằng).
          await tx.query(`UPDATE ${c.table} SET ${c.bidx} = $2 WHERE id = $1`, [r.id, next]);
          total += 1;
        }
      }
      after = rows.at(-1)?.id ?? after;
      return rows.length;
    }, pool);
    if (page < size) return total;
  }
}

/**
 * Mã hoá dữ liệu cũ (và tuỳ chọn xoá bản rõ / lập lại chỉ mục). Idempotent: chạy lại → 0 dòng đổi. Báo cáo kèm số dòng đối chiếu:
 * sau chạy `remainingUnencrypted` phải = 0; sau `--scrub` thì `remainingPlain` cũng = 0.
 */
export async function backfill(pool: pg.Pool, opts: BackfillOptions = {}): Promise<ColumnReport[]> {
  const size = opts.batchSize ?? BATCH;
  const out: ColumnReport[] = [];
  for (const c of ENCRYPTED_COLUMNS) {
    let encrypted = 0;
    for (let n = await encryptBatch(pool, c, size); n > 0; n = await encryptBatch(pool, c, size))
      encrypted += n;
    let scrubbed = 0;
    if (opts.scrub)
      for (let n = await scrubBatch(pool, c, size); n > 0; n = await scrubBatch(pool, c, size)) scrubbed += n;
    const reindexed = opts.reindex && c.kind === "text" ? await reindexColumn(pool, c, size) : 0;
    const k = await counts(pool, c);
    out.push({
      target: label(c),
      encrypted,
      scrubbed,
      reindexed,
      remainingUnencrypted: k.unenc,
      remainingPlain: k.plain,
      withEnc: k.withEnc,
    });
  }
  return out;
}

export interface RotateReport {
  target: string;
  rotated: number;
  /** Số dòng còn dùng khoá khác khoá hiện hành sau khi chạy (phải = 0). */
  stale: number;
  /** Chỉ KMS: số dòng chỉ đổi DEK bọc (`rewrap`, không đọc dữ liệu rõ). */
  rewrapped: number;
  /** Chỉ KMS: số dòng phong bì v1 (khoá env) được mã hoá lại bằng KMS. */
  reencrypted: number;
}

export interface RotateOptions {
  batchSize?: number;
  /** Khoá env tường minh (hành vi cũ, đồng bộ). Không đặt: đi theo nhà cung cấp khoá (KMS_PROVIDER). */
  ring?: Keyring;
  provider?: KeyProvider;
}

async function staleCount(pool: pg.Pool, c: EncryptedColumn, prefix: string): Promise<number> {
  // sql-interp-allow: bảng/cột từ ENCRYPTED_COLUMNS (hằng); tiền tố qua $1.
  const r = await pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM ${c.table} WHERE ${c.enc} IS NOT NULL AND NOT starts_with(${c.enc}, $1)`,
    [prefix],
  );
  return Number(r.rows[0]!.n);
}

type Rotation = { next: string; kind: "env" | "rewrap" | "reencrypt" };

/**
 * Xoay khoá cột: đọc bằng khoá cũ (bất kỳ khoá nào trong bộ khoá), ghi bằng khoá hiện hành. Theo lô, mỗi dòng cập nhật kiểu
 * "so sánh rồi đặt" (không đè nếu dòng đổi giữa chừng). Idempotent: dòng đã dùng khoá hiện hành bị bỏ qua. Dòng giải mã lỗi
 * (khoá cũ đã bị bỏ khỏi cấu hình, bản mã hỏng) → ném lỗi nêu id dòng, KHÔNG ghi đè.
 * KMS: "hiện hành" = phiên bản mới nhất của khoá chủ; phong bì v2 cũ → `rewrap` DEK (không giải mã dữ liệu), v1 → mã hoá lại bằng KMS.
 */
export async function rotateKeys(pool: pg.Pool, opts: RotateOptions = {}): Promise<RotateReport[]> {
  const size = opts.batchSize ?? BATCH;
  const provider = opts.ring === undefined ? (opts.provider ?? keyProvider()) : undefined;
  const kms = provider instanceof TransitProvider ? provider.kms : undefined;
  const ring = opts.ring ?? (kms === undefined ? keyring() : undefined);
  const latest = kms === undefined ? 0 : await kms.latestVersion();
  const prefix = kms === undefined ? `v1:${ring!.current.id}:` : `${KMS_ENVELOPE_VERSION}:${latest}:`;
  const rewrapCache = new Map<string, { wrapped: string; version: number }>();
  const rotateOne = async (
    ctx: { table: string; column: string; rowId: string },
    v: string,
  ): Promise<Rotation> => {
    if (kms === undefined || provider === undefined) {
      const plain = decryptField(ctx, v, ring);
      return { next: encryptField(ctx, plain, ring), kind: "env" };
    }
    const p = parseEnvelope(v);
    if (p.version === KMS_ENVELOPE_VERSION) {
      let re = rewrapCache.get(p.wrapped!);
      if (re === undefined) {
        re = await kms.rewrap(p.wrapped!);
        rewrapCache.set(p.wrapped!, re);
      }
      return { next: withWrappedDek(p, re.wrapped, re.version), kind: "rewrap" };
    }
    const plain = decryptField(ctx, v, await provider.ringForRead([v]));
    return { next: encryptField(ctx, plain, await provider.ringForWrite()), kind: "reencrypt" };
  };
  const out: RotateReport[] = [];
  for (const c of ENCRYPTED_COLUMNS) {
    let rotated = 0;
    let rewrapped = 0;
    let reencrypted = 0;
    let after: string | null = null;
    for (;;) {
      const page: number = await withTx(async (tx) => {
        // sql-interp-allow: bảng/cột từ ENCRYPTED_COLUMNS (hằng); tiền tố, khoá phân trang, cỡ lô qua tham số.
        const { rows } = await tx.query<Row>(
          `SELECT id::text AS id, ${c.enc} AS v FROM ${c.table}
            WHERE ${c.enc} IS NOT NULL AND NOT starts_with(${c.enc}, $1) AND ($2::uuid IS NULL OR id > $2::uuid)
            ORDER BY id LIMIT $3 FOR UPDATE SKIP LOCKED`,
          [prefix, after, size],
        );
        for (const r of rows) {
          const ctx = { table: c.table, column: c.enc, rowId: r.id };
          const { next, kind } = await rotateOne(ctx, r.v as string);
          // sql-interp-allow: bảng/cột từ ENCRYPTED_COLUMNS (hằng).
          const u = await tx.query(`UPDATE ${c.table} SET ${c.enc} = $3 WHERE id = $1 AND ${c.enc} = $2`, [
            r.id,
            r.v,
            next,
          ]);
          const n = u.rowCount ?? 0;
          rotated += n;
          if (kind === "rewrap") rewrapped += n;
          if (kind === "reencrypt") reencrypted += n;
        }
        after = rows.at(-1)?.id ?? after;
        return rows.length;
      }, pool);
      if (page < size) break;
    }
    out.push({ target: label(c), rotated, stale: await staleCount(pool, c, prefix), rewrapped, reencrypted });
  }
  return out;
}

export interface FileRotateReport {
  rewrapped: number;
  encryptedLegacy: number;
  alreadyCurrent: number;
  /** Có trong danh sách nhưng bị xoá trước khi xoay xong (ứng dụng xoá song song) — không phải lỗi. */
  vanished: number;
}

const STORAGE_NAME = /^[0-9a-f]{40}$/;
const HEAD_BYTES = FILE_HEAD_MAX_BYTES;
const isMissing = (err: unknown): boolean => (err as { code?: string }).code === "ENOENT";

/** Khoá lưu của mọi tệp trong kho đĩa (`xx/<40 hex>`), bỏ qua tệp tạm/lạ. Thư mục gốc chưa có → rỗng. */
async function* storedKeys(root: string): AsyncGenerator<string> {
  let dirs: string[];
  try {
    dirs = (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (err) {
    if (isMissing(err)) return;
    throw err;
  }
  for (const d of dirs) {
    if (!/^[0-9a-f]{2}$/.test(d)) continue;
    for (const name of await readdir(path.join(root, d))) if (STORAGE_NAME.test(name)) yield `${d}/${name}`;
  }
}

async function replaceFile(file: string, build: () => Readable): Promise<void> {
  const tmp = `${file}.rot-${process.pid}`;
  try {
    await pipeline(build(), createWriteStream(/* turbopackIgnore: true */ tmp, { mode: 0o600, flags: "wx" }));
    // Tệp gốc bị xoá trong lúc ghi bản mới → đừng tạo lại nó. Khe hở còn lại giữa hai lệnh do bên gọi bịt bằng cách áp lại
    // `files.blob_delete` sau khi xoay (withBlobDeletesReapplied).
    await stat(file);
    await rename(tmp, file);
  } catch (err) {
    try {
      await unlink(tmp);
    } catch (e) {
      if ((e as { code?: string }).code !== "ENOENT") throw e;
    }
    throw err;
  }
}

/**
 * Tệp tải lên: bọc lại khoá tệp bằng khoá hiện hành (chỉ đổi đầu tệp, nội dung giữ nguyên); tệp cũ chưa mã hoá thì mã hoá luôn
 * (`encryptLegacy`). Ghi qua tệp tạm + rename (không để tệp dở dang). Idempotent. Tệp bị xoá song song → đếm `vanished`, chạy tiếp;
 * gọi trong `withBlobDeletesReapplied` (lib/files/object-admin.ts) để blob xoá theo quyền chủ thể không sống lại.
 */
export async function rotateFiles(
  root: string,
  opts: { ring?: Keyring; encryptLegacy?: boolean } = {},
): Promise<FileRotateReport> {
  const ring = opts.ring ?? (await keyProvider().ringForWrite());
  const target = ring.kms === undefined ? undefined : await ring.kms.latestVersion();
  const rep: FileRotateReport = { rewrapped: 0, encryptedLegacy: 0, alreadyCurrent: 0, vanished: 0 };
  for await (const key of storedKeys(root)) {
    try {
      const done = await rotateFile(path.join(root, key), key, ring, target, opts.encryptLegacy !== false);
      if (done !== null) rep[done] += 1;
    } catch (err) {
      if (!isMissing(err)) throw err;
      rep.vanished += 1;
    }
  }
  return rep;
}

/** Xoay một tệp; null = tệp cũ bản rõ được để nguyên. Tệp không còn → ném ENOENT. */
async function rotateFile(
  file: string,
  key: string,
  ring: Keyring,
  target: number | undefined,
  encryptLegacy: boolean,
): Promise<"rewrapped" | "encryptedLegacy" | "alreadyCurrent" | null> {
  const fh = await open(file, "r");
  let head: Buffer;
  try {
    head = Buffer.alloc(Math.min(HEAD_BYTES, (await fh.stat()).size));
    await fh.read(head, 0, head.length, 0);
  } finally {
    await fh.close();
  }
  if (!isEncryptedFile(head)) {
    if (!encryptLegacy) return null;
    await replaceFile(file, () =>
      Readable.from(encryptFileStream(createReadStream(file), { storageKey: key }, ring)),
    );
    return "encryptedLegacy";
  }
  const re =
    ring.kms === undefined
      ? rewrapHeader(head, { storageKey: key }, ring)
      : await rewrapHeaderAsync(head, { storageKey: key }, ring, target);
  if (!re.changed) return "alreadyCurrent";
  await replaceFile(file, () =>
    Readable.from(
      (async function* () {
        yield re.header;
        yield* createReadStream(file, { start: re.oldLength });
      })(),
    ),
  );
  return "rewrapped";
}

/**
 * Kho đối tượng tối thiểu cho xoay khoá (cùng hình với `ObjectInventory` ở lib/files/storage.ts — khai lại theo cấu trúc để
 * lib/crypto không import ngược lib/files, nơi đã import lib/crypto/file.ts).
 */
export interface RotatableObjects {
  listKeys(): AsyncIterable<string>;
  getObject(key: string): Promise<Buffer | null>;
  putObject(key: string, body: Buffer): Promise<void>;
}

export interface ObjectRotateReport {
  rewrapped: number;
  alreadyCurrent: number;
  /** Có trong danh sách nhưng đã bị xoá trước lúc đọc (ứng dụng xoá song song) — không phải lỗi. */
  vanished: number;
  /** Đối tượng KHÔNG phải của ứng dụng (khoá sai dạng hoặc thiếu đầu mã hoá) — không đụng tới; bên gọi phải báo lỗi. */
  foreign: string[];
}

/** Cùng dạng `STORAGE_KEY_RE` (lib/files/storage.ts). */
const OBJECT_KEY_RE = /^[0-9a-f]{2}\/[0-9a-f]{40}$/;

/**
 * Xoay khoá tệp trên kho ĐỐI TƯỢNG (FILE_STORAGE=s3, T-126) — cùng cách `rotateFiles` làm với đĩa: đọc đầu, mở DEK bằng khoá cũ
 * (bất kỳ khoá nào trong bộ khoá / KMS), bọc lại bằng khoá hiện hành, ghi ĐÈ cả đối tượng = đầu mới + phần thân bản mã giữ nguyên
 * (không giải mã nội dung). Một PUT là nguyên tử với S3 (đọc thấy bản cũ hoặc bản mới, không có bản dở) → lỗi giữa chừng để lại
 * mỗi đối tượng ở trạng thái cũ HOẶC mới, cả hai đều đọc được khi khoá cũ còn trong cấu hình; chạy lại thì đối tượng đã xoay rơi vào
 * `alreadyCurrent` (idempotent). Kho đối tượng không có "tệp cũ bản rõ" (objectStorage từ chối) → đối tượng thiếu đầu mã hoá là
 * đối tượng LẠ: không sửa, trả trong `foreign` để người vận hành xử lý (không âm thầm bỏ qua).
 */
export async function rotateObjects(
  store: RotatableObjects,
  opts: { ring?: Keyring } = {},
): Promise<ObjectRotateReport> {
  const ring = opts.ring ?? (await keyProvider().ringForWrite());
  const target = ring.kms === undefined ? undefined : await ring.kms.latestVersion();
  const rep: ObjectRotateReport = { rewrapped: 0, alreadyCurrent: 0, vanished: 0, foreign: [] };
  for await (const key of store.listKeys()) {
    if (!OBJECT_KEY_RE.test(key)) {
      rep.foreign.push(key);
      continue;
    }
    const body = await store.getObject(key);
    if (body === null) {
      rep.vanished += 1;
      continue;
    }
    const head = body.subarray(0, Math.min(HEAD_BYTES, body.length));
    if (!isEncryptedFile(head)) {
      rep.foreign.push(key);
      continue;
    }
    const re =
      ring.kms === undefined
        ? rewrapHeader(head, { storageKey: key }, ring)
        : await rewrapHeaderAsync(head, { storageKey: key }, ring, target);
    if (!re.changed) {
      rep.alreadyCurrent += 1;
      continue;
    }
    await store.putObject(key, Buffer.concat([re.header, body.subarray(re.oldLength)]));
    rep.rewrapped += 1;
  }
  return rep;
}

/** Đọc thử một tệp (giải mã/đọc rõ). false = tệp rỗng (không tính). Hỏng → ném. */
async function readableFile(root: string, key: string, ring?: Keyring): Promise<boolean> {
  const file = path.join(root, key);
  // Mở trước rồi hỏi kích thước trên chính tay cầm (không stat-rồi-mở: tránh đua tệp đổi giữa hai bước).
  const fh = await open(file, "r");
  const head = Buffer.alloc(FILE_MAGIC.length);
  let bytesRead: number;
  let size: number;
  try {
    size = (await fh.stat()).size;
    ({ bytesRead } = await fh.read(head, 0, head.length, 0));
  } finally {
    await fh.close();
  }
  if (size === 0) return false;
  if (isEncryptedFile(head.subarray(0, bytesRead)))
    await collect(decryptFileStream(createReadStream(file), { storageKey: key }, ring));
  return true;
}

/**
 * Đọc thử MỌI tệp của kho đĩa sau xoay khoá, gom các tệp không đọc được (nêu khoá lưu, không nội dung) thay vì dừng ở tệp đầu —
 * cùng vai trò với `verifyObjectStore` của kho đối tượng. Tệp bị xoá song song thì bỏ qua.
 */
export async function verifyFileStore(
  root: string,
  ring?: Keyring,
): Promise<{ readable: number; problems: string[] }> {
  const rep = { readable: 0, problems: [] as string[] };
  for await (const key of storedKeys(root)) {
    try {
      if (await readableFile(root, key, ring)) rep.readable += 1;
    } catch (err) {
      if (isMissing(err)) continue;
      rep.problems.push(`${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return rep;
}

/** Như `verifyFileStore` nhưng tệp không đọc được → ném. Trả số tệp. */
export async function verifyFiles(root: string, ring?: Keyring): Promise<number> {
  const { readable, problems } = await verifyFileStore(root, ring);
  if (problems.length > 0) throw new Error(`${problems.length} tệp không đọc được: ${problems[0]}`);
  return readable;
}
