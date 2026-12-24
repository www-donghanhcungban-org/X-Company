// 0056 và 0057 chạy trên dữ liệu có sẵn (SPEC-attendance S-AT-75, S-AT-76): ngày công của đơn sửa công đã gửi và người huỷ của đơn nghỉ đã huỷ trước bản này.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { businessDateOf } from "../../lib/attendance/period.ts";
import { appendAudit } from "../../lib/audit/index.ts";
import { setPool, withTx } from "../../lib/db/index.ts";
import { MIGRATIONS_DIR, runMigrations } from "../../lib/db/migrate.ts";
import { emptyDb } from "../helpers/db.ts";
import { seedCompany, seedUser, setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();
type Kind = "in" | "out" | "break_start" | "break_end";

const NEW = ["0056_approval_followup.sql", "0057_adjustment_scope_date.sql"];

/** Thư mục tạm chỉ có các migration trước 0056; người gọi xoá. */
function before0056(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "xc-mig-"));
  for (const f of readdirSync(MIGRATIONS_DIR).filter((x) => x.endsWith(".sql") && x < "0056"))
    copyFileSync(path.join(MIGRATIONS_DIR, f), path.join(dir, f));
  return dir;
}

// Migration chạy lúc ứng dụng bản trước còn phục vụ. Ứng dụng khoá hai bảng theo CẢ HAI chiều nên một giao dịch migration giữ cả hai bảng thì
// chiều nào cũng có thể khoá chéo: mỗi bảng phải ở một tệp (một giao dịch) riêng.
describe("0056, 0057 không khoá chéo với giao dịch của ứng dụng đang chạy", () => {
  for (const [name, first, second] of [
    ["khoá kỳ, tính ngoại lệ: đọc đơn nghỉ rồi đơn sửa công", "leave_request", "attendance_adjustment"],
    [
      "duyệt sửa công ở kỳ đã khoá: giữ đơn sửa công rồi đọc đơn nghỉ",
      "attendance_adjustment",
      "leave_request",
    ],
    ["gửi đơn làm thêm: đếm đơn sửa công rồi ghi đơn làm thêm", "attendance_adjustment", "ot_request"],
  ] as const)
    test(name, async () => {
      const db = await emptyDb();
      const dir = before0056();
      try {
        await runMigrations(db.pool, dir);
        const app = await db.pool.connect();
        try {
          await app.query("BEGIN");
          await app.query(`LOCK TABLE ${first} IN ROW SHARE MODE`); // như SELECT … FOR UPDATE
          const applied = runMigrations(db.pool).then(
            (names) => names,
            (e: unknown) => e,
          );
          let waiting = 0;
          for (let i = 0; i < 200 && waiting === 0; i++) {
            await new Promise((r) => setTimeout(r, 20));
            waiting = (
              await app.query(
                "SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND relation = $1::regclass",
                [first],
              )
            ).rows[0].n;
          }
          assert.equal(waiting, 1, `migration đang chờ khoá ${first}`);
          const mode = second === "ot_request" ? "ROW EXCLUSIVE" : "ACCESS SHARE";
          await app.query(`LOCK TABLE ${second} IN ${mode} MODE`);
          await app.query("COMMIT");
          assert.deepEqual(await applied, NEW);
        } finally {
          app.release();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
        await db.close();
      }
    });
});

describe("migration 0056, 0057 trên dữ liệu cũ", () => {
  let db: Awaited<ReturnType<typeof emptyDb>>;
  let dir: string;
  let companyId: string;
  let me: { userId: string; employeeId: string };
  let hr: string;
  let boss: string;
  const q = async (sql: string, p: unknown[] = []) => (await db.pool.query(sql, p)).rows;
  const leaves = new Map<string, string>();

  before(async () => {
    db = await emptyDb();
    dir = before0056();
    await runMigrations(db.pool, dir);
    setPool(db.pool);
    ({ companyId } = await seedCompany());
    const u = await seedUser(companyId);
    me = { userId: u.userId, employeeId: u.employeeId! };
    hr = (await seedUser(companyId)).userId;
    boss = (await seedUser(companyId)).userId;

    const shift = async (code: string, start: string, end: string, late: number) =>
      (
        await q(
          "INSERT INTO shift_template (company_id, code, name, start_time, end_time, late_grace_minutes) VALUES ($1, $2, $2, $3, $4, $5) RETURNING id",
          [companyId, code, start, end, late],
        )
      )[0].id as string;
    const night = await shift("DEM", "22:00", "06:00", 240);
    const day = await shift("NGAY", "08:00", "17:00", 240);
    const assign = async (date: string, id: string) =>
      (
        await q(
          "INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id) VALUES ($1, $2, $3, $4) RETURNING id",
          [companyId, me.employeeId, date, id],
        )
      )[0].id as string;
    const nightId = await assign("2026-07-01", night);
    await assign("2026-07-10", day);
    await assign("2026-07-10", night);
    await assign("2026-07-11", day);
    // Ca sáng nối ngay sau ca đêm.
    await assign("2026-07-15", night);
    await assign("2026-07-16", await shift("SANG", "06:00", "14:00", 240));
    const event = async (kind: Kind, at: string, assignmentId: string | null) =>
      (
        await q(
          `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time, source, device, status, shift_assignment_id)
           VALUES ($1, $2, gen_random_uuid()::text, 'x', $3, $4, 'gps', 'd', 'accepted', $5) RETURNING id`,
          [companyId, me.employeeId, kind, at, assignmentId],
        )
      )[0].id as string;
    const add = (kind: Kind, at: string) =>
      q(
        `INSERT INTO attendance_adjustment (company_id, employee_id, action, new_kind, new_at, reason, after, created_by_user_id)
         VALUES ($1, $2, 'add_event', $3, $4, 'x', '{}', $5)`,
        [companyId, me.employeeId, kind, at, me.userId],
      );
    const drop = (eventId: string) =>
      q(
        `INSERT INTO attendance_adjustment (company_id, employee_id, action, target_event_id, reason, after, created_by_user_id)
         VALUES ($1, $2, 'void_event', $3, 'x', '{}', $4)`,
        [companyId, me.employeeId, eventId, me.userId],
      );
    await add("out", "2026-07-02T06:05:00+07:00"); // ra ca đêm sáng hôm sau
    await add("in", "2026-07-01T21:30:00+07:00"); // vào sớm, trong khoảng được phép
    await add("break_start", "2026-07-02T01:00:00+07:00"); // nghỉ giữa ca đêm, sau nửa đêm
    await add("out", "2026-07-02T10:01:00+07:00"); // quá khoảng ra muộn: không thuộc ca nào
    await add("out", "2026-07-11T06:10:00+07:00"); // ca đêm 10/7, dù ngày 11 có ca ngày
    await add("in", "2026-07-11T07:40:00+07:00"); // vào ca ngày 11, còn trong khoảng ra muộn của ca đêm
    await add("in", "2026-07-20T08:00:00+07:00"); // ngày không giao ca
    for (const [kind, time] of [
      ["out", "06:20"], // ra muộn của ca đêm
      ["out", "06:30"], // đúng 30 phút: vẫn là ca đêm
      ["out", "06:31"], // quá 30 phút: đã sang ca sáng
      ["out", "07:30"],
      ["out", "09:30"],
      ["break_start", "06:30"],
      ["break_end", "05:50"],
      ["in", "05:50"],
    ] as const)
      await add(kind, `2026-07-16T${time}:00+07:00`);
    await drop(await event("out", "2026-07-02T06:01:00+07:00", nightId));
    await drop(await event("out", "2026-07-02T06:02:00+07:00", null)); // lần chấm chưa gắn ca

    // Đơn nghỉ đã huỷ sau khi duyệt và đơn tự huỷ lúc còn chờ, ghi bởi bản trước.
    const type = (
      await q("INSERT INTO leave_type (company_id, code, name) VALUES ($1, 'KL', 'KL') RETURNING id", [
        companyId,
      ])
    )[0].id;
    for (const [name, status, decided] of [
      ["duyệt rồi huỷ", "cancelled", true],
      ["tự huỷ", "cancelled", false],
      ["đã duyệt", "approved", true],
    ] as const)
      leaves.set(
        name,
        (
          await q(
            `INSERT INTO leave_request (company_id, employee_id, leave_type_id, start_at, end_at, minutes, created_by_user_id, status, decided_by_user_id, decided_at)
             VALUES ($1, $2, $3, '2026-07-06T01:00Z', '2026-07-06T05:00Z', 240, $4, $5, $6, $7) RETURNING id`,
            [
              companyId,
              me.employeeId,
              type,
              me.userId,
              status,
              decided ? hr : null,
              decided ? "2026-07-01T00:00Z" : null,
            ],
          )
        )[0].id,
      );
    await withTx(async (tx) => {
      const log = (action: string, name: string, actorUserId: string) =>
        appendAudit(tx, {
          actorUserId,
          companyId,
          action,
          objectType: "leave_request",
          objectId: leaves.get(name)!,
          reason: "x",
          requestId: null,
        });
      await log("leave.cancel", "duyệt rồi huỷ", boss);
      await log("leave.cancel_own", "tự huỷ", me.userId);
    });
    assert.deepEqual(await runMigrations(db.pool), NEW);
  });
  after(async () => {
    setPool(undefined);
    rmSync(dir, { recursive: true, force: true });
    await db.close();
  });

  test("ngày công của đơn sửa công cũ = ngày mã đang tính cho đơn mới, kể cả ca đêm và ca liền kề", async () => {
    const rows = await q(
      `SELECT a.scope_date, COALESCE(a.new_at, v.device_time) AS at, COALESCE(a.new_kind, v.kind) AS kind, a.target_event_id, v.device
         FROM attendance_adjustment a LEFT JOIN attendance_event v ON v.id = a.target_event_id ORDER BY a.created_at, a.id`,
    );
    assert.equal(rows.length, 17);
    const got: string[] = [];
    const want: string[] = [];
    for (const r of rows) {
      const at = `${r.kind} ${(r.at as Date).toISOString()}`;
      got.push(`${at} → ${r.scope_date}`);
      const mark = r.target_event_id !== null ? { eventId: r.target_event_id, device: r.device } : {};
      want.push(`${at} → ${await businessDateOf(db.pool, companyId, me.employeeId, r.at, r.kind, mark)}`);
    }
    assert.deepEqual(got, want);
    assert.ok(got.includes("out 2026-07-01T23:05:00.000Z → 2026-07-01"), "ra 06:05 thuộc ca đêm hôm trước");
  });

  test("đơn nghỉ duyệt rồi huỷ: người và lúc huỷ lấy từ nhật ký; đơn tự huỷ và đơn đã duyệt để trống", async () => {
    const row = async (name: string) =>
      (
        await q("SELECT cancelled_by_user_id AS by, cancelled_at AS at FROM leave_request WHERE id = $1", [
          leaves.get(name),
        ])
      )[0];
    const [log] = await q("SELECT occurred_at FROM audit_event WHERE action = 'leave.cancel'");
    assert.deepEqual(await row("duyệt rồi huỷ"), { by: boss, at: log.occurred_at });
    for (const name of ["tự huỷ", "đã duyệt"]) assert.deepEqual(await row(name), { by: null, at: null });
  });
});
