// Bình luận trên đơn nghỉ, làm thêm, sửa công (SPEC-attendance S-AT-67): chỉ chủ đơn và người có `attendance.approve` trên chủ đơn.
// Route thật, Postgres thật.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { withTx } from "../../lib/db/index.ts";
import { requestCommentCounts } from "../../lib/files/index.ts";
import { getComments, postComment, postFile } from "../../lib/files/routes.ts";
import { eraseEmployeeFreeText, exportEmployeeRecords } from "../../lib/privacy/employee-records.ts";
import { attendanceWorld, expectError, type Session, type World } from "../helpers/attendance.ts";
import { setTestEnv, TEST_ORIGIN } from "../helpers/fixtures.ts";

setTestEnv();

const TYPES = ["leave_request", "ot_request", "attendance_adjustment"] as const;
type ObjectType = (typeof TYPES)[number];

describe("bình luận trên đơn", () => {
  let w: World;
  const ids = {} as Record<ObjectType, string>;

  const seed = async (s: Session): Promise<Record<ObjectType, string>> => {
    const one = async (sql: string, values: unknown[]): Promise<string> =>
      (await w.db.admin.query(sql, values)).rows[0].id;
    const type = await one(
      "INSERT INTO leave_type (company_id, code, name) VALUES ($1, $2, 'Phép') RETURNING id",
      [w.org.companyId, randomUUID().slice(0, 8)],
    );
    const base = [w.org.companyId, s.employeeId, s.userId];
    return {
      leave_request: await one(
        `INSERT INTO leave_request (company_id, employee_id, created_by_user_id, leave_type_id, start_at, end_at, minutes)
         VALUES ($1, $2, $3, $4, '2026-11-02T01:00Z', '2026-11-02T05:00Z', 240) RETURNING id`,
        [...base, type],
      ),
      ot_request: await one(
        `INSERT INTO ot_request (company_id, employee_id, created_by_user_id, business_date, minutes, reason)
         VALUES ($1, $2, $3, '2026-11-03', 60, 'gấp') RETURNING id`,
        base,
      ),
      attendance_adjustment: await one(
        `INSERT INTO attendance_adjustment (company_id, employee_id, created_by_user_id, action, new_kind, new_at, reason)
         VALUES ($1, $2, $3, 'add_event', 'in', '2026-11-04T01:00Z', 'quên') RETURNING id`,
        base,
      ),
    };
  };
  const write = (s: Session, type: ObjectType, id: string, body: string) =>
    w.post(postComment, "/comments", s, { object_type: type, object_id: id, body });
  const read = (s: Session, type: ObjectType, id: string) =>
    w.get(getComments, `/comments?object_type=${type}&object_id=${id}`, s);

  before(async () => {
    w = await attendanceWorld();
    Object.assign(ids, await seed(w.emp));
  });
  after(() => w.db.close());

  for (const type of TYPES)
    test(`S-AT-67 ${type}: chủ đơn, trưởng nhóm và HR đọc, viết được; thứ tự cũ trước`, async () => {
      for (const [s, body] of [
        [w.emp, "Em gửi thêm giờ"],
        [w.lead, "Đã xem"],
        [w.hr, "Nhân sự nhận"],
      ] as const)
        assert.equal((await write(s, type, ids[type], body)).status, 201);
      for (const s of [w.emp, w.lead, w.hr]) {
        const r = await read(s, type, ids[type]);
        assert.equal(r.status, 200);
        assert.deepEqual(
          r.body.items.map((c: { body: string }) => c.body),
          ["Em gửi thêm giờ", "Đã xem", "Nhân sự nhận"],
        );
      }
    });

  for (const type of TYPES)
    test(`S-AT-67 api1-bola GET /api/app/comments POST /api/app/comments — ${type}: đồng nghiệp, người ngoài phòng, công ty khác, đơn không có → 404`, async () => {
      for (const s of [w.colleague, w.outsider, w.hrOther]) {
        expectError(await read(s, type, ids[type]), 404, "NOT_FOUND");
        expectError(await write(s, type, ids[type], "xen vào"), 404, "NOT_FOUND");
      }
      expectError(await read(w.hr, type, randomUUID()), 404, "NOT_FOUND");
      expectError(await write(w.hr, type, randomUUID(), "x"), 404, "NOT_FOUND");
      const { rows } = await w.db.admin.query("SELECT 1 FROM comment WHERE body IN ('xen vào', 'x')");
      assert.equal(rows.length, 0);
    });

  test("S-AT-67: id đúng nhưng khai sai loại đơn → 404", async () => {
    expectError(await read(w.emp, "ot_request", ids.leave_request), 404, "NOT_FOUND");
  });

  test("S-AT-67 POST /api/app/files: đơn chỉ nhận bình luận, tải tệp → 422, không lưu gì", async () => {
    for (const type of TYPES) {
      const form = new FormData();
      form.set("object_type", type);
      form.set("object_id", ids[type]);
      form.set("file", new File(["%PDF-1.7\n%%EOF\n"], "a.pdf", { type: "application/pdf" }));
      const r = await postFile(
        new Request(`${TEST_ORIGIN}/api/app/files`, {
          method: "POST",
          headers: {
            origin: TEST_ORIGIN,
            cookie: w.emp.cookie,
            "x-csrf-token": w.emp.csrf,
            "idempotency-key": randomUUID(),
          },
          body: form,
        }),
      );
      expectError({ status: r.status, body: await r.json() }, 422, "VALIDATION");
    }
    assert.equal((await w.db.admin.query("SELECT 1 FROM file_object")).rowCount, 0);
  });

  test("S-AT-67: nội dung bình luận không vào log hay nhật ký kiểm toán", async () => {
    const secret = `riêng tư ${randomUUID()}`;
    let logged = "";
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      logged += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      assert.equal((await write(w.emp, "leave_request", ids.leave_request, secret)).status, 201);
      assert.equal((await write(w.colleague, "leave_request", ids.leave_request, secret)).status, 404);
    } finally {
      process.stdout.write = orig;
    }
    assert.ok(!logged.includes(secret), "lộ trong log");
    const { rows } = await w.db.admin.query(
      "SELECT row_to_json(a)::text AS line FROM audit_event a WHERE object_id = $1 AND action = 'comment.create'",
      [ids.leave_request],
    );
    assert.equal(rows.length, 4);
    assert.ok(rows.every((r: { line: string }) => !r.line.includes(secret)));
  });

  test("S-AT-67: số bình luận gom một lần; đơn không có bình luận thì vắng mặt; công ty khác không đếm được", async () => {
    const none = await seed(w.colleague);
    const refs = [ids.ot_request, none.ot_request];
    const n = await requestCommentCounts(w.db.app, w.org.companyId, refs);
    assert.deepEqual([...n], [[ids.ot_request, 3]]);
    assert.equal((await requestCommentCounts(w.db.app, w.other.companyId, refs)).size, 0);
    assert.equal((await requestCommentCounts(w.db.app, w.org.companyId, [])).size, 0);
  });

  test("S-AT-67: bản xuất của chủ đơn có bình luận người khác viết trên đơn, không kèm tên họ; hết hạn giữ thì xoá nội dung, đơn người khác giữ nguyên", async () => {
    const other = await seed(w.colleague);
    assert.equal((await write(w.lead, "ot_request", other.ot_request, "của người khác")).status, 201);
    const out = await exportEmployeeRecords(w.db.app, w.org.companyId, w.emp.employeeId);
    const about = out.request_comments as { object_type: string; body: string }[];
    assert.equal(about.length, 6);
    assert.ok(about.every((c) => ["Đã xem", "Nhân sự nhận"].includes(c.body)));
    assert.deepEqual(Object.keys(about[0]!).sort(), ["body", "created_at", "object_type"]);

    await withTx((tx) => eraseEmployeeFreeText(tx, [w.emp.employeeId], "đã xoá"));
    const bodies = async (id: string) =>
      (await w.db.admin.query("SELECT DISTINCT body FROM comment WHERE object_id = $1", [id])).rows.map(
        (r: { body: string }) => r.body,
      );
    for (const type of TYPES) assert.deepEqual(await bodies(ids[type]), ["đã xoá"]);
    assert.deepEqual(await bodies(other.ot_request), ["của người khác"]);
  });
});
