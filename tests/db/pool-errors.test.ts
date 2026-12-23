import assert from "node:assert/strict";
import net, { type AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { getPool, guardIdleErrors, withTx } from "../../lib/db/index.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";

// Hồi quy: kết nối nhàn rỗi bị máy chủ ngắt ("terminating connection due to administrator command") từng làm test
// dashboard flake bằng uncaughtException; ở production là tiến trình chết khi DB khởi động lại/failover.
describe("pool chịu được kết nối nhàn rỗi bị ngắt (ARC-RES)", () => {
  let db: TestDb;
  before(async () => {
    db = await freshDb();
  });
  after(async () => {
    await db.close();
  });

  test("ngắt mọi kết nối nhàn rỗi của pool ứng dụng → không uncaughtException; truy vấn kế tiếp mở kết nối mới", async () => {
    const pool = getPool();
    assert.equal(pool.listenerCount("error") > 0, true, "pool ứng dụng phải có listener error");
    const pid = (await pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    let uncaught: unknown = null;
    const onUncaught = (e: unknown) => {
      uncaught = e;
    };
    process.on("uncaughtException", onUncaught);
    try {
      const killed = await db.admin.query<{ ok: boolean }>("SELECT pg_terminate_backend($1) AS ok", [pid]);
      assert.equal(killed.rows[0]!.ok, true);
      await new Promise((r) => setTimeout(r, 200)); // để sự kiện lỗi của kết nối nhàn rỗi tới
      assert.equal(uncaught, null);
      const r = await pool.query<{ n: number }>("SELECT 1 AS n");
      assert.equal(r.rows[0]!.n, 1);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });

  test("pool admin của test cũng có listener error", () => {
    assert.ok(db.admin.listenerCount("error") > 0);
  });

  test("kết nối treo (mạng rơi gói im lặng): withTx huỷ kết nối, lượt sau chạy trên kết nối mới, không commit nhầm hàng cũ", async () => {
    await db.admin.query("CREATE TABLE probe_hang (n int)");
    await db.admin.query("GRANT ALL ON probe_hang TO xc_app_rw");
    const target = new URL(String(db.app.options.connectionString));
    // Proxy TCP: kết nối thứ nhất treo được theo lệnh (không RST/FIN), kết nối sau chạy bình thường.
    const inbound: net.Socket[] = [];
    const resume: (() => void)[] = [];
    const proxy = net.createServer((c) => {
      const up = net.connect(Number(target.port), target.hostname);
      inbound.push(c);
      resume.push(() => c.pipe(up));
      c.pipe(up);
      up.pipe(c);
      const drop = () => {
        c.destroy();
        up.destroy();
      };
      for (const s of [c, up]) s.on("error", drop).on("close", drop);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const viaProxy = new URL(target);
    viaProxy.hostname = "127.0.0.1";
    viaProxy.port = String((proxy.address() as AddressInfo).port);
    const pool = guardIdleErrors(
      new pg.Pool({ connectionString: viaProxy.toString(), max: 3, query_timeout: 1_000 }),
      "proxy",
    );
    try {
      await assert.rejects(
        withTx(async (tx) => {
          await tx.query("INSERT INTO probe_hang VALUES (1)");
          inbound[0]!.unpipe(); // từ đây gói tin tới máy chủ bị giữ lại
          inbound[0]!.pause();
          await tx.query("SELECT 1");
        }, pool),
        /Query read timeout/,
      );
      await withTx((tx) => tx.query("INSERT INTO probe_hang VALUES (2)"), pool);
      assert.equal(inbound.length, 2, "phải mở kết nối mới thay vì dùng lại kết nối treo");
      resume[0]!(); // mạng nối lại
      await withTx((tx) => tx.query("INSERT INTO probe_hang VALUES (3)"), pool);
      const { rows } = await db.admin.query<{ n: number }>("SELECT n FROM probe_hang ORDER BY n");
      assert.deepEqual(
        rows.map((r) => r.n),
        [2, 3],
      );
    } finally {
      for (const c of inbound) c.destroy();
      await pool.end();
      await new Promise((r) => proxy.close(r));
    }
  });

  test("lỗi nghiệp vụ thường: ROLLBACK xong kết nối được dùng lại (không huỷ oan)", async () => {
    const pool = getPool();
    let pid = 0;
    await assert.rejects(
      withTx(async (tx) => {
        pid = (await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
        throw new Error("nghiệp vụ");
      }),
      /nghiệp vụ/,
    );
    const again = await withTx((tx) => tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"), pool);
    assert.equal(again.rows[0]!.pid, pid);
  });
});
