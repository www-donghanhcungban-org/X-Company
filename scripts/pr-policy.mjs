// pr-policy (WF-REVIEW-002, WF-DOC-001, STD-PROC-004, BASE-REPO-005, BASE-DEP-006, QA-STRAT-005, FE-TEST-006,
// XC-GREEN-005, DB-MIG-011, LOOP-STOP-003): kiểm PR trước merge. Repo squash-merge → tiêu đề PR là subject commit
// vào main, nên commitlint áp lên tiêu đề. Đọc sự kiện từ GITHUB_EVENT_PATH (không nội suy body vào shell).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const TYPES = "feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert";
const TITLE = new RegExp(`^(${TYPES})(\\([a-z0-9-]+\\))?!?: \\S.*$`);
const MAX_SUBJECT = 72;
export const REQUIRED_SECTIONS = ["Mô tả", "Bằng chứng", "Rủi ro", "Rollback", "Tài liệu"];

/** Bỏ comment HTML: lặp tới khi ổn định (comment lồng/ghép không sót `<!--`), comment chưa đóng ẩn tới hết chuỗi
 *  như trình duyệt hiển thị markdown. */
export function stripComments(s) {
  let prev;
  do {
    prev = s;
    s = s.replace(/<!--[\s\S]*?-->/g, "");
  } while (s !== prev);
  const open = s.indexOf("<!--");
  return open === -1 ? s : s.slice(0, open);
}

/** Nội dung một mục `## Tên` (bỏ comment HTML); null nếu không có mục. */
export function section(body, name) {
  const re = new RegExp(`^##\\s+${name}\\s*$([\\s\\S]*?)(?=^##\\s|$(?![\\s\\S]))`, "m");
  const m = re.exec(body);
  return m === null ? null : stripComments(m[1]).trim();
}

/** Dòng `- [x] <nhãn>: <nội dung>` — nội dung sau nhãn (rỗng nếu chưa điền). */
function field(body, label) {
  const m = new RegExp(`${label}[ \\t]*:?[ \\t]*(.*)$`, "m").exec(body);
  return m === null ? null : stripComments(m[1]).trim();
}

const RELEASE_FILES = new Set([
  "CHANGELOG.md",
  "package.json",
  "package-lock.json",
  ".release-please-manifest.json",
]);

/** Release PR do release-please sinh (WF-REL-001): đúng bot, đúng nhánh, đúng tiêu đề và chỉ đổi tệp phiên bản.
 *  Bot không điền mẫu mô tả nên miễn các mục mô tả; mọi điều kiện phải đúng cùng lúc, lệch một là PR thường. */
export function isReleasePr({ title, files, author, head }) {
  return (
    author === "github-actions[bot]" &&
    typeof head === "string" &&
    head.startsWith("release-please--") &&
    /^chore\(main\): release \d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(title) &&
    files.length > 0 &&
    files.every((f) => RELEASE_FILES.has(f))
  );
}

const DEPENDABOT_NPM_FILES = new Set(["package.json", "package-lock.json", "THIRD_PARTY_NOTICES.md"]);

