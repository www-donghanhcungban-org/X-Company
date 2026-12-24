// Nhập dữ liệu ban đầu từ CSV (Q03): chạy thử không ghi, lô lỗi không ghi, chạy lại không nhân đôi, báo lỗi không lộ dữ liệu cá nhân.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { verifyAuditChain } from "../../lib/audit/index.ts";
import type { ActorContext } from "../../lib/authz/index.ts";
import { parseCsv } from "../../lib/import/csv.pure.ts";
import {
  COLUMNS,
  importActor,
  importInitial,
  MAX_ROWS,
  type ImportKind,
  type ImportResult,
} from "../../lib/import/index.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { seedCompany, seedUser, setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();

describe("đọc CSV", () => {
  const cells = (s: string) => parseCsv(s)?.map((r) => [r.line, ...r.cells]);
  test("S-ID-64 ngoặc kép, dấu phân cách, xuống dòng trong ô, BOM, CRLF; số dòng khớp tệp", () => {
    assert.deepEqual(cells('\u{feff}a,b\r\n"x, ""y""\nz",2\r\n\r\n 3 ,\r\n'), [
      [1, "a", "b"],
      [2, 'x, "y"\nz', "2"],
      [5, "3", ""],
    ]);
    assert.deepEqual(cells("a;b\n1,5;2"), [
      [1, "a", "b"],
      [2, "1,5", "2"],
    ]);
    assert.deepEqual(cells(""), []);
  });
  test("S-ID-65 ngoặc kép không khép hoặc có chữ sau ngoặc → null", () => {
    assert.equal(parseCsv('a,b\n"x,1'), null);
    assert.equal(parseCsv('a,b\n"x"y,1'), null);
  });
});

