// BASE-REPO-006: scripts/release-tag.mjs tạo tag có chú thích đúng commit phát hành, không bao giờ dời tag đã có, không tự đẩy.
// Chạy trên kho tạm có remote là kho trần cục bộ.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";

const SCRIPT = path.resolve("scripts/release-tag.mjs");
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

const tool = (cwd: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: "utf8" });
  return { status: r.status, text: r.stdout + r.stderr };
};

function release(dir: string, v: string, pkg = v, log = v) {
  writeFileSync(path.join(dir, ".release-please-manifest.json"), JSON.stringify({ ".": v }));
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: pkg }));
  writeFileSync(path.join(dir, "CHANGELOG.md"), `# Changelog\n\n## [${log}](x) (2026-12-24)\n`);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", `chore(main): release ${v}`);
  return git(dir, "rev-parse", "HEAD");
}

function repo() {
  const base = mkdtempSync(path.join(tmpdir(), "xc-tag-"));
  dirs.push(base);
  const remote = path.join(base, "remote.git");
  const dir = path.join(base, "work");
  git(base, "init", "-q", "--bare", remote);
  git(base, "init", "-q", "-b", "main", dir);
  for (const [k, v] of [
    ["user.email", "t@example.invalid"],
    ["user.name", "t"],
    ["commit.gpgsign", "false"],
    ["tag.gpgsign", "false"],
  ])
    git(dir, "config", k!, v!);
  git(dir, "remote", "add", "origin", remote);
  release(dir, "0.1.0");
  const commit = release(dir, "0.2.0");
  writeFileSync(path.join(dir, "x.txt"), "x");
  git(dir, "add", "x.txt");
  git(dir, "commit", "-q", "-m", "feat: x");
  git(dir, "push", "-q", "-u", "origin", "main");
  return { dir, commit, remote };
}

