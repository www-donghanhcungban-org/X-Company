// release-tag.mjs — tag CÓ CHÚ THÍCH cho bản phát hành (BASE-REPO-006). Cách dùng: RUNBOOK mục "Tag bản phát hành".
//   node scripts/release-tag.mjs              chỉ kiểm và in kế hoạch, không ghi gì
//   node scripts/release-tag.mjs --create     tạo tag ở kho CỤC BỘ rồi in lệnh đẩy; script không bao giờ tự đẩy
//   node scripts/release-tag.mjs --check [tag]  tag đã có đúng là tag có chú thích và khớp phiên bản trong manifest không
//   --ref <ref> (mặc định HEAD) · --remote <tên> (mặc định origin) · --main <nhánh> (mặc định main)
// Phiên bản lấy từ `.release-please-manifest.json`; tag đặt ở đúng commit đưa phiên bản đó vào nhánh (không phải HEAD, vì main
// có thể đã thêm commit). Tag đã công bố thì KHÔNG dời, không xoá, không ghi đè: tag nhẹ cũ (≤ v0.3.0) giữ nguyên.
// Exit: 0 đạt · 1 bị từ chối/không khớp · 2 dùng sai hoặc không đọc được remote.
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
  const version = manifestVersion(cwd, ref);
  if (typeof version !== "string" || !SEMVER.test(version))
    throw new Refusal(`.release-please-manifest.json ở ${ref} không có phiên bản SemVer cho gói "."`);
  const log = git(cwd, "log", "--first-parent", "--format=%H", ref, "--", ".release-please-manifest.json");
  let commit = null;
  for (const c of log.split("\n")) {
    if (manifestVersion(cwd, c) !== version) break;
    commit = c;
  }
  if (commit === null) throw new Refusal(`không tìm thấy commit phát hành ${version}`);
  return { version, tag: `v${version}`, commit };
}

/** Tag trên remote có chưa. Không đọc được remote thì từ chối, không coi là "chưa có". */
function remoteHasTag(cwd, remote, tag) {
  const r = run(cwd, ["ls-remote", "--exit-code", "--tags", remote, `refs/tags/${tag}`]);
  if (r.status === 0) return true;
  if (r.status === 2) return false;
  throw new Refusal(`không đọc được tag trên ${remote}: ${r.err}`, 2);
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
  return errs;
}

/** Kiểm mọi điều kiện, trả `{ version, tag, commit, exists }`; không đạt thì ném `Refusal`. */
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
    if (git(cwd, "rev-parse", `refs/tags/${p.tag}^{commit}`) !== p.commit)
      errs.push(`${p.tag} không trỏ commit phát hành ${p.commit.slice(0, 9)}`);
    if (errs.length > 0) throw new Refusal(`${errs.join("; ")} — tag đã có thì không dời, không ghi đè`);
    return { ...p, exists: true };
  }
  if (remoteHasTag(cwd, remote, p.tag))
    throw new Refusal(`${p.tag} đã công bố trên ${remote} — không dời, không ghi đè`);
  return { ...p, exists: false };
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
  const cwd = process.cwd();
  if ((v.create && v.check) || (positionals.length > 0 && !v.check) || positionals.length > 1)
    throw new Refusal(
      "dùng: release-tag.mjs [--create | --check [tag]] [--ref …] [--remote …] [--main …]",
      2,
    );
  if (v.check) {
    const tag = positionals[0] ?? releaseCommit(cwd, v.ref).tag;
    const errs = checkTag(cwd, tag);
    if (errs.length > 0) throw new Refusal(errs.join("; "));
    console.log(`release-tag: ${tag} là tag có chú thích, khớp manifest`);
    return;
  }
  const p = v.create ? createTag(cwd, v) : planTag(cwd, v);
  const at = `${p.tag} ở ${p.commit.slice(0, 9)}`;
  if (p.exists) console.log(`release-tag: đã có ${at}, không làm gì`);
  else if (v.create)
    console.log(`release-tag: đã tạo ${at} ở kho cục bộ. Đẩy: git push ${v.remote} refs/tags/${p.tag}`);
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
