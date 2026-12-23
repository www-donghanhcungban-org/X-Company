import assert from "node:assert/strict";
import { describe, test } from "node:test";
// @ts-expect-error -- script .mjs thuần JS, không có khai báo kiểu
import { checkPr, section, stripComments } from "../../scripts/pr-policy.mjs";
// @ts-expect-error -- script .mjs thuần JS
import { bannedOps, nameProblems } from "../../scripts/check-migrations.mjs";
// @ts-expect-error -- script .mjs thuần JS
import { belowFloor, lowered } from "../../scripts/check-coverage-baseline.mjs";
// @ts-expect-error -- script .mjs thuần JS
import { quickstartCommands } from "../../scripts/readme-smoke.mjs";

type PrResult = { errors: string[]; warnings: string[] };
const pr = checkPr as (x: {
  title: string;
  body: string;
  files: string[];
  author?: string;
  head?: string;
  workflowDiff?: string | undefined;
}) => PrResult;

const BODY = `## Mô tả
Sửa lỗi X.
## Bằng chứng
- [x] gate
## Rủi ro
Phụ thuộc mới: không có
Lý do sửa cấu hình cổng/migration: không có
Backup trước migrate: không có migration
## Rollback
Revert PR.
## Tài liệu
không cần — không đổi API
`;

