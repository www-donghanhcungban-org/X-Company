// AUD-DATA-012: xoay khoá S3 không được làm sống lại blob đã bị xoá theo yêu cầu chủ thể (xoá chen giữa GET và PUT).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { rotateObjects } from "../../lib/crypto/rotate.ts";
import { reapplyBlobDeletes } from "../../lib/files/object-admin.ts";
import { objectStorage, type ObjectInventory } from "../../lib/files/storage.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();

const memStore = (mem: Map<string, Buffer>, onGet?: (k: string) => Promise<void>): ObjectInventory => ({
  async putObject(k, b) {
    mem.set(k, Buffer.from(b));
  },
  async getObject(k) {
    const b = mem.get(k) ?? null;
    if (onGet) await onGet(k);
    return b;
  },
  async deleteObject(k) {
    mem.delete(k);
  },
  async *listKeys() {
    yield* [...mem.keys()].sort();
  },
});

describe("reapplyBlobDeletes (AUD-DATA-012)", () => {
  let db: TestDb;
  const saved = process.env.DATA_ENCRYPTION_KEYS;
  const K1 = randomBytes(32).toString("base64");
  const K2 = randomBytes(32).toString("base64");
  before(async () => {
    db = await freshDb();
  });
  after(async () => {
    if (saved === undefined) delete process.env.DATA_ENCRYPTION_KEYS;
    else process.env.DATA_ENCRYPTION_KEYS = saved;
    await db.close();
  });
  const queue = (key: string, status = "done") =>
    db.admin.query(
      `INSERT INTO outbox_event (topic, payload, status, processed_at)
       VALUES ('files.blob_delete', $1, $2, CASE WHEN $2 = 'done' THEN now() END)`,
      [JSON.stringify({ storageKey: key }), status],
    );

  test("worker xoá giữa GET và PUT của xoay khoá → blob bị tạo lại; reapply xoá lại", async () => {
    process.env.DATA_ENCRYPTION_KEYS = `k1:${K1}`;
    const mem = new Map<string, Buffer>();
    const base = memStore(mem);
    const key = await objectStorage(base).put(Buffer.from("CV của chủ thể đã yêu cầu xoá"));
    process.env.DATA_ENCRYPTION_KEYS = `k2:${K2},k1:${K1}`;
    let fired = false;
    const racing = memStore(mem, async (k) => {
      if (fired) return;
      fired = true;
      await queue(k); // worker: sự kiện xử lý xong…
      await objectStorage(base).remove(k); // …và blob bị xoá đúng lúc xoay đang giữ bản đã đọc
    });
    const rep = await rotateObjects(racing);
    assert.equal(rep.rewrapped, 1);
    assert.equal(mem.has(key), true, "tiền đề: PUT của xoay khoá đã tạo lại blob");
    assert.equal(await reapplyBlobDeletes(db.admin, base), 1);
    assert.equal(mem.has(key), false, "blob bị xoá theo quyền chủ thể không được sống lại");
  });

  test("áp lại cả sự kiện done từ trước (processed_at là giờ worker, không làm mốc được) lẫn chưa done; khoá sai dạng bị bỏ qua; blob khác giữ nguyên", async () => {
    const mem = new Map<string, Buffer>();
    const base = memStore(mem);
    const old = `aa/${"1".repeat(40)}`;
    const pending = `bb/${"2".repeat(40)}`;
    await db.admin.query("DELETE FROM outbox_event WHERE topic = 'files.blob_delete'");
    await queue(old);
    await db.admin.query(
      "UPDATE outbox_event SET created_at = now() - interval '2 days', processed_at = now() - interval '2 days'",
    );
    await queue(pending, "pending");
    await db.admin.query(
      "UPDATE outbox_event SET created_at = now() - interval '1 day' WHERE status = 'pending'",
    );
    await queue("../etc/passwd");
    const other = `cc/${"3".repeat(40)}`;
    for (const k of [old, pending, other]) mem.set(k, Buffer.from("x"));
    assert.equal(await reapplyBlobDeletes(db.admin, base), 2);
    assert.deepEqual([...mem.keys()], [other]);
  });
});