describe("release-tag.mjs", () => {
  test("mặc định chỉ kiểm: không tạo tag nào", () => {
    const { dir } = repo();
    const r = tool(dir);
    assert.equal(r.status, 0, r.text);
    assert.match(r.text, /đủ điều kiện tạo v0\.2\.0/);
    assert.equal(git(dir, "tag"), "");
  });

  test("--create: tag có chú thích ở commit phát hành (không phải HEAD), không tự đẩy; chạy lại không đổi gì", () => {
    const { dir, commit } = repo();
    const r = tool(dir, "--create");
    assert.equal(r.status, 0, r.text);
    assert.equal(git(dir, "cat-file", "-t", "v0.2.0"), "tag");
    assert.equal(git(dir, "rev-parse", "v0.2.0^{commit}"), commit);
    assert.equal(git(dir, "ls-remote", "--tags", "origin"), "");
    const object = git(dir, "rev-parse", "v0.2.0");
    assert.match(tool(dir, "--create").text, /đã có v0\.2\.0/);
    assert.equal(git(dir, "rev-parse", "v0.2.0"), object);
    assert.equal(tool(dir, "--check").status, 0);
  });

  test("tag nhẹ đã có ở máy hoặc trên remote → từ chối, tag giữ nguyên", () => {
    const { dir, commit } = repo();
    git(dir, "tag", "v0.2.0", commit);
    assert.match(tool(dir, "--check").text, /tag nhẹ/);
    let r = tool(dir, "--create");
    assert.equal(r.status, 1);
    assert.match(r.text, /không dời, không ghi đè/);
    assert.equal(git(dir, "cat-file", "-t", "v0.2.0"), "commit");
    git(dir, "push", "-q", "origin", "refs/tags/v0.2.0");
    git(dir, "tag", "-d", "v0.2.0");
    r = tool(dir, "--create");
    assert.equal(r.status, 1);
    assert.match(r.text, /đã công bố trên origin/);
    assert.equal(git(dir, "tag"), "");
  });

  test("tag có chú thích nhưng trỏ sai commit → từ chối", () => {
    const { dir } = repo();
    git(dir, "tag", "-a", "v0.2.0", "-m", "sai", "HEAD");
    const r = tool(dir, "--create");
    assert.equal(r.status, 1);
    assert.match(r.text, /không trỏ commit phát hành/);
    const c = tool(dir, "--check", "v0.2.0");
    assert.equal(c.status, 1, c.text);
    assert.match(c.text, /không trỏ commit phát hành/);
  });

  test("kho shallow → từ chối mọi chế độ, không tạo tag (commit biên trông như commit phát hành)", () => {
    const { dir, remote } = repo();
    const shallow = path.join(path.dirname(dir), "shallow");
    git(path.dirname(dir), "clone", "-q", "--depth", "1", "--branch", "main", `file://${remote}`, shallow);
    for (const args of [[], ["--create"], ["--check"]]) {
      const r = tool(shallow, ...args);
      assert.equal(r.status, 2, r.text);
      assert.match(r.text, /git fetch --unshallow/);
    }
    assert.equal(git(shallow, "tag"), "");
  });

  test("tag ở máy chưa đẩy → nhắc lệnh đẩy; đã đẩy → không nhắc", () => {
    const { dir } = repo();
    tool(dir, "--create");
    for (const args of [[], ["--create"], ["--check"]]) {
      const r = tool(dir, ...args);
      assert.equal(r.status, 0, r.text);
      assert.match(r.text, /chưa đẩy.*git push origin refs\/tags\/v0\.2\.0/);
    }
    git(dir, "push", "-q", "origin", "refs/tags/v0.2.0");
    for (const args of [["--create"], ["--check"]]) {
      const r = tool(dir, ...args);
      assert.equal(r.status, 0, r.text);
      assert.doesNotMatch(r.text, /chưa đẩy/);
    }
  });

  test("tag ở máy khác tag đã công bố trên remote → từ chối, nói rõ remote là tag nhẹ", () => {
    const { dir, commit, remote } = repo();
    tool(dir, "--create");
    git(remote, "tag", "v0.2.0", commit);
    for (const args of [[], ["--create"], ["--check"]]) {
      const r = tool(dir, ...args);
      assert.equal(r.status, 1, r.text);
      assert.match(r.text, /đã công bố trên origin.*tag nhẹ/);
    }
    git(
      remote,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "tag",
      "-fam",
      "khác",
      "v0.2.0",
      commit,
    );
    const r = tool(dir, "--check");
    assert.equal(r.status, 1, r.text);
    assert.match(r.text, /đã công bố trên origin/);
    assert.doesNotMatch(r.text, /tag nhẹ/);
  });

  test("chạy từ thư mục con cho cùng kết quả như ở gốc kho", () => {
    const { dir, commit } = repo();
    const sub = path.join(dir, "sub");
    mkdirSync(sub);
    const r = tool(sub, "--create");
    assert.equal(r.status, 0, r.text);
    assert.equal(git(dir, "rev-parse", "v0.2.0^{commit}"), commit);
  });

  test("không đọc được remote → exit 2, không coi là chưa có tag", () => {
    const { dir } = repo();
    git(dir, "remote", "set-url", "origin", path.join(dir, "khong-co"));
    const r = tool(dir, "--create");
    assert.equal(r.status, 2);
    assert.match(r.text, /không đọc được tag/);
    assert.equal(git(dir, "tag"), "");
  });

  test("commit phát hành chưa lên main, package.json hoặc CHANGELOG lệch, manifest hỏng → từ chối", () => {
    const { dir } = repo();
    release(dir, "0.3.0");
    assert.match(tool(dir, "--create").text, /chưa nằm trên origin\/main/);
    release(dir, "0.4.0", "0.3.0");
    assert.match(tool(dir, "--create").text, /khác manifest/);
    release(dir, "0.5.0", "0.5.0", "0.4.0");
    assert.match(tool(dir, "--create").text, /CHANGELOG\.md chưa có/);
    release(dir, "khong-phai-semver");
    assert.match(tool(dir, "--create").text, /không có phiên bản SemVer/);
    assert.equal(git(dir, "tag"), "");
  });

  test("dùng sai cờ → exit 2", () => {
    const { dir } = repo();
    assert.equal(tool(dir, "--create", "--check").status, 2);
    assert.equal(tool(dir, "v0.2.0").status, 2);
    assert.equal(tool(dir, "--la").status, 2);
  });
});
