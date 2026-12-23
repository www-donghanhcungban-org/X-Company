// check:github — ruleset trên GitHub khớp `.github/rulesets/main.json` (BASE-REPO-008, BASE-GATE-007/019, WF-GIT-002).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
// @ts-expect-error -- script .mjs thuần JS, không có khai báo kiểu
import * as GS from "../../scripts/check-github-settings.mjs";

const file = JSON.parse(readFileSync(".github/rulesets/main.json", "utf8"));
const has = (out: string[], pred: (e: string) => boolean): boolean => out.some(pred);
const clone = () => JSON.parse(JSON.stringify(file));

describe("diffRuleset", () => {
  test("khớp kể cả khi GitHub trả khoá theo thứ tự khác", () => {
    const live = clone();
    live.conditions = {
      ref_name: { exclude: file.conditions.ref_name.exclude, include: file.conditions.ref_name.include },
    };
    live.rules = [...live.rules].reverse();
    const rsc = live.rules.find((r: { type: string }) => r.type === "required_status_checks");
    rsc.parameters.required_status_checks = [...rsc.parameters.required_status_checks].reverse();
    assert.deepEqual(GS.diffRuleset(live, file), []);
  });

  test("chưa import → lỗi nêu cách sửa", () => {
    assert.match(GS.diffRuleset(null, file)[0], /chưa có ruleset/);
  });

  test("bypass, rule thiếu, tham số lệch, enforcement đều bị bắt", () => {
    const live = clone();
    live.enforcement = "evaluate";
    live.bypass_actors = [{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" }];
    live.rules = live.rules.filter((r: { type: string }) => r.type !== "non_fast_forward");
    const pr = live.rules.find((r: { type: string }) => r.type === "pull_request");
    pr.parameters.required_review_thread_resolution = false;
    const out: string[] = GS.diffRuleset(live, file);
    assert.equal(out.length, 4, out.join("\n"));
    assert.ok(has(out, (e) => e.startsWith("rule non_fast_forward: file có, GitHub thiếu")));
    assert.ok(has(out, (e) => e === "rule pull_request: tham số lệch"));
  });
});

describe("branchRuleWarnings — bước cảnh báo của gate so cả tham số (ci-phu-thuoc-6)", () => {
  type Rule = { type: string; parameters?: Record<string, unknown> };
  // Dạng trả về của GET /repos/<repo>/rules/branches/<nhánh>: danh sách phẳng, thêm ruleset_id… ở mỗi rule.
  const live = (): Rule[] => clone().rules.map((r: Rule) => ({ ...r, ruleset_id: 1 }));
  const warn = (r: unknown): string[] => GS.branchRuleWarnings(r, file);
  const param = (rules: Rule[], type: string) => rules.find((r) => r.type === type)!.parameters!;

  test("khớp (kể cả thứ tự khoá/required check khác) → không cảnh báo", () => {
    const r = live();
    const p = param(r, "required_status_checks");
    p.required_status_checks = [...(p.required_status_checks as unknown[])].reverse();
    assert.deepEqual(warn(r.reverse()), []);
  });

  test("tham số lệch → nêu rule, khoá, giá trị hai bên", () => {
    const r = live();
    param(r, "pull_request").required_review_thread_resolution = false;
    param(r, "required_status_checks").required_status_checks = [{ context: "quality" }];
    const out = warn(r);
    assert.equal(out.length, 2, out.join("\n"));
    assert.match(
      out.join("\n"),
      /pull_request: required_review_thread_resolution trên GitHub là false, file khai true/,
    );
    assert.match(out.join("\n"), /required_status_checks: required_status_checks .*gitleaks/);
  });

  test("thiếu rule → cảnh báo; hai ruleset cùng loại, một bản khớp là đủ", () => {
    assert.match(warn(live().filter((r) => r.type !== "deletion")).join(), /chưa có rule 'deletion'/);
    const weak = live().map((r) =>
      r.type === "pull_request"
        ? { ...r, parameters: { ...r.parameters, required_review_thread_resolution: false } }
        : r,
    );
    assert.deepEqual(warn([...weak, ...live()]), []);
  });

  test("API trả lỗi (không phải danh sách) → một cảnh báo không đọc được, không ném", () => {
    for (const bad of [{ message: "Not Found" }, null, "x"]) {
      const out = warn(bad);
      assert.equal(out.length, 1);
      assert.match(out[0]!, /không đọc được/);
    }
  });

  test("CLI --branch-rules đọc stdin, in ::warning::, luôn exit 0 (D-050); ci.yml gọi đúng lệnh", () => {
    const cli = (input: string) =>
      spawnSync("node", ["scripts/check-github-settings.mjs", "--branch-rules"], { input, encoding: "utf8" });
    const r = live();
    param(r, "pull_request").required_review_thread_resolution = false;
    const bad = cli(JSON.stringify(r));
    assert.equal(bad.status, 0, bad.stderr);
    assert.match(bad.stdout, /^::warning::.*required_review_thread_resolution/m);
    const broken = cli("không phải JSON");
    assert.equal(broken.status, 0, broken.stderr);
    assert.match(broken.stdout, /^::warning::.*không đọc được/m);
    assert.doesNotMatch(cli(JSON.stringify(live())).stdout, /::warning::/);
    assert.match(
      readFileSync(".github/workflows/ci.yml", "utf8"),
      /\| env -u GH_TOKEN node scripts\/check-github-settings\.mjs --branch-rules$/m,
    );
  });
});

describe("api — token không lọt ra argv/log", () => {
  test("token đi qua stdin; lỗi curl ném lại không chứa token hay dòng lệnh", () => {
    const token = "ghp_FAKESECRET123";
    let seen: { args: string[]; input: string } | undefined;
    const run = (_cmd: string, args: string[], opts: { input: string }) => {
      seen = { args, input: opts.input };
      throw Object.assign(new Error(`Command failed: curl ${args.join(" ")} ${opts.input}`), {
        status: 22,
        stderr: "curl: (22) The requested URL returned error: 404",
      });
    };
    assert.throws(
      () => GS.api("o/r", "/rulesets", token, run),
      (e: Error) => !e.message.includes(token) && /\/rulesets lỗi \(exit 22\): curl: \(22\)/.test(e.message),
    );
    assert.ok(seen !== undefined && !seen.args.join(" ").includes(token) && seen.input.includes(token));
  });
  test("không có token → không gửi header Authorization; trả JSON", () => {
    const run = (_c: string, _a: string[], opts: { input: string }) => {
      assert.equal(opts.input, "");
      return '{"enabled":true}';
    };
    assert.deepEqual(GS.api("o/r", "/private-vulnerability-reporting", "", run), { enabled: true });
  });
});

describe("strictOrPushMain (BASE-GATE-007 cách b)", () => {
  const nonStrict = {
    rules: [{ type: "required_status_checks", parameters: { strict_required_status_checks_policy: false } }],
  };
  test("strict=false cần CI chạy trên push vào main", () => {
    assert.deepEqual(
      GS.strictOrPushMain(nonStrict, "on:\n  push:\n    branches: [main]\n  pull_request:\n"),
      [],
    );
    assert.equal(GS.strictOrPushMain(nonStrict, "on:\n  pull_request:\n    branches: [main]\n").length, 1);
    const prFirst = "on:\n  pull_request:\n    branches: [main]\n  push:\n    branches: [main]\n\njobs:\n";
    assert.deepEqual(GS.strictOrPushMain(nonStrict, prFirst), []);
    assert.equal(
      GS.strictOrPushMain(nonStrict, "on:\n  pull_request:\njobs:\n  push:\n    branches: [main]\n").length,
      1,
    );
  });
  test("strict=true đủ; thiếu required_status_checks → lỗi; ci.yml thật đạt", () => {
    const strict = {
      rules: [{ type: "required_status_checks", parameters: { strict_required_status_checks_policy: true } }],
    };
    assert.deepEqual(GS.strictOrPushMain(strict, ""), []);
    assert.equal(GS.strictOrPushMain({ rules: [] }, "").length, 1);
    assert.deepEqual(GS.strictOrPushMain(file, readFileSync(".github/workflows/ci.yml", "utf8")), []);
  });
});
