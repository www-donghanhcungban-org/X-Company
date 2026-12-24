// release-tag.mjs — tag CÓ CHÚ THÍCH cho bản phát hành (BASE-REPO-006). Cách dùng: RUNBOOK mục "Tag bản phát hành".
//   node scripts/release-tag.mjs              chỉ kiểm và in kế hoạch, không ghi gì
//   node scripts/release-tag.mjs --create     tạo tag ở kho CỤC BỘ rồi in lệnh đẩy; script không bao giờ tự đẩy
//   node scripts/release-tag.mjs --check [tag]  tag đã có đúng là tag có chú thích, ở đúng commit phát hành và giống tag trên remote không
//   --ref <ref> (mặc định HEAD) · --remote <tên> (mặc định origin) · --main <nhánh> (mặc định main)
// Phiên bản lấy từ `.release-please-manifest.json`; tag đặt ở đúng commit đưa phiên bản đó vào nhánh (không phải HEAD, vì main
// có thể đã thêm commit). Tag đã công bố thì KHÔNG dời, không xoá, không ghi đè: tag nhẹ cũ (≤ v0.3.0) giữ nguyên.
// Exit: 0 đạt · 1 bị từ chối/không khớp · 2 dùng sai, không đọc được remote hoặc kho thiếu lịch sử (shallow).
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;

class Refusal extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

function run(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { status: r.status, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() };
}

function git(cwd, ...args) {
  const r = run(cwd, args);
  if (r.status !== 0) throw new Refusal(`git ${args[0]}: ${r.err || `exit ${r.status}`}`, 2);
  return r.out;
}

function jsonAt(cwd, commit, file) {
  const r = run(cwd, ["show", `${commit}:${file}`]);
  if (r.status !== 0) return null;
  try {
    return JSON.parse(r.out);
  } catch {
    return null;
  }
}

const manifestVersion = (cwd, commit) => jsonAt(cwd, commit, ".release-please-manifest.json")?.["."] ?? null;

/** Commit (theo cha thứ nhất) đưa phiên bản hiện tại của `ref` vào manifest. */
export function releaseCommit(cwd, ref) {
  // Ở kho shallow, commit biên hiện như commit thêm mọi tệp nên bị nhận nhầm là commit phát hành.
  if (git(cwd, "rev-parse", "--is-shallow-repository") !== "false")
    throw new Refusal("kho thiếu lịch sử (shallow) — chạy `git fetch --unshallow` rồi thử lại", 2);
  const version = manifestVersion(cwd, ref);
  if (typeof version !== "string" || !SEMVER.test(version))
    throw new Refusal(`.release-please-manifest.json ở ${ref} không có phiên bản SemVer cho gói "."`);
  const log = git(cwd, "log", "--first-parent", "--format=%H", ref, "--", ".release-please-manifest.json");
  let commit = null;
  for (const c of log.split("\n").filter(Boolean)) {
    if (manifestVersion(cwd, c) !== version) break;
    commit = c;
  }
  if (commit === null) throw new Refusal(`không tìm thấy commit phát hành ${version}`);
  return { version, tag: `v${version}`, commit };
}

/** Mã object của tag trên remote, null khi chưa có. Không đọc được remote thì từ chối, không coi là "chưa có". */
function remoteTag(cwd, remote, tag) {
  const r = run(cwd, ["ls-remote", "--exit-code", "--tags", remote, `refs/tags/${tag}`]);
  if (r.status === 0) return r.out.split(/\s/)[0];
  if (r.status === 2) return null;
  throw new Refusal(`không đọc được tag trên ${remote}: ${r.err}`, 2);
}

/** Tag cục bộ đã đẩy chưa. Remote giữ một tag khác cùng tên thì từ chối: tag đã công bố không dời được nữa. */
function isPushed(cwd, remote, tag) {
  const published = remoteTag(cwd, remote, tag);
  if (published === null) return false;
  if (published === git(cwd, "rev-parse", `refs/tags/${tag}`)) return true;
  const light = published === git(cwd, "rev-parse", `refs/tags/${tag}^{commit}`);
  throw new Refusal(
    `${tag} đã công bố trên ${remote} khác tag ở máy${light ? " (remote là tag nhẹ)" : ""} — không dời, không ghi đè`,
  );
}

/** Lỗi của một tag đã có so với bản phát hành (rỗng = đạt). */
export function checkTag(cwd, tag) {
  const type = run(cwd, ["cat-file", "-t", `refs/tags/${tag}`]);
  if (type.status !== 0) return [`không có tag ${tag}`];
  const errs = [];
  if (type.out !== "tag") errs.push(`${tag} là tag nhẹ, không phải tag có chú thích`);
  const commit = git(cwd, "rev-parse", `refs/tags/${tag}^{commit}`);
  const version = manifestVersion(cwd, commit);
  if (`v${version}` !== tag) errs.push(`${tag} trỏ commit có phiên bản ${version ?? "không đọc được"}`);
  else {
    const release = releaseCommit(cwd, commit).commit;
    if (commit !== release) errs.push(`${tag} không trỏ commit phát hành ${release.slice(0, 9)}`);
  }
  return errs;
}