describe("nhập dữ liệu ban đầu", () => {
  let db: TestDb;
  let companyId: string;
  let hr: ActorContext, pm: ActorContext;
  let hrEmail: string;

  before(async () => {
    db = await freshDb();
    companyId = (await seedCompany()).companyId; // phòng ban KT, KT-1, HC
    const h = await seedUser(companyId, { grants: [{ role: "hr", scopeType: "company" }] });
    const p = await seedUser(companyId, { grants: [{ role: "project_manager", scopeType: "company" }] });
    hrEmail = h.email;
    hr = await importActor(db.app, h.email.toUpperCase());
    pm = await importActor(db.app, p.email);
    await db.admin.query("INSERT INTO leave_type (company_id, code, name) VALUES ($1, 'PN', 'Phép năm')", [
      companyId,
    ]);
  });
  after(async () => {
    await db.close();
  });

  const csv = (kind: ImportKind, rows: string[][]) =>
    Buffer.from([COLUMNS[kind], ...rows].map((r) => r.join(",")).join("\n"));
  const run = (
    kind: ImportKind,
    batch: string,
    rows: string[][],
    apply = true,
    actor: ActorContext = kind === "project" || kind === "task" ? pm : hr,
  ) => importInitial(actor, { kind, batch, data: csv(kind, rows), apply });
  const ok = (r: ImportResult, created: number, skipped = 0) =>
    assert.deepEqual(r, { status: "applied", created, skipped, errors: [] });
  const TABLES = [
    "employee",
    "employment_history",
    "leave_ledger",
    "project",
    "task",
    "audit_event",
    "outbox_event",
    "import_batch",
    "import_row",
  ];
  const counts = async () => {
    const out: Record<string, number> = {};
    for (const table of TABLES)
      out[table] = (
        await db.admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)
      ).rows[0]!.n;
    return out;
  };
  const accounts = async () =>
    (await db.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM app_user")).rows[0]!.n;

  const AN = [
    "NV-AN",
    "Nguyễn Văn An",
    "an@example.test",
    "0123456783",
    "2025-01-06",
    "KT",
    "Trưởng nhóm",
    "",
  ];
  const BINH = ["NV-BINH", "Trần Bình", "", "", "2025-02-03", "KT-1", "", "NV-AN"];

  test("S-ID-64 chạy thử không ghi gì; ghi thật có đủ năm loại, audit khớp chuỗi, không tạo tài khoản", async () => {
    const [before0, users] = [await counts(), await accounts()];
    assert.deepEqual(await run("employee", "nv", [AN, BINH], false), {
      status: "checked",
      created: 2,
      skipped: 0,
      errors: [],
    });
    assert.deepEqual(await counts(), before0, "chạy thử không để lại gì");

    ok(await run("employee", "nv", [AN, BINH]), 2);
    ok(await run("assignment", "pc", [["NV-BINH", "HC", "Thư ký", "NV-AN", "2025-06-01"]]), 1);
    ok(await run("leave_balance", "phep", [["NV-AN", "PN", "2880"]]), 1);
    ok(await run("project", "da", [["DA-01", "Trạm điện", "NV-AN", "2025-01-01", ""]]), 1);
    ok(
      await run("task", "viec", [
        [
          "DA-01",
          "Khảo sát",
          "",
          "NV-BINH",
          "NV-AN",
          "2025-03-01",
          "1",
          "480",
          "true",
          "Có biên bản",
          "false",
        ],
        ["DA-01", "Ghi chép", "", "NV-BINH", "", "", "", "", "false", "", ""],
      ]),
      2,
    );
    const { rows } = await db.admin.query(
      `SELECT e.code, e.hired_on::text, d.code AS dept, m.code AS manager,
              (SELECT sum(minutes)::int FROM leave_ledger l WHERE l.employee_id = e.id) AS minutes
         FROM employee e JOIN employment_history h ON h.employee_id = e.id AND h.valid_to IS NULL
         JOIN department d ON d.id = h.department_id LEFT JOIN employee m ON m.id = h.manager_employee_id
        WHERE e.code IN ('NV-AN', 'NV-BINH') ORDER BY e.code`,
    );
    assert.deepEqual(rows, [
      { code: "NV-AN", hired_on: "2025-01-06", dept: "KT", manager: null, minutes: 2880 },
      { code: "NV-BINH", hired_on: "2025-02-03", dept: "HC", manager: "NV-AN", minutes: null },
    ]);
    const members = await db.admin.query(
      "SELECT 1 FROM project_member m JOIN project p ON p.id = m.project_id WHERE p.code = 'DA-01'",
    );
    assert.equal(members.rowCount, 2, "người được giao việc thành thành viên dự án");
    assert.equal(await accounts(), users);
    const logged = await db.admin.query(
      "SELECT 1 FROM audit_event WHERE action = 'import.apply' AND company_id = $1",
      [companyId],
    );
    assert.equal(logged.rowCount, 5);
    assert.equal((await verifyAuditChain(db.app, companyId)).ok, true);
  });

  test("S-ID-65 một dòng lỗi thì không ghi gì; báo mọi dòng lỗi theo số dòng, không lộ giá trị trong ô", async () => {
    const before0 = await counts();
    const r = await run("employee", "loi", [
      ["NV-OK", "Người Hợp Lệ", "", "", "2025-01-06", "KT", "", ""],
      ["NV-X1", "Tên Bí Mật", "email-hong-bi-mat", "", "2025-01-06", "KT", "", ""],
      ["NV-X2", "Tên Bí Mật", "", "", "06/01/2025", "KT", "", ""],
      ["NV-X3", "Tên Bí Mật", "", "", "2025-01-06", "PHONG-BI-MAT", "", ""],
      ["NV-OK", "Tên Bí Mật", "", "", "2025-01-06", "KT", "", ""],
      ["NV-X4", "", "", "", "2025-01-06", "", "", ""],
    ]);
    assert.equal(r.status, "rejected");
    assert.equal(r.created, 0);
    assert.deepEqual(
      r.errors.map((e) => e.line),
      [3, 4, 5, 6, 7],
    );
    const all = r.errors.map((e) => e.message).join("\n");
    assert.match(r.errors[0]!.message, /^work_email: /);
    assert.match(r.errors[1]!.message, /^hired_on: /);
    assert.match(r.errors[2]!.message, /^department_code: /);
    assert.match(r.errors[4]!.message, /full_name: .*department_code: /);
    assert.equal(/bi-mat|bí mật|06\/01/i.test(all), false, all);
    assert.deepEqual(await counts(), before0);
    ok(await run("employee", "loi", [["NV-OK", "Người Hợp Lệ", "", "", "2025-01-06", "KT", "", ""]]), 1);
  });

  test("S-ID-65 lỗi ràng buộc CSDL ở một dòng không che lỗi các dòng sau; thiếu quyền → từng dòng bị từ chối", async () => {
    const before0 = await counts();
    const r = await run("project", "da-loi", [
      ["DA-NGAY", "Ngày ngược", "NV-AN", "2025-12-31", "2025-01-01"],
      ["DA-NGUOI", "Thiếu người", "KHONG-CO", "", ""],
    ]);
    assert.deepEqual(
      r.errors.map((e) => e.line),
      [2, 3],
    );
    const denied = await run(
      "employee",
      "sai-quyen",
      [["NV-Q", "Q", "", "", "2025-01-06", "KT", "", ""]],
      true,
      pm,
    );
    assert.equal(denied.status, "rejected");
    assert.equal(denied.errors.length, 1);
    assert.deepEqual(await counts(), before0);
  });

  test("S-ID-66 chạy lại không nhân đôi; mã lô cũ với tệp khác bị từ chối; lô mới bỏ qua dòng đã nhập", async () => {
    const before0 = await counts();
    assert.equal((await run("employee", "nv", [AN, BINH])).status, "already_applied");
    await assert.rejects(run("employee", "nv", [AN]), { status: 409 });
    await assert.rejects(run("project", "nv", [["DA-9", "x", "NV-AN", "", ""]]), { status: 409 });
    assert.deepEqual(await counts(), before0);

    ok(await run("employee", "nv-2", [AN, ["NV-CHI", "Lê Chi", "", "", "2025-01-06", "KT", "", ""]]), 1, 1);
    ok(await run("assignment", "pc-2", [["NV-BINH", "HC", "", "", "2025-06-01"]]), 0, 1);
    ok(
      await run("leave_balance", "phep-2", [
        ["NV-AN", "PN", "2880"],
        ["NV-CHI", "PN", "480"],
      ]),
      1,
      1,
    );
    ok(await run("project", "da-2", [["DA-01", "Tên khác", "NV-AN", "", ""]]), 0, 1);
    await db.admin.query("UPDATE task SET title = 'Đã đổi tên' WHERE title = 'Ghi chép'");
    ok(
      await run("task", "viec-2", [["DA-01", "Ghi chép", "", "NV-BINH", "", "", "", "", "false", "", ""]]),
      0,
      1,
    );
    const after0 = await counts();
    assert.equal(after0.employee, before0.employee! + 1);
    assert.equal(after0.leave_ledger, before0.leave_ledger! + 1);
    assert.deepEqual([after0.project, after0.task], [before0.project, before0.task]);
  });

  test("S-ID-66 hai lần chạy cùng lúc: chỉ một lần ghi", async () => {
    const row = [["NV-DUA", "Đua", "", "", "2025-01-06", "KT", "", ""]];
    const rs = await Promise.all([run("employee", "dua", row), run("employee", "dua", row)]);
    assert.deepEqual(rs.map((r) => r.status).sort(), ["already_applied", "applied"]);
    const { rowCount } = await db.admin.query("SELECT 1 FROM employee WHERE code = 'NV-DUA'");
    assert.equal(rowCount, 1);
  });

  test("S-ID-65 tệp sai dạng: tiêu đề, bảng mã, số ô, quá nhiều dòng, mã lô, số dư 0 hoặc âm, người chạy lạ", async () => {
    const bad = (data: Buffer, batch = "x") =>
      importInitial(hr, { kind: "employee", batch, data, apply: true });
    for (const data of [
      Buffer.from("ma,ten\n1,2"),
      Buffer.from([0xff, 0xfe, 0x41]),
      Buffer.from(COLUMNS.employee.join(",")),
      Buffer.from(`${COLUMNS.employee.join(",")}\nA,B`),
      Buffer.from(`${COLUMNS.employee.join(",")}\n"A`),
      csv(
        "employee",
        Array.from({ length: MAX_ROWS + 1 }, () => AN),
      ),
    ])
      await assert.rejects(bad(data), { status: 422 });
    await assert.rejects(bad(csv("employee", [AN]), "lô có dấu"), { status: 422 });
    const r = await run("leave_balance", "khong", [
      ["NV-BINH", "PN", "0"],
      ["NV-OK", "PN", "-60"],
      ["NV-CHI", "PN", "nhiều"],
      ["", "PN", "60"],
    ]);
    assert.deepEqual(
      r.errors.map((e) => e.line),
      [2, 3, 4, 5],
    );
    await assert.rejects(importActor(db.app, "khong.co@example.test"), { status: 404 });
  });

  test("S-ID-64 lệnh: thiếu tham số → 2; mặc định chạy thử; có lỗi → 1, đầu ra không có dữ liệu cá nhân", async () => {
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${db.name}`;
    const dir = mkdtempSync(path.join(tmpdir(), "xc-import-"));
    const cli = (...args: string[]) => {
      const r = spawnSync("node", ["--import", "tsx", "scripts/import-initial.ts", ...args], {
        env: { ...process.env, DATABASE_URL: url.toString() },
        encoding: "utf8",
        timeout: 60_000,
      });
      return { status: r.status, out: r.stdout + r.stderr };
    };
    assert.equal(cli().status, 2);
    assert.equal(cli("--kind", "account", "--file", "x", "--batch", "x", "--actor", "x").status, 2);
    const file = path.join(dir, "nv.csv");
    const args = ["--kind", "employee", "--file", file, "--batch", "cli", "--actor", hrEmail];
    writeFileSync(file, csv("employee", [["NV-CLI", "Người Riêng Tư", "", "", "2025-01-06", "KT", "", ""]]));
    const before0 = await counts();
    const dry = cli(...args);
    assert.equal(dry.status, 0, dry.out);
    assert.match(dry.out, /CHƯA ghi gì.*thêm 1/);
    assert.deepEqual(await counts(), before0);
    const real = cli(...args, "--apply");
    assert.equal(real.status, 0, real.out);
    assert.match(real.out, /Đã ghi · thêm 1/);
    writeFileSync(
      file,
      csv("employee", [["NV-CLI2", "Người Riêng Tư", "hong", "", "2025-01-06", "KT", "", ""]]),
    );
    const bad = cli("--kind", "employee", "--file", file, "--batch", "cli2", "--actor", hrEmail, "--apply");
    assert.equal(bad.status, 1);
    assert.match(bad.out, /Dòng 2: work_email/);
    for (const r of [dry, real, bad]) assert.equal(r.out.includes("Riêng Tư"), false);
  });
});
