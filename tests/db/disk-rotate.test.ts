// Xoay khoá/backfill trên kho ĐĨA: tệp hỏng phải làm lệnh đỏ; blob xoá theo quyền chủ thể trong lúc xoay không được sống lại và
// không làm dừng lượt (kho S3: tests/db/reapply-blob-deletes.test.ts). Postgres + hệ tệp thật, CLI thật.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { collect, encryptFileStream } from "../../lib/crypto/file.ts";
import type { Keyring, KmsKeyOps } from "../../lib/crypto/index.ts";
import { rotateFiles, verifyFileStore } from "../../lib/crypto/rotate.ts";
import { dirObjects, withBlobDeletesReapplied } from "../../lib/files/object-admin.ts";
import { diskStorage } from "../../lib/files/storage.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();

describe("xoay khoá trên kho đĩa", () => {
  let db: TestDb;
  let root: string;
  const saved = process.env.DATA_ENCRYPTION_KEYS;
  const keys = `k1:${randomBytes(32).toString("base64")}`;
  before(async () => {
    process.env.DATA_ENCRYPTION_KEYS = keys;
    db = await freshDb();
  });
  after(async () => {
    if (saved === undefined) delete process.env.DATA_ENCRYPTION_KEYS;
    else process.env.DATA_ENCRYPTION_KEYS = saved;
    await db.close();
  });
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "xc-disk-rotate-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const run = (script: "crypto-rotate" | "crypto-backfill", dir = root) => {
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${db.name}`;
    return spawnSync("npx", ["--no-install", "tsx", `scripts/${script}.ts`], {
      env: {
        ...process.env,
        DATABASE_URL: url.toString(),
        FILE_STORAGE: "disk",
        FILE_STORAGE_DIR: dir,
        DATA_ENCRYPTION_KEYS: keys,
      },
      encoding: "utf8",
    });
  };
  const queueDelete = (key: string, status: "done" | "pending") =>
    db.admin.query(
      `INSERT INTO outbox_event (topic, payload, status, processed_at)
       VALUES ('files.blob_delete', $1, $2, CASE WHEN $2 = 'done' THEN now() END)`,
      [JSON.stringify({ storageKey: key }), status],
    );
  const put = (key: string, data: Buffer | string) => {
    mkdirSync(path.join(root, key.slice(0, 2)), { recursive: true });
    writeFileSync(path.join(root, key), data);
  };
  /** Bộ khoá KMS giả: `onWrap`/`onRewrap` chen việc của worker vào đúng lúc đang chờ KMS. */
  const kmsRing = (over: Partial<KmsKeyOps>): Keyring => {
    const key = randomBytes(32);
    return {
      current: { id: "kms", key },
      byId: new Map([["kms", key]]),
      kms: {
        wrap: () => Promise.resolve({ wrapped: "vault:v1:x", version: 1 }),
        unwrap: () => Promise.resolve(key),
        rewrap: () => Promise.resolve({ wrapped: "vault:v2:x", version: 2 }),
        latestVersion: () => Promise.resolve(2),
        ...over,
      },
    };
  };

  test("CLI crypto:rotate: một tệp hỏng → exit 1, nêu khoá tệp, vẫn kiểm các tệp còn lại; thư mục chưa có → exit 0", async () => {
    const st = diskStorage(root);
    const good = await st.put(Buffer.from("tệp tốt"));
    const bad = await st.put(Buffer.from("tệp sẽ bị lật một byte"));
    const raw = readFileSync(path.join(root, bad));
    raw[raw.length - 3] = raw[raw.length - 3]! ^ 0x01;
    writeFileSync(path.join(root, bad), raw);
    writeFileSync(path.join(root, ".gitkeep"), ""); // tệp lạ ở gốc không phải lỗi
    const r = run("crypto-rotate");
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /đọc kiểm được 1/);
    assert.ok(r.stderr.includes(bad), r.stderr);
    assert.equal(r.stderr.includes(good), false);
    const none = run("crypto-rotate", path.join(root, "chua-co"));
    assert.equal(none.status, 0, none.stderr);
    assert.deepEqual(await verifyFileStore(path.join(root, "chua-co")), { readable: 0, problems: [] });
  });

  for (const script of ["crypto-rotate", "crypto-backfill"] as const)
    test(`CLI ${script}: áp lại lệnh xoá blob theo yêu cầu chủ thể trên kho đĩa`, async () => {
      const st = diskStorage(root);
      const erased = await st.put(Buffer.from("CV của chủ thể"));
      const kept = await st.put(Buffer.from("tệp khác"));
      await queueDelete(erased, "pending");
      const r = run(script);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /áp lại 1 lệnh xoá blob/);
      assert.equal(existsSync(path.join(root, erased)), false);
      assert.equal(existsSync(path.join(root, kept)), true);
      await db.admin.query("DELETE FROM outbox_event");
    });

  test("worker xoá tệp trong lúc đang mã hoá lại → rename tạo lại tệp, bước áp lại xoá nó; lượt xoay lỗi vẫn áp lại", async () => {
    const key = `aa/${"1".repeat(40)}`;
    const eraseNow = async () => {
      await queueDelete(key, "done");
      await diskStorage(root).remove(key);
    };
    put(key, "bản rõ cũ");
    const ring = kmsRing({
      wrap: async () => {
        await eraseNow();
        return { wrapped: "vault:v2:x", version: 2 };
      },
    });
    let recreated = false;
    const r = await withBlobDeletesReapplied(db.admin, dirObjects(root), async () => {
      const rep = await rotateFiles(root, { ring });
      recreated = existsSync(path.join(root, key));
      return rep;
    });
    // Tuỳ lúc tệp nguồn được mở, tệp bị tạo lại hoặc được tính là đã biến mất; kết quả cuối phải như nhau.
    assert.equal(r.result.encryptedLegacy + r.result.vanished, 1);
    assert.equal(recreated, r.result.encryptedLegacy === 1);
    assert.equal(r.redeleted, 1);
    assert.equal(existsSync(path.join(root, key)), false, "blob xoá theo quyền chủ thể không được sống lại");

    await assert.rejects(
      withBlobDeletesReapplied(db.admin, dirObjects(root), async () => {
        await eraseNow();
        put(key, "bị tạo lại");
        throw new Error("KMS sập giữa chừng");
      }),
      /KMS sập giữa chừng/,
    );
    assert.equal(existsSync(path.join(root, key)), false);
    await db.admin.query("DELETE FROM outbox_event");
  });

  test("tệp biến mất giữa chừng (trước khi mở và sau khi đọc đầu tệp) → đếm vanished, các tệp sau vẫn được xoay", async () => {
    const gone = [`aa/${"2".repeat(40)}`, `aa/${"3".repeat(40)}`];
    const stays = `bb/${"4".repeat(40)}`;
    const old = kmsRing({ wrap: () => Promise.resolve({ wrapped: "vault:v1:gone", version: 1 }) });
    for (const k of gone) put(k, await collect(encryptFileStream([Buffer.from(k)], { storageKey: k }, old)));
    const oldStays = kmsRing({ wrap: () => Promise.resolve({ wrapped: "vault:v1:stays", version: 1 }) });
    put(stays, await collect(encryptFileStream([Buffer.from("còn")], { storageKey: stays }, oldStays)));
    const ring = kmsRing({
      rewrap: async (w) => {
        if (w.endsWith("gone")) for (const k of gone) await diskStorage(root).remove(k);
        return { wrapped: "vault:v2:moi", version: 2 };
      },
    });
    const rep = await rotateFiles(root, { ring });
    assert.deepEqual([rep.vanished, rep.rewrapped], [2, 1]);
    for (const k of gone) assert.equal(existsSync(path.join(root, k)), false);
    assert.ok(readFileSync(path.join(root, stays)).includes("vault:v2:moi"));
  });
});