/** Kiểm mọi điều kiện, trả `{ version, tag, commit, exists, pushed }`; không đạt thì ném `Refusal`. */
export function planTag(cwd, { ref = "HEAD", remote = "origin", main = "main" } = {}) {
  const p = releaseCommit(cwd, ref);
  const pkg = jsonAt(cwd, p.commit, "package.json")?.version;
  if (pkg !== p.version)
    throw new Refusal(`package.json (${pkg ?? "thiếu"}) khác manifest (${p.version}) ở commit phát hành`);
  const changelog = run(cwd, ["show", `${p.commit}:CHANGELOG.md`]).out;
  if (!changelog.includes(`## [${p.version}]`)) throw new Refusal(`CHANGELOG.md chưa có mục [${p.version}]`);
  const upstream = `refs/remotes/${remote}/${main}`;
  if (run(cwd, ["merge-base", "--is-ancestor", p.commit, upstream]).status !== 0)
    throw new Refusal(`commit phát hành ${p.commit.slice(0, 9)} chưa nằm trên ${remote}/${main}`);

  const local = run(cwd, ["rev-parse", "-q", "--verify", `refs/tags/${p.tag}`]).status === 0;
  if (local) {
    const errs = checkTag(cwd, p.tag);
    if (errs.length === 0 && git(cwd, "rev-parse", `refs/tags/${p.tag}^{commit}`) !== p.commit)
      errs.push(`${p.tag} không trỏ commit phát hành ${p.commit.slice(0, 9)}`);
    if (errs.length > 0) throw new Refusal(`${errs.join("; ")} — tag đã có thì không dời, không ghi đè`);
    return { ...p, exists: true, pushed: isPushed(cwd, remote, p.tag) };
  }
  if (remoteTag(cwd, remote, p.tag) !== null)
    throw new Refusal(`${p.tag} đã công bố trên ${remote} — không dời, không ghi đè`);
  return { ...p, exists: false, pushed: false };
}

export function createTag(cwd, opts) {
  const p = planTag(cwd, opts);
  if (p.exists) return p;
  git(
    cwd,
    "tag",
    "-a",
    p.tag,
    p.commit,
    "-m",
    `X-Company ${p.tag}`,
    "-m",
    `Thay đổi: CHANGELOG.md, mục ${p.version}.`,
  );
  const errs = checkTag(cwd, p.tag);
  if (errs.length > 0) throw new Refusal(errs.join("; "));
  return p;
}

function main(argv) {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      create: { type: "boolean", default: false },
      check: { type: "boolean", default: false },
      ref: { type: "string", default: "HEAD" },
      remote: { type: "string", default: "origin" },
      main: { type: "string", default: "main" },
    },
  });
  if ((v.create && v.check) || (positionals.length > 0 && !v.check) || positionals.length > 1)
    throw new Refusal(
      "dùng: release-tag.mjs [--create | --check [tag]] [--ref …] [--remote …] [--main …]",
      2,
    );
  const cwd = git(process.cwd(), "rev-parse", "--show-toplevel"); // `git log -- <tệp>` tính theo thư mục hiện tại
  const pushHint = (tag) => `Đẩy: git push ${v.remote} refs/tags/${tag}`;
  if (v.check) {
    const tag = positionals[0] ?? releaseCommit(cwd, v.ref).tag;
    const errs = checkTag(cwd, tag);
    if (errs.length > 0) throw new Refusal(errs.join("; "));
    const note = isPushed(cwd, v.remote, tag) ? "" : `; chưa đẩy. ${pushHint(tag)}`;
    console.log(`release-tag: ${tag} là tag có chú thích, ở đúng commit phát hành${note}`);
    return;
  }
  const p = v.create ? createTag(cwd, v) : planTag(cwd, v);
  const at = `${p.tag} ở ${p.commit.slice(0, 9)}`;
  if (p.exists)
    console.log(`release-tag: đã có ${at}, ${p.pushed ? "không làm gì" : `chưa đẩy. ${pushHint(p.tag)}`}`);
  else if (v.create) console.log(`release-tag: đã tạo ${at} ở kho cục bộ. ${pushHint(p.tag)}`);
  else console.log(`release-tag: đủ điều kiện tạo ${at} (chưa tạo gì; thêm --create để tạo)`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`release-tag: ${e.message}`);
    process.exit(e instanceof Refusal ? e.code : 2);
  }
}