/** Diff workflow chỉ thay SHA của CÙNG action (`uses: owner/repo@<40 hex> # vX`)? Dòng lạ, đổi mode, thêm/xoá tệp → false. */
export function onlyActionBumps(diff) {
  if (!diff) return false;
  const USES = /^\s*(?:- )?uses: ([\w.-]+\/[\w./-]+)@[0-9a-f]{40}(?: # v?[\w.-]+)?$/;
  const removed = [];
  const added = [];
  let inHunk = false;
  for (const line of diff.replace(/\n$/, "").split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@ ")) inHunk = true;
    else if (!inHunk) {
      if (!/^(index [0-9a-f]+\.\.[0-9a-f]+ \d+|--- a\/|\+\+\+ b\/)/.test(line)) return false;
    } else {
      const m = USES.exec(line.slice(1));
      if (!m || !/^[+-]/.test(line)) return false;
      (line[0] === "+" ? added : removed).push(m[1]);
    }
  }
  return added.length > 0 && JSON.stringify(added.sort()) === JSON.stringify(removed.sort());
}

/** PR nâng phụ thuộc do Dependabot mở (ci-phu-thuoc-3): đúng bot, đúng nhánh, và CHỈ đổi tệp phụ thuộc npm hoặc CHỈ đổi SHA
 *  action trong workflow. Bot không điền mẫu mô tả nên miễn các mục mô tả/dòng khai; vẫn kiểm tiêu đề. Lệch một điều kiện
 *  (hoặc không có diff workflow để kiểm) là PR thường. */
export function isDependabotPr({ files, author, head, workflowDiff }) {
  if (author !== "dependabot[bot]" || typeof head !== "string" || !head.startsWith("dependabot/"))
    return false;
  if (files.length === 0) return false;
  if (files.every((f) => DEPENDABOT_NPM_FILES.has(f))) return true;
  return files.every((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)) && onlyActionBumps(workflowDiff);
}

export function checkPr({ title, body, files, author, head, workflowDiff }) {
  const errors = [];
  const warnings = [];
  const b = body ?? "";
  if (!TITLE.test(title)) errors.push(`tiêu đề phải theo Conventional Commits (${TYPES}): "${title}"`);
  const long = [...title].length > MAX_SUBJECT ? [`tiêu đề ${[...title].length} ký tự > ${MAX_SUBJECT}`] : [];
  // Dependabot tự sinh tiêu đề dài ("… in the dev group across 1 directory") và không ai sửa được: chỉ cảnh báo.
  if (isDependabotPr({ files, author, head, workflowDiff })) return { errors, warnings: long };
  errors.push(...long);
  if (isReleasePr({ title, files, author, head })) return { errors, warnings };
  for (const s of REQUIRED_SECTIONS) {
    const c = section(b, s);
    if (c === null || c === "") errors.push(`thiếu hoặc để trống mục "## ${s}"`);
  }
  const type = (/^(\w+)/.exec(title) ?? [])[1];
  const touchesTests = files.some((f) => /^(tests|e2e)\//.test(f));
  if (type === "fix" && !touchesTests)
    errors.push("PR fix: phải kèm test tái hiện lỗi (đổi tệp trong tests/ hoặc e2e/)");
  if ((type === "refactor" || type === "perf") && !/\|\s*Trước\s*\|\s*Sau\s*\|/.test(b))
    errors.push(`PR ${type}: cần bảng "| Trước | Sau |" (số đo/hành vi), không trộn tính năng`);
  if (files.includes("package-lock.json")) {
    const v = field(b, "Phụ thuộc mới");
    if (v === null || v === "")
      errors.push('lockfile đổi: điền dòng "Phụ thuộc mới: <tên · phiên bản · license · lý do | không có>"');
  }
  const gateCfg = files.filter((f) =>
    /^(\.github\/|\.claude\/|xt\.yaml$|eslint\.config|tsconfig|\.c8rc|scripts\/coverage\.sh$|migrations\/)/.test(
      f,
    ),
  );
  if (gateCfg.length > 0) {
    const v = field(b, "Lý do sửa cấu hình cổng/migration");
    if (v === null || v === "")
      errors.push(`đổi cấu hình cổng/migration (${gateCfg[0]}…): điền "Lý do sửa cấu hình cổng/migration:"`);
  }
  if (files.some((f) => f.startsWith("migrations/"))) {
    const v = field(b, "Backup trước migrate");
    if (v === null || v === "")
      errors.push('migration mới: điền "Backup trước migrate: <link/lệnh | chưa có production>"');
  }
  const apiOrConfig = files.some((f) =>
    /^(app\/api\/|lib\/.*routes\.ts$|xt\.yaml$|lib\/nen\/env\.ts$)/.test(f),
  );
  if (apiOrConfig && !files.some((f) => f.startsWith("docs/") || f.endsWith(".md")))
    warnings.push("đổi API/cấu hình mà không chạm docs/ — cập nhật tài liệu hoặc ghi lý do ở mục Tài liệu");
  return { errors, warnings };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8"));
  const pr = ev.pull_request;
  const base = `origin/${pr.base.ref}`;
  // Hai chấm (so cây): đúng cả khi nhánh nối lịch sử sau squash-merge.
  const files = execFileSync("git", ["diff", "--name-only", base, "HEAD"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  const { errors, warnings } = checkPr({
    title: pr.title,
    body: pr.body ?? "",
    files,
    author: pr.user?.login,
    head: pr.head?.ref,
    workflowDiff: execFileSync(
      "git",
      ["diff", "--no-color", "--no-ext-diff", "--no-renames", "-U0", base, "HEAD", "--", ".github/workflows"],
      { encoding: "utf8" },
    ),
  });
  for (const w of warnings) console.log(`::warning::${w}`);
  for (const e of errors) console.log(`::error::${e}`);
  if (errors.length > 0) process.exit(1);
  console.log(`pr-policy: OK (${files.length} tệp đổi)`);
}
