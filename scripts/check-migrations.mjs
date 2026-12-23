// Lint migration (DB-MIG-008, OPS-DEPLOY-003) — tương đương squawk cho SQL thuần của dự án:
// 1) tên NNNN_ten.sql liên tục, không trùng số; 2) migration đã có ở nhánh gốc không được sửa (append-only);
// 3) migration MỚI không DROP TABLE/COLUMN, RENAME, đổi kiểu cột, TRUNCATE — trừ khi dòng đó có `-- contract: <lý do>`
//    (bước "contract" của expand/contract, chỉ sau khi bản N−1 không còn dùng). Xét theo CÂU LỆNH sau khi bỏ chú thích:
//    từ khoá COLUMN là tuỳ chọn trong PostgreSQL (`ALTER TABLE t DROP c`), và một câu có thể trải nhiều dòng.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

const DIR = "migrations";
const NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;
// Tên (có thể kèm schema, nháy kép, hoặc `%I` trong EXECUTE format(...)).
const IDENT = String.raw`(?:"[^"]*"|[^\s,;"'()])+`;
// Đầu một thao tác của ALTER TABLE/VIEW: ngay sau tên bảng hoặc sau dấu phẩy. Nhờ neo này `ALTER c DROP DEFAULT|NOT NULL|
// EXPRESSION|IDENTITY` không bị nhầm là bỏ cột, còn cột tên `identity` (từ khoá không dành riêng) vẫn bị bắt.
const ACTION = String.raw`(?<=(?:\bALTER\s+(?:TABLE|VIEW)\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${IDENT}(?:\s*\*)?|,)\s*)`;
const BANNED = [
  [/\bDROP\s+TABLE\b/gi, "DROP TABLE"],
  [/\bDROP\s+COLUMN\b/gi, "DROP COLUMN"],
  [/\bRENAME\s+(?:COLUMN\b|TO\b)/gi, "RENAME"],
  [/\bALTER\s+COLUMN\s+\S+\s+(?:SET\s+DATA\s+)?TYPE\b/gi, "đổi kiểu cột"],
  [/^[ \t]*TRUNCATE\b/gim, "TRUNCATE"],
];
/** Chỉ xét trong câu có ALTER TABLE/VIEW (dấu phẩy ở câu khác không phải ranh giới thao tác). */
const BANNED_ALTER = [
  [new RegExp(String.raw`${ACTION}\bDROP\s+(?!CONSTRAINT\b|COLUMN\b)${IDENT}`, "gi"), "DROP COLUMN"],
  [new RegExp(String.raw`${ACTION}\bRENAME\s+(?!CONSTRAINT\b|COLUMN\b|TO\b)${IDENT}\s+TO\b`, "gi"), "RENAME"],
  [
    new RegExp(
      String.raw`${ACTION}\bALTER\s+(?!COLUMN\b|CONSTRAINT\b)${IDENT}\s+(?:SET\s+DATA\s+)?TYPE\b`,
      "gi",
    ),
    "đổi kiểu cột",
  ],
];

export function nameProblems(files) {
  const errs = [];
  const nums = [];
  for (const f of files) {
    const m = NAME.exec(f);
    if (m === null) errs.push(`${f}: tên phải dạng NNNN_ten.sql (chữ thường, số, _)`);
    else nums.push(Number(m[1]));
  }
  const sorted = [...nums].sort((a, b) => a - b);
  sorted.forEach((n, i) => {
    if (n !== i + 1)
      errs.push(`số migration phải liên tục từ 0001: gặp ${String(n).padStart(4, "0")} ở vị trí ${i + 1}`);
  });
  return [...new Set(errs)];
}

/**
 * Tách SQL thành câu lệnh, thay chú thích bằng khoảng trắng (giữ xuống dòng nên vị trí không đổi) và gom số dòng có
 * `-- contract: <lý do>`. Chuỗi '…'/"…" giữ nguyên nội dung (SQL động trong EXECUTE vẫn được xét) nhưng `;` và `--`
 * bên trong không có nghĩa. Thân $$…$$ xét như mã thường.
 */
function parseSql(sql) {
  const statements = [];
  const contractLines = new Set();
  const lineAt = (pos) => sql.slice(0, pos).split("\n").length;
  let code = "";
  let start = 0;
  // Chuỗi, chú thích dòng, chú thích khối (kể cả chưa đóng), dấu kết thúc câu; phần còn lại chép nguyên.
  const token = /'(?:[^']|'')*'?|"[^"]*"?|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|;/g;
  let last = 0;
  for (const m of sql.matchAll(token)) {
    const t = m[0];
    code += sql.slice(last, m.index);
    last = m.index + t.length;
    if (t === ";") {
      statements.push({ code, start });
      code = "";
      start = last;
    } else if (t.startsWith("--") || t.startsWith("/*")) {
      if (/^--\s*contract:\s*\S/.test(t)) contractLines.add(lineAt(m.index));
      code += t.replace(/[^\n]/g, " ");
    } else code += t;
  }
  statements.push({ code: code + sql.slice(last), start });
  return { statements, contractLines, lineAt };
}

export function bannedOps(file, sql) {
  const { statements, contractLines, lineAt } = parseSql(sql);
  const errs = [];
  for (const { code, start } of statements) {
    const rules = /\bALTER\s+(?:TABLE|VIEW)\b/i.test(code) ? [...BANNED, ...BANNED_ALTER] : BANNED;
    for (const [re, label] of rules)
      for (const m of code.matchAll(re)) {
        const from = lineAt(start + m.index);
        const to = lineAt(start + m.index + m[0].length);
        let excused = false;
        for (let n = from; n <= to; n++) excused ||= contractLines.has(n);
        if (!excused) errs.push([from, `${file}:${from}: ${label} cần \`-- contract: <lý do>\``]);
      }
  }
  return errs.sort((a, b) => a[0] - b[0]).map((e) => e[1]);
}

function baseRef() {
  for (const ref of [
    process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : null,
    "origin/main",
    "main",
  ]) {
    if (ref === null) continue;
    try {
      execFileSync("git", ["rev-parse", "--verify", "--quiet", ref], { stdio: "pipe" });
      return ref;
    } catch {
      /* thử ref kế */
    }
  }
  return null;
}

function baseFiles(ref) {
  const out = execFileSync("git", ["ls-tree", "--name-only", `${ref}:${DIR}`], { encoding: "utf8" });
  return out.split("\n").filter((f) => f.endsWith(".sql"));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const files = readdirSync(DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const errs = nameProblems(files);
  const ref = baseRef();
  const old = ref === null ? [] : baseFiles(ref);
  if (ref === null) console.log("check-migrations: không có nhánh gốc — coi mọi migration là mới");
  for (const f of old) {
    if (!files.includes(f)) {
      errs.push(`${f}: migration đã có ở ${ref} bị xoá`);
      continue;
    }
    const before = execFileSync("git", ["show", `${ref}:${DIR}/${f}`], { encoding: "utf8" });
    if (before !== readFileSync(`${DIR}/${f}`, "utf8"))
      errs.push(`${f}: migration đã có ở ${ref} bị sửa — tạo migration mới`);
  }
  for (const f of files.filter((x) => !old.includes(x)))
    errs.push(...bannedOps(f, readFileSync(`${DIR}/${f}`, "utf8")));
  if (errs.length > 0) {
    console.error(`check-migrations — ${errs.length} vi phạm:\n  ${errs.join("\n  ")}`);
    process.exit(1);
  }
  console.log(
    `check-migrations: OK (${files.length} tệp, ${files.length - old.length} mới so với ${ref ?? "—"})`,
  );
}