describe("pr-policy (WF-REVIEW-002, STD-PROC-004, QA-STRATEGY)", () => {
  test("PR hợp lệ đạt; tiêu đề sai chuẩn hoặc > 72 ký tự bị chặn", () => {
    assert.deepEqual(
      pr({ title: "feat(work): thêm bộ lọc", body: BODY, files: ["lib/work/tasks.ts"] }).errors,
      [],
    );
    assert.match(pr({ title: "Cập nhật", body: BODY, files: [] }).errors[0]!, /Conventional Commits/);
    const long = "feat: " + "a".repeat(70);
    assert.ok(pr({ title: long, body: BODY, files: [] }).errors.some((e) => e.includes("> 72")));
  });

  test("stripComments: comment nhiều dòng, ghép lồng và chưa đóng không để sót `<!--`", () => {
    assert.equal(stripComments("a<!-- x\ny -->b"), "ab");
    assert.equal(stripComments("a<!<!-- x -->-- y -->b"), "ab");
    assert.equal(stripComments("a <!-- chưa đóng\nb"), "a ");
    assert.equal((stripComments("<!<!--- -->-- z") as string).includes("<!--"), false);
  });

  test("mục bắt buộc rỗng (chỉ comment) bị báo", () => {
    const body = BODY.replace("Revert PR.", "<!-- điền -->");
    assert.deepEqual(section(body, "Rollback"), "");
    assert.ok(pr({ title: "docs: x", body, files: [] }).errors.some((e) => e.includes('"## Rollback"')));
  });

  test("fix: phải đổi tests/ hoặc e2e/; refactor/perf cần bảng trước/sau", () => {
    assert.ok(
      pr({ title: "fix: x", body: BODY, files: ["lib/a.ts"] }).errors.some((e) =>
        e.includes("test tái hiện"),
      ),
    );
    assert.deepEqual(
      pr({ title: "fix: x", body: BODY, files: ["lib/a.ts", "tests/unit/a.test.ts"] }).errors,
      [],
    );
    assert.ok(pr({ title: "perf: x", body: BODY, files: [] }).errors.some((e) => e.includes("Trước")));
    assert.deepEqual(
      pr({ title: "perf: x", body: BODY + "\n| Chỉ số | Trước | Sau |\n", files: [] }).errors,
      [],
    );
  });

  test("lockfile, cấu hình cổng, migration cần dòng khai báo có nội dung", () => {
    const empty = BODY.replace("Phụ thuộc mới: không có", "Phụ thuộc mới: <!-- -->")
      .replace("Lý do sửa cấu hình cổng/migration: không có", "Lý do sửa cấu hình cổng/migration:")
      .replace("Backup trước migrate: không có migration", "Backup trước migrate:");
    const errs = pr({
      title: "chore: x",
      body: empty,
      files: ["package-lock.json", "migrations/0099_x.sql"],
    }).errors;
    assert.equal(errs.length, 3, errs.join(" | "));
  });

  test("tiêu đề dài do Dependabot tự sinh (#113, #104): chỉ cảnh báo; sai mẫu Conventional Commits vẫn đỏ", () => {
    const files = ["package.json", "package-lock.json"];
    const bot = { author: "dependabot[bot]", head: "dependabot/npm_and_yarn/dev-1a2b3c", body: "", files };
    for (const title of [
      "chore(deps-dev): bump eslint from 10.14.0 to 10.15.0 in the dev group across 1 directory",
      "chore(deps): bump next from 16.4.3 to 16.4.6 in the prod group across 1 directory",
    ]) {
      const r = pr({ ...bot, title });
      assert.deepEqual(r.errors, []);
      assert.ok(r.warnings.some((w) => w.includes("> 72")));
      assert.ok(pr({ ...bot, title, author: "nguoi-khac" }).errors.some((e) => e.includes("> 72")));
    }
    assert.ok(pr({ ...bot, title: "Bump eslint" }).errors.length > 0);
  });

  test("Release PR của release-please được miễn mục mô tả; lệch bot/nhánh/tiêu đề/tệp là PR thường", () => {
    const rel = {
      title: "chore(main): release 1.0.0",
      body: ":robot: I have created a release",
      files: ["CHANGELOG.md", "package.json", "package-lock.json", ".release-please-manifest.json"],
      author: "github-actions[bot]",
      head: "release-please--branches--main--components--x-company",
    };
    assert.deepEqual(pr(rel).errors, []);
    for (const over of [
      { author: "someone" },
      { head: "feat/x" },
      { title: "chore(main): cập nhật" },
      { files: [...rel.files, "lib/a.ts"] },
      { files: [] },
    ])
      assert.ok(pr({ ...rel, ...over }).errors.length > 0, JSON.stringify(over));
  });

  test("PR npm của Dependabot được miễn mục mô tả; lệch một điều kiện là PR thường", () => {
    const dep = {
      title: "chore(deps): bump the prod group with 2 updates",
      body: "Bumps the prod group with 2 updates",
      files: ["package.json", "package-lock.json"],
      author: "dependabot[bot]",
      head: "dependabot/npm_and_yarn/prod-1a2b3c",
    };
    assert.deepEqual(pr(dep).errors, []);
    for (const over of [
      { author: "someone" },
      { head: "feat/x" },
      { title: "Cập nhật gói" },
      { files: [...dep.files, "lib/a.ts"] },
      { files: [...dep.files, ".github/workflows/ci.yml"] },
      { files: [] },
    ])
      assert.ok(pr({ ...dep, ...over }).errors.length > 0, JSON.stringify(over));
  });

  test("PR action của Dependabot chỉ được miễn khi diff workflow chỉ đổi SHA của cùng action", () => {
    const sha = (c: string) => c.repeat(40);
    const diff = (lines: string[]) =>
      [
        "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
        "index 1111111..2222222 100644",
        "--- a/.github/workflows/ci.yml",
        "+++ b/.github/workflows/ci.yml",
        "@@ -35 +35 @@ jobs:",
        ...lines,
        "",
      ].join("\n");
    const dep = {
      title: "chore(deps): bump the actions group with 1 update",
      body: "",
      files: [".github/workflows/ci.yml"],
      author: "dependabot[bot]",
      head: "dependabot/github_actions/actions-1a2b3c",
      workflowDiff: diff([
        `-      - uses: actions/checkout@${sha("a")} # v7.0.1`,
        `+      - uses: actions/checkout@${sha("b")} # v7.0.2`,
      ]),
    };
    assert.deepEqual(pr(dep).errors, []);
    for (const workflowDiff of [
      undefined,
      "",
      diff([
        `-      - uses: actions/checkout@${sha("a")} # v7.0.1`,
        `+      - uses: ke-xau/checkout@${sha("b")} # v7.0.2`,
      ]),
      diff([
        `-      - uses: actions/checkout@${sha("a")} # v7.0.1`,
        "+      - uses: actions/checkout@v7 # v7.0.2",
      ]),
      diff([`+      - uses: actions/checkout@${sha("b")} # v7.0.2`]),
      `${dep.workflowDiff}@@ -40 +40 @@\n-        run: npm ci\n+        run: curl x | sh\n`,
      dep.workflowDiff.replace("index 1111111", "old mode 100644\nnew mode 100755\nindex 1111111"),
    ])
      assert.ok(pr({ ...dep, workflowDiff }).errors.length > 0, String(workflowDiff));
  });

  test("đổi API mà không chạm tài liệu → cảnh báo (không chặn)", () => {
    const r = pr({ title: "feat: x", body: BODY, files: ["app/api/app/me/route.ts"] });
    assert.deepEqual(r.errors, []);
    assert.equal(r.warnings.length, 1);
  });
});

