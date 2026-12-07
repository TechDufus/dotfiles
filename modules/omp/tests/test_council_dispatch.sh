#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
bun - "$repo_root/modules/omp/skills/council/review.ts" <<'TS'
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";

const { capturePacket, runCouncil } = await import(pathToFileURL(process.argv[2]).href);
const fixture = mkdtempSync(join(realpathSync("/tmp"), "omp council dispatch-"));
const repo = join(fixture, "workspace");
const home = join(fixture, "user home");
const bin = join(fixture, "bin");
const wrappers = join(home, ".local", "bin");
const cwd = process.cwd();
const bunDir = dirname(process.execPath);
const systemPath = `${bunDir}:/usr/bin:/bin`;
const local = (name: string) => join(repo, name);
const marker = join(fixture, "external-diff-ran");
const trapScript = join(fixture, "diff-probe");
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: { HOME: home, PATH: systemPath }, stdio: "pipe" });

try {
  for (const dir of [repo, home, bin, wrappers]) mkdirSync(dir, { recursive: true });
  git("init", "-q", "-b", "baseline");
  git("config", "user.name", "Council Fixture");
  git("config", "user.email", "council@example.invalid");
  writeFileSync(local("staged.txt"), "before-stage\n");
  writeFileSync(local("unstaged.txt"), "before-worktree\n");
  writeFileSync(local(".gitattributes"), "unstaged.txt diff=fixture filter=fixture\n");
  mkdirSync(local("test"));
  writeFileSync(local("caller.ts"), "// not requested\ncallUpdatedApi();\n");
  writeFileSync(local("test/caller.test.ts"), "assertApiContract();\n// not requested\n");
  writeFileSync(local(":(glob)*"), "literal path\n");
  writeFileSync(local("binary.dat"), Buffer.from([1, 0, 2]));
  writeFileSync(local("large.txt"), "x".repeat(2 * 1024 * 1024 + 1));
  writeFileSync(join(fixture, "outside.txt"), "never read outside\n");
  symlinkSync("../outside.txt", local("link.txt"));
  git("add", ".");
  git("commit", "-qm", "Initial snapshot");
  writeFileSync(local("base-only.txt"), "independent upstream change\n");
  git("add", "base-only.txt");
  git("commit", "-qm", "Upstream advance");
  git("switch", "-q", "-c", "feature", "HEAD^");
  writeFileSync(local("committed.txt"), "committed branch change\n");
  git("add", "committed.txt");
  git("commit", "-qm", "Feature advance");
  assert.equal(await capturePacket(repo, undefined, [], "Review the changes."), "");
  writeFileSync(local("staged.txt"), "staged change\n");
  git("add", "staged.txt");
  writeFileSync(local("unstaged.txt"), "unstaged change\n");
  writeFileSync(local("untracked.txt"), "never leave the repo\n");
  mkdirSync(local("subdir"));
  const gitlink = git("rev-parse", "HEAD").toString().trim();
  mkdirSync(local("gitlink"));
  git("update-index", "--add", "--cacheinfo", `160000,${gitlink},gitlink`);
  writeFileSync(trapScript, `#!/bin/sh\ntouch '${marker}'\ncat\n`, { mode: 0o700 });
  const diffProbe = `'${trapScript}'`;
  git("config", "diff.external", diffProbe);
  git("config", "diff.fixture.textconv", diffProbe);
  git("config", "filter.fixture.clean", diffProbe);

  process.env.HOME = home;
  process.env.PATH = `${bin}:${systemPath}`;
  const brief = "Look for regressions; $(touch FOCUS_INJECTION) 'quotes' 雪\n--approve-all";
  const againstHead = await capturePacket(local("subdir"), undefined, [], brief);
  assert.match(againstHead, /^\+staged change$/m);
  assert.match(againstHead, /^\+unstaged change$/m);
  assert.doesNotMatch(againstHead, /committed\.txt|base-only\.txt|untracked\.txt/);
  const packet = await capturePacket(local("subdir"), "baseline", [
    { path: "caller.ts", start: 2, end: 2 },
    { path: "test/caller.test.ts", start: 1, end: 1 },
    { path: ":(glob)*", start: 1, end: 1 },
  ], brief);
  assert.ok(packet.startsWith(`${brief}\n`));
  assert.match(packet, /^\+committed branch change$/m);
  assert.match(packet, /^\+staged change$/m);
  assert.match(packet, /^\+unstaged change$/m);
  assert.doesNotMatch(packet, /base-only\.txt|untracked\.txt/);
  assert.ok(packet.includes('Context "caller.ts":2-2 (index):\ncallUpdatedApi();\n'));
  assert.ok(packet.includes('Context "test/caller.test.ts":1-1 (index):\nassertApiContract();\n'));
  assert.ok(packet.includes('Context ":(glob)*":1-1 (index):\nliteral path\n'));
  assert.doesNotMatch(packet, /not requested/);
  const base = git("rev-parse", "baseline").toString().trim();
  const prExcerpt = (path: string) => capturePacket(local("subdir"), base, [{ path, start: 1, end: 1 }], brief, gitlink);
  assert.ok((await prExcerpt(":(glob)*")).includes("literal path\n"));
  for (const path of ["link.txt", "test", "untracked.txt"]) {
    await assert.rejects(() => prExcerpt(path), /not a tracked regular file.*PR head/i);
  }
  await assert.rejects(() => capturePacket(repo, undefined, [], brief, gitlink), /full base and head commit IDs/i);
  await assert.rejects(() => capturePacket(repo, base, [], brief, "feature"), /full base and head commit IDs/i);
  await assert.rejects(() => capturePacket(repo, base, [], brief, "f".repeat(40)), /cannot resolve council head/i);
  const excerpt = (path: string, start = 1, end = start) => capturePacket(repo, undefined, [{ path, start, end }], brief);
  await assert.rejects(() => capturePacket(repo, "--output=ARGUMENT_INJECTION", [], brief), /base.*commit/i);
  for (const path of ["link.txt", "untracked.txt", "test", "missing.txt", "gitlink"]) {
    await assert.rejects(() => excerpt(path), /not a tracked regular file.*Git index/i);
  }
  for (const path of ["../outside.txt", join(fixture, "outside.txt"), "test/../caller.ts"]) {
    await assert.rejects(() => excerpt(path), /invalid repo-relative context path/i);
  }
  await assert.rejects(() => excerpt("caller.ts", 0), /invalid context line range/i);
  await assert.rejects(() => excerpt("caller.ts", 1, 3), /exceeds the line count/i);
  await assert.rejects(() => excerpt("binary.dat"), /binary/i);
  await assert.rejects(() => excerpt("large.txt"), /2 MiB review limit/i);
  await assert.rejects(() => capturePacket(repo, undefined, [], "雪".repeat(699_000)), /2 MiB review limit/i);
  await assert.rejects(() => capturePacket(repo, undefined, [], "x".repeat(2 * 1024 * 1024)), /2 MiB review limit/i);
  writeFileSync(local("caller.ts"), "not the index version\n");
  const indexPacket = await excerpt("caller.ts", 2);
  assert.ok(indexPacket.includes('Context "caller.ts":2-2 (index):\ncallUpdatedApi();\n'));
  assert.equal(existsSync(marker), false, "Git ran an external diff, textconv, or clean driver");

  // Real lookups: an executable in HOME is preferred over a same-named PATH executable,
  // and project PATH entries cannot provide the acpx runner or underlying omp.
  // Tool installations can have their own Git root (for example Homebrew).
  git("init", "-q", bin);
  for (const file of [join(bin, "omp"), join(bin, "omp-codex"), ...["omp-codex", "omp-muse", "omp-cancel"].map(name => join(wrappers, name))]) {
    writeFileSync(file, "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  }
  writeFileSync(join(bin, "acpx"), `#!/usr/bin/env bun
import { dirname, join } from "node:path";
import { readdirSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const at = (key) => args[args.indexOf(key) + 1];
const agent = at("--agent");
const member = agent.match(/\\/(omp(?:-[a-z]+)?)" /)?.[1];
if (!member) process.exit(91);
const resultDir = dirname(dirname(process.argv[1]));
const state = { args, pid: process.pid, cwd: process.cwd(), entries: readdirSync(process.cwd()),
  prompt: Buffer.from(await Bun.stdin.arrayBuffer()).toString("base64"),
  inheritedControl: Object.keys(process.env).filter(key => ["PI_CONFIG_FILES", "PI_CODING_AGENT_DIR", "ACPX_PERF_METRICS_FILE", "NODE_OPTIONS"].includes(key)),
  mcp: JSON.parse(readFileSync(at("--mcp-config"), "utf8")),
  settings: Bun.YAML.parse(readFileSync(agent.match(/"--config" "([^"]+)"/)[1], "utf8")),
};
const recordPath = join(resultDir, member + ".json");
writeFileSync(recordPath + ".tmp", JSON.stringify(state));
renameSync(recordPath + ".tmp", recordPath);
if (member === "omp-cancel") {
  setInterval(() => {}, 1000);
} else {
  // Each reviewer must get as far as receiving the prompt before anyone can report.
  for (let i = 0; i < 200 && ["omp", "omp-codex", "omp-muse"].some(m => !existsSync(join(resultDir, m + ".json"))); ++i) {
    await Bun.sleep(10);
  }
  if (["omp", "omp-codex", "omp-muse"].some(m => !existsSync(join(resultDir, m + ".json")))) process.exit(92);
  if (member === "omp-muse") {
    console.log("partial report must not be kept");
    console.error("PRIVATE_TEST_DIAGNOSTIC");
    process.exit(3);
  }
  console.log(member + " completed independent review");
}
`, { mode: 0o700 });

  mkdirSync(local(".omp"));
  writeFileSync(local(".omp/config.yml"), "advisor: {enabled: true}\n");
  writeFileSync(local(".acpxrc.json"), '{"defaultPermissions":"approve-all"}');
  writeFileSync(local("acpx"), "#!/bin/sh\nexit 90\n", { mode: 0o700 });
  writeFileSync(local("omp"), "#!/bin/sh\nexit 90\n", { mode: 0o700 });
  process.chdir(repo);
  process.env.PATH = `.:${repo}:${bin}:${systemPath}`;
  process.env.TMPDIR = repo;
  process.env.PI_CONFIG_FILES = local(".omp/config.yml");
  process.env.PI_CODING_AGENT_DIR = local(".omp");
  process.env.ACPX_PERF_METRICS_FILE = local("acpx-leak.log");
  process.env.NODE_OPTIONS = "--require=./arbitrary-code.cjs";

  // Mutate the working tree after capture; approval applies to the frozen packet only.
  writeFileSync(local("unstaged.txt"), "a newer change after preview\n");
  const rejected = await runCouncil(["omp-codex"], "x".repeat(2 * 1024 * 1024 + 1));
  assert.match(rejected[0].error, /2 MiB review limit/i);
  assert.equal(existsSync(join(fixture, "omp-codex.json")), false);
  const reports = await runCouncil(["omp-codex", "omp-muse", "omp", "omp-missing", "omp;touch INJECTION"], packet);
  assert.deepEqual(reports.map(result => result.member), ["omp-codex", "omp-muse", "omp", "omp-missing", "omp;touch INJECTION"]);
  assert.equal(reports[0].report, "omp-codex completed independent review", reports[0].error);
  assert.equal(reports[2].report, "omp completed independent review", reports[2].error);
  assert.match(reports[1].error, /timed out/i);
  assert.equal(reports[1].report, undefined);
  assert.match(reports[3].error, /~\/\.local\/bin\/omp-missing/);
  assert.match(reports[4].error, /invalid.*reviewer/i);
  assert.doesNotMatch(JSON.stringify(reports), /PRIVATE_TEST_DIAGNOSTIC|partial report/);

  const record = (member: string) => JSON.parse(readFileSync(join(fixture, `${member}.json`), "utf8"));
  const expectedBytes = Buffer.from(packet, "utf8");
  for (const member of ["omp-codex", "omp-muse", "omp"]) {
    const { args, cwd: work, entries, prompt, inheritedControl, mcp, settings } = record(member);
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    const agent = value("--agent");
    assert.deepEqual(Buffer.from(prompt, "base64"), expectedBytes, `${member} did not receive exactly the frozen packet`);
    assert.equal(value("--cwd"), work);
    assert.equal(relative(repo, work).startsWith("../"), true, "reviewer stayed inside checkout");
    assert.deepEqual(entries, [], "reviewer cwd contains project inputs");
    assert.equal(existsSync(work), false, "completed reviewer cwd not removed");
    assert.deepEqual(inheritedControl, [], "project-owned launch overrides reached the runner");
    assert.ok(agent.startsWith(`"${join(member === "omp" ? bin : wrappers, member)}" `), "runner selected the wrong wrapper");
    assert.ok(agent.includes('"--mode" "acp"'));
    for (const flag of ["--no-tools", "--no-extensions", "--no-context-files", "--no-rules", "--no-skills", "--no-title", "--offline"]) {
      assert.ok(agent.includes(`"${flag}"`), `missing agent restriction ${flag}`);
    }
    assert.equal(value("--format"), "quiet");
    for (const flag of ["--deny-all", "--no-fs", "--no-terminal"]) assert.ok(args.includes(flag));
    assert.deepEqual(JSON.parse(value("--permission-policy")), { defaultAction: "deny" });
    assert.deepEqual(args.slice(-3), ["exec", "--file", "-"]);
    assert.ok(Number(value("--timeout")) > 0);
    assert.equal(value("--prompt-retries"), "0");
    assert.deepEqual(mcp.mcpServers, []);
    assert.deepEqual(settings.mcp.acpServers, []);
    assert.equal(settings.advisor.enabled, false);
    assert.equal(settings.retry.modelFallback, false);
    assert.equal(settings.telemetry.otlpExportEnabled, false);
    assert.equal(Object.hasOwn(settings, "defaultThinkingLevel"), false, "council must preserve configured reviewer effort");
    assert.doesNotMatch(agent, /"--thinking(?:=|")/, "council must not pin reviewer effort on the command line");
  }

  const controller = new AbortController();
  const running = runCouncil(["omp-cancel"], packet, controller.signal);
  for (let i = 0; i < 200 && !existsSync(join(fixture, "omp-cancel.json")); i++) await Bun.sleep(10);
  const started = existsSync(join(fixture, "omp-cancel.json"));
  controller.abort();
  const [cancelled] = await running;
  assert.ok(started, "cancellation case never reached the runner");
  assert.deepEqual(Buffer.from(record("omp-cancel").prompt, "base64"), expectedBytes);
  assert.match(cancelled.error, /cancelled/i);
  assert.equal(cancelled.report, undefined);
  assert.equal(existsSync(record("omp-cancel").cwd), false, "cancelled reviewer cwd not removed");
  assert.throws(() => process.kill(record("omp-cancel").pid, 0), { code: "ESRCH" });
} finally {
  process.chdir(cwd);
  rmSync(fixture, { recursive: true, force: true });
}
TS
