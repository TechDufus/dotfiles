#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
bun - "$repo_root/modules/omp/skills/council/review.ts" <<'TS'
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";

const entry = pathToFileURL(process.argv[2]);
const { runReviewer } = await import(entry.href);
const signal = new AbortController().signal;
const { capturePacket } = await import(new URL("./packet.ts", entry).href);
const { resolveTarget } = await import(new URL("./target.ts", entry).href);
const fixture = mkdtempSync(join(realpathSync("/tmp"), "omp council dispatch-"));
const repo = join(fixture, "workspace");
const home = join(fixture, "user home");
const bin = join(fixture, "bin");
const overlays = join(home, ".omp", "agent", "overlays");
const cwd = process.cwd();
const bunDir = dirname(process.execPath);
const systemPath = `${bunDir}:/usr/bin:/bin`;
const local = (name: string) => join(repo, name);
const marker = join(fixture, "external-diff-ran");
const trapScript = join(fixture, "diff-probe");
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: { HOME: home, PATH: systemPath }, stdio: "pipe" });

try {
  for (const dir of [repo, home, bin, overlays]) mkdirSync(dir, { recursive: true });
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
  const working = await resolveTarget(local("subdir"), { kind: "working" }, mkdtempSync(join(fixture, "target-")));
  const againstHead = await capturePacket(working, [], brief);
  assert.match(againstHead, /^\+staged change$/m);
  assert.match(againstHead, /^\+unstaged change$/m);
  assert.doesNotMatch(againstHead, /committed\.txt|base-only\.txt|untracked\.txt/);
  const packet = await capturePacket(working, [
    { path: "caller.ts", start: 2, end: 2 },
    { path: "test/caller.test.ts", start: 1, end: 1 },
    { path: ":(glob)*", start: 1, end: 1 },
  ], brief);
  assert.ok(packet.startsWith(`${brief}\n`));
  assert.match(packet, /^\+staged change$/m);
  assert.match(packet, /^\+unstaged change$/m);
  assert.doesNotMatch(packet, /base-only\.txt|untracked\.txt/);
  assert.ok(packet.includes('Context "caller.ts":2-2 (head):\ncallUpdatedApi();\n'));
  assert.ok(packet.includes('Context "test/caller.test.ts":1-1 (head):\nassertApiContract();\n'));
  assert.ok(packet.includes('Context ":(glob)*":1-1 (head):\nliteral path\n'));
  assert.doesNotMatch(packet, /not requested/);
  const excerpt = (path: string, start = 1, end = start) => capturePacket(working, [{ path, start, end }], brief);
  for (const path of ["link.txt", "untracked.txt", "test", "missing.txt", "gitlink"]) {
    await assert.rejects(() => excerpt(path), /not a tracked regular file.*pinned head/i);
  }
  for (const path of ["../outside.txt", join(fixture, "outside.txt"), "test/../caller.ts"]) {
    await assert.rejects(() => excerpt(path), /invalid repo-relative context path/i);
  }
  await assert.rejects(() => excerpt("caller.ts", 0), /invalid context line range/i);
  await assert.rejects(() => excerpt("caller.ts", 1, 3), /exceeds the line count/i);
  await assert.rejects(() => excerpt("binary.dat"), /binary/i);
  await assert.rejects(() => excerpt("large.txt"), /2 MiB packet limit/i);
  await assert.rejects(() => capturePacket(working, [], "雪".repeat(699_000)), /2 MiB packet limit/i);
  await assert.rejects(() => capturePacket(working, [], "x".repeat(2 * 1024 * 1024)), /2 MiB packet limit/i);
  writeFileSync(local("caller.ts"), "changed after capture\n");
  assert.ok((await excerpt("caller.ts", 2)).endsWith("callUpdatedApi();\n"));

  // Source mode pages a complete large patch instead of sending an incomplete inline diff.
  writeFileSync(local("staged.txt"), "large patch line\n".repeat(135_000) + "last patch marker\n");
  const large = await resolveTarget(repo, { kind: "working" }, mkdtempSync(join(fixture, "large-")));
  await assert.rejects(() => capturePacket(large, [], brief), /2 MiB packet limit/i);
  const diffFile = join(fixture, "changes.patch");
  const sourcePacket = await capturePacket(large, [], brief, diffFile);
  assert.ok(sourcePacket.includes("input=patch") && !sourcePacket.includes("last patch marker"));
  assert.match(readFileSync(diffFile, "utf8"), /^\+last patch marker$/m);
  assert.equal(existsSync(marker), false, "Git ran an external diff, textconv, or clean driver");

  // Model overlays and wrappers both link into the checkout when reviewing dotfiles itself.
  // The launcher may read model data but must never execute the linked scripts.
  git("init", "-q", bin);
  for (const name of ["omp", "agy", "omp-sol"]) {
    writeFileSync(join(bin, name), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  }
  const wrappers = join(home, ".local", "bin");
  mkdirSync(wrappers, { recursive: true });
  for (const name of ["astra", "sol", "muse", "grok", "claude", "claude-fable", "cancel", "oversize", "cancelled"]) {
    writeFileSync(local(`omp-${name}`), "#!/bin/sh\nexit 90\n", { mode: 0o700 });
    symlinkSync(local(`omp-${name}`), join(wrappers, `omp-${name}`));
    writeFileSync(local(`${name}.yml`), `modelRoles: {default: fixture/${name}:high}\n`);
    symlinkSync(local(`${name}.yml`), join(overlays, `${name}.yml`));
  }
  symlinkSync(new URL("../../overlays/reset.yml", entry), join(overlays, "reset.yml"));
  writeFileSync(join(overlays, "unsafe.yml"), "modelRoles: {default: fixture/unsafe}\nmcp: {acpServers: [untrusted]}\n");
  writeFileSync(join(bin, "acpx"), `#!/usr/bin/env bun
import { dirname, join } from "node:path";
import { readdirSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const at = (key) => args[args.indexOf(key) + 1];
const agent = at("--agent");
const configs = [...agent.matchAll(/"--config" "([^"]+)"/g)].map(match => Bun.YAML.parse(readFileSync(match[1], "utf8")));
const profiles = configs.slice(0, -1);
const model = profiles.at(-1)?.modelRoles.default;
const member = model ? "omp-" + model.split("/")[1].split(":")[0] : agent.match(/\\/(omp|agy)" /)?.[1];
if (!member) process.exit(91);
const resultDir = dirname(dirname(process.argv[1]));
const promptText = Buffer.from(await Bun.stdin.arrayBuffer());
const addDir = agent.match(/"--add-dir" "([^"]+)"/)?.[1];
const state = { args, pid: process.pid, cwd: process.cwd(), entries: readdirSync(process.cwd()),
  prompt: promptText.toString("base64"),
  inheritedControl: Object.keys(process.env).filter(key => ["PI_CONFIG_FILES", "PI_CODING_AGENT_DIR", "ACPX_PERF_METRICS_FILE", "NODE_OPTIONS"].includes(key)),
  mcp: JSON.parse(readFileSync(at("--mcp-config"), "utf8")),
  profiles, settings: configs.at(-1),
  ...(addDir ? { agyAddDir: addDir, agyAgent: readFileSync(join(addDir, ".agents", "agents", "council-reviewer.md"), "utf8") } : {}),
};
const recordPath = join(resultDir, member + ".json");
writeFileSync(recordPath + ".tmp", JSON.stringify(state));
renameSync(recordPath + ".tmp", recordPath);
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: 1 } });
if (member === "agy") {
  send({
    jsonrpc: "2.0",
    id: 1,
    result: {
      sessionId: "sess-agy",
      configOptions: [
        { id: "model", category: "model", currentValue: "gemini-4-neon" },
        { id: "thought_level", category: "thought_level", currentValue: "high" },
      ],
    },
  });
  send({
    jsonrpc: "2.0",
    id: 2,
    result: {
      configOptions: [
        { id: "model", category: "model", currentValue: "gemini-4-neon" },
        { id: "thought_level", category: "thought_level", currentValue: "xhigh" },
      ],
    },
  });
} else {
  send({
    jsonrpc: "2.0",
    id: 1,
    result: {
      sessionId: "sess-" + member,
      configOptions: [
        { id: "model", category: "model", currentValue: "provider/" + member + "-model" },
        { id: "thinking", category: "thought_level", currentValue: member === "omp-sol" ? "max" : "high" },
      ],
    },
  });
}
// Echo outbound session/prompt (including large packets) exactly as real acpx --format json does.
send({
  jsonrpc: "2.0",
  id: 3,
  method: "session/prompt",
  params: { sessionId: "sess-" + member, prompt: [{ type: "text", text: promptText.toString("utf8") }] },
});
if (member === "omp-cancel") {
  setInterval(() => {}, 1000);
} else if (member === "omp-oversize") {
  const chunk = "a".repeat(300_000);
  for (let i = 0; i < 5; i++) {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-oversize", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } } } });
  }
  send({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });
} else if (member === "omp-cancelled") {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-cancelled", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial cancelled text" } } } });
  send({ jsonrpc: "2.0", id: 3, result: { stopReason: "cancelled" } });
} else {
  // Each reviewer must get as far as receiving the prompt before anyone can report.
  if (["omp", "omp-sol", "omp-muse", "agy"].includes(member)) {
    for (let i = 0; i < 200 && ["omp", "omp-sol", "omp-muse", "agy"].some(m => !existsSync(join(resultDir, m + ".json"))); ++i) {
      await Bun.sleep(10);
    }
    if (["omp", "omp-sol", "omp-muse", "agy"].some(m => !existsSync(join(resultDir, m + ".json")))) process.exit(92);
  }
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-" + member, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "checking invariants" } } } });
  if (member === "omp-muse") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-muse", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial report must not be kept" } } } });
    send({ jsonrpc: "2.0", id: 3, error: { code: -32000, message: "PRIVATE_ACP_ERROR_SECRET" } });
    console.error("PRIVATE_TEST_DIAGNOSTIC");
    process.exit(3);
  }
  // Split a multi-byte UTF-8 NDJSON line across two stdout writes to verify byte-safe line framing.
  const lineBuf = Buffer.from(JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "sess-" + member,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: member + " completed independent review 雪" } },
    },
  }) + "\\n", "utf8");
  const snowAt = lineBuf.indexOf(Buffer.from("雪", "utf8"));
  process.stdout.write(lineBuf.subarray(0, snowAt + 1));
  await Bun.sleep(5);
  process.stdout.write(lineBuf.subarray(snowAt + 1));
  if (member === "agy") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-agy", update: { sessionUpdate: "usage_update", size: 1048576, used: 1400, _meta: { antigravity: { turnUsage: { inputTokens: 1700, outputTokens: 450, totalTokens: 2150 } } } } } });
    send({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn", usage: { inputTokens: 1700, outputTokens: 450, totalTokens: 2150 } } });
  } else {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-" + member, update: { sessionUpdate: "usage_update", size: 64000, used: 1800, cost: { amount: 0.04, currency: "USD" } } } });
    send({ jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn", usage: { inputTokens: 1500, outputTokens: 320, totalTokens: 1820 }, cost: { amount: 0.05, currency: "USD" } } });
  }
}
`, { mode: 0o700 });

  mkdirSync(local(".omp"));
  writeFileSync(local(".omp/config.yml"), "advisor: {enabled: true}\n");
  writeFileSync(local(".acpxrc.json"), '{"defaultPermissions":"approve-all"}');
  writeFileSync(local("acpx"), "#!/bin/sh\nexit 90\n", { mode: 0o700 });
  writeFileSync(local("omp"), "#!/bin/sh\nexit 90\n", { mode: 0o700 });
  writeFileSync(local("agy"), "#!/bin/sh\nexit 90\n", { mode: 0o700 });
  process.chdir(repo);
  process.env.PATH = `.:${repo}:${bin}:${systemPath}`;
  process.env.TMPDIR = repo;
  process.env.PI_CONFIG_FILES = local(".omp/config.yml");
  process.env.PI_CODING_AGENT_DIR = local(".omp");
  process.env.ACPX_PERF_METRICS_FILE = local("acpx-leak.log");
  process.env.NODE_OPTIONS = "--require=./arbitrary-code.cjs";

  // Mutate the working tree after capture; approval applies to the frozen packet only.
  writeFileSync(local("unstaged.txt"), "a newer change after preview\n");
  const rejected = await runReviewer("omp-sol", Buffer.alloc(2 * 1024 * 1024 + 1), { signal });
  assert.match(rejected.error, /2 MiB review limit/i);
  assert.equal(existsSync(join(fixture, "omp-sol.json")), false);
  const progressEvents: Array<Record<string, unknown>> = [];
  const expectedBytes = Buffer.from(packet, "utf8");
  const members = ["omp-sol", "omp-muse", "omp", "agy", "omp-missing", "omp;touch INJECTION", "omp-unsafe", "omp-grok", "omp-claude-fable", "omp-astra"];
  const reports = await Promise.all(members.map(member => runReviewer(member, expectedBytes, {
    signal, onProgress: event => progressEvents.push({ member, ...event }),
  })));
  assert.equal(reports[0].report, "omp-sol completed independent review 雪", reports[0].error);
  assert.equal(reports[2].report, "omp completed independent review 雪", reports[2].error);
  assert.equal(reports[3].report, "agy completed independent review 雪", reports[3].error);
  assert.match(reports[1].error, /timed out/i);
  assert.equal(reports[1].report, undefined);
  assert.match(reports[4].error, /overlays.*omp-missing/);
  assert.match(reports[5].error, /invalid.*reviewer/i);
  assert.match(reports[6].error, /overlays.*omp-unsafe/);
  assert.equal(existsSync(join(fixture, "omp-unsafe.json")), false, "non-model settings must not reach ACP");
  assert.match(reports[7].report, /omp-grok completed/);
  assert.match(reports[8].report, /omp-claude-fable completed/);
  assert.doesNotMatch(JSON.stringify(reports), /PRIVATE_TEST_DIAGNOSTIC|PRIVATE_ACP_ERROR_SECRET|partial report/);
  assert.doesNotMatch(JSON.stringify(progressEvents), /PRIVATE_TEST_DIAGNOSTIC|PRIVATE_ACP_ERROR_SECRET/);

  const agyEvents = progressEvents.filter(e => e.member === "agy");
  assert.ok(agyEvents.some(e => e.phase === "waiting"), "agy progress should observe session/new waiting phase");
  assert.ok(agyEvents.some(e => e.phase === "thinking"), "agy progress should observe agent_thought_chunk");
  assert.ok(agyEvents.some(e => e.phase === "writing"), "agy progress should observe agent_message_chunk");
  const agyDone = agyEvents.at(-1);
  assert.equal(agyDone?.model, "gemini-4-neon");
  assert.equal(agyDone?.thinking, "xhigh");
  assert.equal(reports[3].usage.totalTokens, 2150);

  const codexEvents = progressEvents.filter(e => e.member === "omp-sol");
  assert.ok(codexEvents.some(e => e.phase === "waiting"), "progress should observe session/new waiting phase");
  assert.ok(codexEvents.some(e => e.phase === "thinking"), "progress should observe agent_thought_chunk");
  assert.ok(codexEvents.some(e => e.phase === "writing"), "progress should observe agent_message_chunk");
  const codexDone = codexEvents.at(-1);
  assert.equal(codexDone?.model, "provider/omp-sol-model");
  assert.equal(codexDone?.thinking, "max");
  assert.deepEqual(reports[0].usage, { input: 1500, output: 320, totalTokens: 1820, cacheRead: 0, cacheWrite: 0 });
  assert.equal(reports[0].cost, 0.05);

  // Reviewers use the logins of the profile that supplied the roster, and no other.
  const launch = (member: string) => {
    const { args } = JSON.parse(readFileSync(join(fixture, `${member}.json`), "utf8"));
    return args[args.indexOf("--agent") + 1];
  };
  assert.doesNotMatch(launch("omp-astra"), /"--profile"/);
  const workAgent = join(home, ".omp", "profiles", "work", "agent");
  mkdirSync(workAgent, { recursive: true });
  writeFileSync(join(workAgent, "cabinets.yml"), "default: core\ncabinets: {core: [omp-astra]}\n");
  const plain = readFileSync(join(fixture, "omp-astra.json"));
  process.env.OMP_PROFILE = "work";
  assert.match((await runReviewer("omp-astra", expectedBytes, { signal })).report, /omp-astra completed/);
  assert.match(launch("omp-astra"), /omp" "--profile" "work" "--config"/);
  process.env.OMP_PROFILE = "local";
  assert.match((await runReviewer("omp-astra", expectedBytes, { signal })).report, /omp-astra completed/);
  assert.doesNotMatch(launch("omp-astra"), /"--profile"/);
  delete process.env.OMP_PROFILE;
  writeFileSync(join(fixture, "omp-astra.json"), plain);

  const prRules = readFileSync(new URL("../review-triage/PR-REVIEW.md", entry), "utf8").trim();
  const simplifyRules = readFileSync(new URL("../simplify/SIMPLIFY.md", entry), "utf8").trim();
  const record = (member: string) => JSON.parse(readFileSync(join(fixture, `${member}.json`), "utf8"));
  const defaults = member => record(member).profiles.map(profile => profile.modelRoles.default);
  assert.deepEqual(defaults("omp"), []);
  assert.deepEqual(defaults("omp-astra"), [null, "fixture/astra:high"]);
  assert.deepEqual(defaults("omp-sol"), [null, "fixture/astra:high", "fixture/sol:high"]);
  assert.deepEqual(defaults("omp-grok"), [null, "fixture/grok:high"]);
  assert.deepEqual(defaults("omp-claude-fable"), [null, "fixture/claude:high", "fixture/claude-fable:high"]);
  for (const member of ["omp-astra", "omp-sol", "omp-muse", "omp", "omp-grok", "omp-claude-fable"]) {
    const { args, cwd: work, entries, prompt, inheritedControl, mcp, settings } = record(member);
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    const agent = value("--agent");
    assert.deepEqual(Buffer.from(prompt, "base64"), expectedBytes, `${member} did not receive exactly the frozen packet`);
    assert.equal(value("--cwd"), work);
    assert.equal(relative(repo, work).startsWith("../"), true, "reviewer stayed inside checkout");
    assert.deepEqual(entries, [], "reviewer cwd contains project inputs");
    assert.equal(existsSync(work), false, "completed reviewer cwd not removed");
    assert.deepEqual(inheritedControl, [], "project-owned launch overrides reached the runner");
    assert.ok(agent.startsWith(`"${join(bin, "omp")}" `), "only the trusted OMP executable may run");
    assert.ok(agent.includes('"--mode" "acp"'));
    for (const flag of ["--no-tools", "--no-extensions", "--no-context-files", "--no-rules", "--no-skills", "--no-title", "--offline"]) {
      assert.ok(agent.includes(`"${flag}"`), `missing agent restriction ${flag}`);
    }
    assert.ok(agent.includes(prRules), `${member} review mode missing shared PR review rules`);
    assert.ok(agent.includes(simplifyRules), `${member} review mode missing shared simplification principles`);
    assert.equal(value("--format"), "json");
    assert.ok(args.includes("--json-strict"));
    for (const flag of ["--deny-all", "--no-fs", "--no-terminal"]) assert.ok(args.includes(flag));
    assert.deepEqual(JSON.parse(value("--permission-policy")), { defaultAction: "deny" });
    assert.deepEqual(args.slice(-3), ["exec", "--file", "-"]);
    assert.equal(args.includes("--timeout"), false, "reviewers must not be killed by an arbitrary turn timeout");
    assert.equal(value("--prompt-retries"), "0");
    assert.deepEqual(mcp.mcpServers, []);
    assert.deepEqual(settings.mcp.acpServers, []);
    assert.equal(settings.advisor.enabled, false);
    assert.equal(settings.retry.modelFallback, false);
    assert.equal(settings.telemetry.otlpExportEnabled, false);
    assert.equal(Object.hasOwn(settings, "defaultThinkingLevel"), false, "council must preserve configured reviewer effort");
    assert.doesNotMatch(agent, /"--thinking(?:=|")/, "council must not pin reviewer effort on the command line");
  }

  const agyRec = record("agy");
  const agyVal = (flag: string) => agyRec.args[agyRec.args.indexOf(flag) + 1];
  const agyAgentCmd = agyVal("--agent");
  assert.deepEqual(Buffer.from(agyRec.prompt, "base64"), expectedBytes, "agy did not receive exactly the frozen packet");
  assert.equal(agyVal("--cwd"), agyRec.cwd);
  assert.equal(relative(repo, agyRec.cwd).startsWith("../"), true, "agy stayed inside checkout");
  assert.deepEqual(agyRec.entries, [], "agy cwd contains project inputs");
  assert.equal(existsSync(agyRec.cwd), false, "completed agy cwd not removed");
  assert.equal(existsSync(agyRec.agyAddDir), false, "completed agy agent dir not removed");
  assert.deepEqual(agyRec.inheritedControl, [], "project-owned launch overrides reached agy");
  assert.ok(agyAgentCmd.startsWith(`"${join(bin, "agy")}" "acp" "--stdio" `), "agy launcher must run agy acp --stdio from PATH outside repo");
  for (const flag of ["--disable-telemetry", "--include-default-customizations=false", "--add-dir", "--agent", "--log-file"]) {
    assert.ok(agyAgentCmd.includes(`"${flag}"`), `agy missing flag ${flag}`);
  }
  assert.ok(agyAgentCmd.includes('"--agent" "council-reviewer"'));
  assert.match(agyRec.agyAgent, /^tools: \[\]$/m, "agy custom agent must disable built-in tools");
  assert.ok(agyRec.agyAgent.includes(prRules), "agy review mode missing shared PR review rules");
  assert.ok(agyRec.agyAgent.includes(simplifyRules), "agy review mode missing shared simplification principles");
  assert.deepEqual(JSON.parse(agyVal("--permission-policy")), { defaultAction: "deny" });
  assert.deepEqual(agyRec.args.slice(-7), [
    "exec", "--config-option", "model=gemini-4-neon", "--config-option", "thought_level=xhigh", "--file", "-",
  ]);
  assert.deepEqual(agyRec.mcp.mcpServers, []);

  // Topic mode always injects simplification principles and omits PR review rules for both OMP and agy.
  const topic = Buffer.from("Brainstorm a simpler caching design");
  const [topicResult, agyTopicResult] = await Promise.all(["omp-sol", "agy"].map(member =>
    runReviewer(member, topic, { signal, mode: "topic" })));
  assert.equal(topicResult.report, "omp-sol completed independent review 雪", topicResult.error);
  assert.equal(agyTopicResult.report, "agy completed independent review 雪", agyTopicResult.error);
  const topicAgent = record("omp-sol").args[record("omp-sol").args.indexOf("--agent") + 1];
  assert.ok(topicAgent.includes(simplifyRules), "topic mode missing shared simplification principles");
  assert.equal(topicAgent.includes(prRules), false, "topic mode must not inject PR review rules");
  const agyTopicRec = record("agy");
  assert.ok(agyTopicRec.agyAgent.includes(simplifyRules), "agy topic mode missing shared simplification principles");
  assert.equal(agyTopicRec.agyAgent.includes(prRules), false, "agy topic mode must not inject PR review rules");

  // agy dispatches independently even when omp is absent from PATH, and fails cleanly when agy is missing.
  const agyOnlyBin = join(fixture, "agy-only-bin");
  mkdirSync(agyOnlyBin, { recursive: true });
  symlinkSync(join(bin, "acpx"), join(agyOnlyBin, "acpx"));
  symlinkSync(join(bin, "agy"), join(agyOnlyBin, "agy"));
  const savedPath = process.env.PATH;
  try {
    process.env.PATH = `${agyOnlyBin}:${systemPath}`;
    const soloAgy = await runReviewer("agy", topic, { signal });
    const missingOmp = await runReviewer("omp", topic, { signal });
    assert.equal(soloAgy.report, "agy completed independent review 雪", soloAgy.error);
    assert.match(missingOmp.error, /omp is not installed/i);
    rmSync(join(agyOnlyBin, "agy"));
    const missingAgy = await runReviewer("agy", topic, { signal });
    assert.match(missingAgy.error, /agy is not installed/i);
  } finally {
    process.env.PATH = savedPath;
  }

  // A >1 MiB review packet echoed in outbound session/prompt must not trip the 1 MiB report limit.
  const largeResult = await runReviewer("omp-sol", Buffer.alloc(1_300_000, "z"), { signal });
  assert.equal(largeResult.report, "omp-sol completed independent review 雪", largeResult.error);

  // Accumulated agent_message_chunk exceeding 1 MiB must still be rejected without partial output.
  const oversize = await runReviewer("omp-oversize", expectedBytes, { signal });
  assert.match(oversize.error, /1 MiB report limit/i);
  assert.equal(oversize.report, undefined);

  // An exit-0 cancelled stopReason must not keep partial text.
  const stopCancelled = await runReviewer("omp-cancelled", expectedBytes, { signal });
  assert.match(stopCancelled.error, /cancelled/i);
  assert.equal(stopCancelled.report, undefined);

  const controller = new AbortController();
  const running = runReviewer("omp-cancel", expectedBytes, { signal: controller.signal });
  for (let i = 0; i < 200 && !existsSync(join(fixture, "omp-cancel.json")); i++) await Bun.sleep(10);
  const started = existsSync(join(fixture, "omp-cancel.json"));
  controller.abort();
  const cancelled = await running;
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