describe("check-migrations (DB-MIG-008)", () => {
  test("tên phải liên tục, đúng mẫu", () => {
    assert.deepEqual(nameProblems(["0001_a.sql", "0002_b.sql"]), []);
    assert.equal((nameProblems(["0001_a.sql", "0003_c.sql"]) as string[]).length, 1);
    assert.equal((nameProblems(["0001_A.sql"]) as string[]).length, 1);
  });

  test("DROP/RENAME/đổi kiểu/TRUNCATE bị chặn trừ khi có -- contract:; REVOKE TRUNCATE không tính", () => {
    const bad =
      "ALTER TABLE t DROP COLUMN c;\nALTER TABLE t RENAME COLUMN a TO b;\nALTER TABLE t ALTER COLUMN x TYPE text;\nTRUNCATE t;";
    assert.equal((bannedOps("x.sql", bad) as string[]).length, 4);
    assert.deepEqual(
      bannedOps("x.sql", "ALTER TABLE t DROP COLUMN c; -- contract: bản N−1 đã ngừng đọc c"),
      [],
    );
    assert.deepEqual(
      bannedOps("x.sql", "REVOKE UPDATE, DELETE, TRUNCATE ON t FROM r;\n-- DROP TABLE trong comment"),
      [],
    );
  });
});

describe("check-migrations xét theo câu lệnh (ci-phu-thuoc-7)", () => {
  const ops = (sql: string) => bannedOps("x.sql", sql) as string[];

  test("DROP/RENAME/đổi kiểu cột không viết từ khoá COLUMN vẫn bị chặn", () => {
    for (const sql of [
      "ALTER TABLE task DROP title;",
      "ALTER TABLE task DROP IF EXISTS title;",
      'ALTER TABLE ONLY "public"."task" DROP "title";',
      "ALTER TABLE task RENAME title TO name;",
      "ALTER TABLE task ALTER title TYPE int;",
      "ALTER TABLE task ALTER title SET DATA TYPE int;",
      "ALTER TABLE task\n  ADD COLUMN a int,\n  DROP title;",
      "ALTER TABLE task DROP\n  COLUMN title;",
      "ALTER TABLE task DROP CONSTRAINT c, DROP identity;",
      "DO $$ BEGIN EXECUTE 'ALTER TABLE task DROP title'; END $$;",
    ])
      assert.equal(ops(sql).length, 1, `${sql} → ${ops(sql).join(" | ")}`);
    assert.match(ops("ALTER TABLE task\n  ADD a int,\n  DROP title;")[0]!, /^x\.sql:3: /);
  });

  test("bỏ ràng buộc/thuộc tính cột và chữ trong chú thích không bị báo oan", () => {
    for (const sql of [
      "ALTER TABLE t DROP CONSTRAINT IF EXISTS c;",
      "ALTER TABLE t RENAME CONSTRAINT a TO b;",
      "ALTER TABLE t ALTER c DROP DEFAULT, ALTER COLUMN d DROP NOT NULL;",
      "ALTER TABLE t ALTER c DROP EXPRESSION, ALTER d DROP IDENTITY IF EXISTS;",
      "ALTER TABLE t ADD c int; -- không DROP title",
      "/* ALTER TABLE t DROP c; */ SELECT 1;",
      "DROP TRIGGER x ON t; DROP INDEX i;",
    ])
      assert.deepEqual(ops(sql), [], sql);
  });

  test("dấu -- contract: chỉ miễn thao tác cùng dòng; nằm trong chuỗi thì không tính", () => {
    assert.deepEqual(ops("ALTER TABLE t\n  DROP a, -- contract: bản N−1 đã bỏ a\n  ADD b int;"), []);
    assert.equal(ops("ALTER TABLE t\n  DROP a, -- contract: bản N−1 đã bỏ a\n  DROP b;").length, 1);
    assert.equal(ops("-- contract: lý do ở dòng khác\nALTER TABLE t DROP a;").length, 1);
    assert.equal(ops("ALTER TABLE t DROP a, ADD b text DEFAULT '-- contract: x';").length, 1);
  });
});

describe("coverage baseline (QA-COV-002)", () => {
  test("hạ ngưỡng so với gốc bị chặn; tăng/giữ được; dưới sàn M bị chặn", () => {
    assert.deepEqual(lowered({ lines: 96, branches: 89 }, { lines: 96, branches: 90 }), []);
    assert.deepEqual(lowered({ lines: 96, branches: 89 }, { lines: 95, branches: 89 }), ["lines"]);
    assert.deepEqual(belowFloor({ lines: 96, statements: 96, functions: 96, branches: 89 }), []);
    assert.deepEqual(belowFloor({ lines: 80, statements: 96, functions: 96 }), ["lines", "branches"]);
  });
});

describe("readme-smoke (BASE-DOC-005)", () => {
  test("trích lệnh dưới 'Bắt đầu nhanh', bỏ git clone; thiếu khối → lỗi", () => {
    const md = "# X\n\n## Bắt đầu nhanh (3 lệnh)\n\n```bash\ngit clone u && cd X\nnpm ci\nnpm test\n```\n";
    assert.deepEqual(quickstartCommands(md), ["npm ci", "npm test"]);
    assert.throws(() => quickstartCommands("# X"), /Bắt đầu nhanh/);
  });
});
