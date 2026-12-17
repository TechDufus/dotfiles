#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
root="$(mktemp -d "${TMPDIR:-/tmp}/omp-council-tool.XXXXXX")"
trap 'rm -rf "$root"' EXIT
bun_bin="$(command -v bun)"
home="$root/home"
agent="$home/.omp/agent"
mkdir -p "$agent/skills" "$agent/overlays" "$root/bin" "$root/work"
ln -s "$repo_root/modules/omp/skills/council" "$agent/skills/council"

env -i HOME="$home" TMPDIR="$root" PATH="$root/bin:/usr/bin:/bin" \
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 "$bun_bin" - "$root" <<'TS'
import assert from "node:assert/strict";
import { mkdir, open, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2];
const home = process.env.HOME;
const repo = join(root, "work");
const bin = join(root, "bin");
const roster = join(home, ".omp/agent/cabinets.yml");
const standard = "default: deep\ncabinets: {deep: [omp-codex, agy]}\n";
const ledger = join(bin, "calls");
await writeFile(ledger, "");
await writeFile(roster, standard);
const noProvider = "#!/bin/sh\nexit 99\n";
await writeFile(join(bin, "omp"), noProvider, { mode: 0o700 });
await writeFile(join(bin, "agy"), noProvider, { mode: 0o700 });
await writeFile(join(home, ".omp/agent/overlays/codex.yml"), "modelRoles: {default: fixture/codex}\n");
await writeFile(join(bin, "acpx"), `#!/bin/sh
set -eu
while [ "$#" -gt 0 ] && [ "$1" != '--agent' ]; do shift; done
case "$2" in
  *'/omp" '*) member=omp-codex; model='openai-codex/gpt-6.2-sol'; thinking='max' ;;
  *'/agy" "acp"'*) member=agy; model='gemini-4-neon'; thinking='xhigh' ;;
  *) exit 98 ;;
esac
dir="$(dirname "$0")"
printf '%s\\n' "$member" >> "$dir/calls"
printf '%s\\n' "$$" > "$dir/pid-$member"
printf '%s' "$2" > "$dir/agent-$member"
cat > "$dir/input-$member"
trap 'exit 130' INT
printf '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"s-%s","configOptions":[{"id":"model","category":"model","currentValue":"%s"},{"id":"thinking","category":"thought_level","currentValue":"%s"}]}}\\n' "$member" "$model" "$thinking"
printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-%s","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"tracing lock order"}}}}\\n' "$member"
if [ -p "$dir/gate-$member" ]; then read -r release < "$dir/gate-$member"; fi
if [ -f "$dir/big" ]; then
  "${process.execPath}" -e '
    const text = process.argv[1] + ": " + "long report line\\n".repeat(4000) + "last finding";
    console.log(JSON.stringify({method:"session/update",params:{update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}}));
  ' "$member"
else
  [ "$member" = omp-codex ] || exit 37
  printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Independent report from %s"}}}}\\n' "$member" "$member"
fi
printf '{"jsonrpc":"2.0","id":2,"result":{"stopReason":"end_turn","usage":{"inputTokens":750,"outputTokens":150,"totalTokens":900},"cost":{"amount":0.02}}}\\n'
`, { mode: 0o700 });

const tracked = join(repo, "tracked.txt");
const git = (...args) => {
  const result = Bun.spawnSync(["git", ...args], { cwd: repo, stderr: "pipe" });
  assert.equal(result.exitCode, 0, `git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
};
process.chdir(repo);
git("init", "-q", "-b", "main");
await writeFile(tracked, "baseline diff fixture\n");
await writeFile(join(repo, "caller.txt"), "not selected\nselected caller marker\n");
git("add", ".");
git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "baseline");

const { registerReviewTool } = await import(pathToFileURL(join(home, ".omp/agent/skills/council/tool.ts")).href);
const schema = new Proxy(() => schema, { get: () => schema });
const hooks = new Map();
let execute;
registerReviewTool({
  zod: schema,
  on(name, fn) { hooks.set(name, fn); },
  registerTool(tool) { if (tool.name === "council_review") execute = tool.execute; },
});
const brief = "Check lock order\twith literal \u001b[31m and \\t.";
const params = { target: { kind: "working" }, access: "packet", brief, context: [{ path: "caller.txt", start: 2, end: 2 }] };
let nextCall = 0;
async function dispatch(overrides = {}, signal = new AbortController().signal, request = params, rejectMember = "") {
  const callId = `fixture-${++nextCall}`;
  const agents = new Map();
  const ctx = {
    cwd: repo, agent: { kind: "main" }, sessionManager: { getSessionId: () => callId },
    async startAgent(spec, run) {
      if (spec.name === rejectMember) throw new Error("job limit reached");
      const id = `Native${agents.size + 1}`;
      const jobId = `job-${id}`;
      const controller = new AbortController();
      const reasoning = Promise.withResolvers();
      const activity = [], messages = [];
      const completion = run({
        id, jobId, signal: controller.signal,
        append: message => messages.push(message),
        setActivity(line) {
          activity.push(line);
          if (line.startsWith("Reasoning")) reasoning.resolve();
        },
      });
      completion.catch(() => {});
      agents.set(spec.name, { id, jobId, controller, activity, messages, completion, reasoning: reasoning.promise });
      return { id, jobId };
    },
    cancelAsyncJob(id) {
      for (const agent of agents.values()) if (agent.jobId === id) agent.controller.abort();
    },
    ...overrides,
  };
  const receipt = await execute(callId, request, signal, undefined, ctx);
  return { output: receipt.content[0].text, agents, ctx };
}
async function invoke(...args) {
  const result = await dispatch(...args);
  await Promise.allSettled([...result.agents.values()].map(agent => agent.completion));
  return result;
}
const calls = async () => (await readFile(ledger, "utf8")).trim().split("\n").filter(Boolean).sort();

const emptyResult = await invoke(); // Clean tracked checkout.
assert.match(emptyResult.output, /No tracked changes/i);
assert.deepEqual(await calls(), []);

await writeFile(tracked, "frozen diff fixture\n");
const subResult = await invoke({ agent: { kind: "sub" } });
assert.match(subResult.output, /main session/i);
assert.deepEqual(await calls(), [], "subagents cannot dispatch council reviews");

const aborted = new AbortController();
aborted.abort();
const cancelResult = await invoke({}, aborted.signal);
assert.match(cancelResult.output, /cancelled/i);
assert.deepEqual(await calls(), [], "aborted calls do not launch reviewers");

const unavailable = await invoke({ startAgent: undefined });
assert.match(unavailable.output, /native agent support/i);
const full = await invoke({ startAgent() { throw new Error("job limit reached"); } });
assert.match(full.output, /No reviewers started/);
assert.deepEqual(await calls(), [], "unavailable or full job managers never launch unowned reviewers");

const partial = await invoke({}, undefined, params, "agy");
assert.match(partial.output, /agy: not started.*job limit/);
assert.match(await partial.agents.get("omp-codex").completion, /Independent report/);
assert.deepEqual(await calls(), ["omp-codex"]);
await writeFile(ledger, "");

// Hold both ACP processes across a forced turn interruption. Stopping one native
// job must not kill its sibling or drop the remaining agent's transcript.
const gate = join(bin, "gate-omp-codex");
const otherGate = join(bin, "gate-agy");
for (const file of [gate, otherGate]) assert.equal(Bun.spawnSync(["mkfifo", file]).exitCode, 0);
const pipe = await open(gate, "r+");
const otherPipe = await open(otherGate, "r+");
const deadline = setTimeout(() => { throw new Error("Timed out waiting for gated ACP review"); }, 8000);
try {
  const turn = new AbortController();
  const live = await dispatch({}, turn.signal);
  const codex = live.agents.get("omp-codex"), agy = live.agents.get("agy");
  assert.match(live.output, /omp-codex: agent:\/\/Native1/);
  assert.match(live.output, /agy: agent:\/\/Native2/);
  await Promise.all([codex.reasoning, agy.reasoning]);
  turn.abort("Interrupted by user");
  assert.match((await invoke({ sessionManager: live.ctx.sessionManager })).output, /already in progress/);
  assert.ok(codex.activity.some(line => /Reasoning.*openai-codex\/gpt-6.2-sol.*max/.test(line)));
  agy.controller.abort();
  await assert.rejects(agy.completion, { name: "AbortError" });
  assert.deepEqual(agy.messages, []);
  const pid = Number(await readFile(join(bin, "pid-agy"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  await pipe.write("continue\n");
  const report = await codex.completion;
  assert.match(report, /Independent report from omp-codex/);
  assert.deepEqual(await calls(), ["agy", "omp-codex"], "forcing guidance did not replace either reviewer");
  assert.equal(codex.messages[0].content[0].text, report);
  assert.equal(codex.messages[0].usage.totalTokens, 900);
  assert.equal(codex.messages[0].usage.cost.total, 0.02);
  assert.doesNotMatch(JSON.stringify(codex.messages), /tracing lock order|selected caller marker|frozen diff fixture/);
} finally {
  clearTimeout(deadline);
  await pipe.close();
  await otherPipe.close();
  await unlink(gate);
  await unlink(otherGate);
}
await writeFile(ledger, "");

const result = await invoke({}, undefined, { ...params, cabinet: "deep", members: [] });
assert.deepEqual(await calls(), ["agy", "omp-codex"]);
assert.match(result.output, /Council deep/);
const codexInput = await readFile(join(bin, "input-omp-codex"), "utf8");
const agyInput = await readFile(join(bin, "input-agy"), "utf8");
assert.equal(codexInput, agyInput, "all reviewers receive the identical frozen packet");
assert.ok(codexInput.startsWith(brief), "packet begins with the brief");
assert.match(codexInput, /^\+frozen diff fixture$/m);
assert.match(codexInput, /^selected caller marker$/m);

await assert.rejects(result.agents.get("agy").completion, /exit 37/);
assert.deepEqual(result.agents.get("agy").messages, []);
assert.doesNotMatch(result.output, /selected caller marker|frozen diff fixture/);

// A named branch is not a base for the dirty current checkout.
await writeFile(ledger, "");
const mergeBase = git("rev-parse", "HEAD");
git("switch", "-q", "-c", "topic");
await writeFile(tracked, "branch change\n");
git("add", "tracked.txt");
git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "topic");
const head = git("rev-parse", "HEAD");
git("switch", "-q", "main");
await writeFile(join(repo, "caller.txt"), "base-only change\nbase-only excerpt\n");
git("add", "caller.txt");
git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base advanced independently");
await writeFile(join(repo, "caller.txt"), "unrelated staged\nunrelated staged excerpt\n");
git("add", "caller.txt");
await writeFile(tracked, "unrelated unstaged\n");
const branch = await invoke({}, undefined, { ...params, target: { kind: "branch", branch: "topic", base: "main" } });
const branchPacket = await readFile(join(bin, "input-omp-codex"), "utf8");
assert.match(branchPacket, /^\+branch change$/m);
assert.match(branchPacket, /^selected caller marker$/m, "excerpt comes from the topic head");
assert.doesNotMatch(branchPacket, /base-only|unrelated staged|unrelated unstaged/);
assert.ok(branchPacket.includes(mergeBase) && branchPacket.includes(head));
assert.ok(branch.output.includes(head), "the lead receives the actual reviewed revision");
assert.equal(git("branch", "--show-current"), "main");
await writeFile(ledger, "");
await assert.rejects(() => invoke({}, undefined, { ...params, target: { kind: "branch", branch: "absent", base: "main" } }));
assert.deepEqual(await calls(), [], "an unresolved branch never dispatches a working-tree review");
await assert.rejects(() => invoke({}, undefined, { ...params, access: "source" }), /ovnfs/);
assert.deepEqual(await calls(), [], "unavailable source access must not fall back to packet-only dispatch");

// Topic mode works without a Git repository (packet-only) and injects simplification principles without PR review rules.
const plainDir = join(root, "plain");
await mkdir(plainDir, { recursive: true });
await writeFile(join(plainDir, "acpx"), "#!/bin/sh\nexit 97\n", { mode: 0o700 });
const prevPath = process.env.PATH;
process.env.PATH = `${plainDir}:${prevPath}`;
try {
  await writeFile(ledger, "");
  const emptyTopic = await invoke({ cwd: plainDir }, undefined, { target: { kind: "topic" }, access: "packet", brief: "   " });
  assert.match(emptyTopic.output, /Provide a brief/i);
  assert.deepEqual(await calls(), []);
  await assert.rejects(
    () => invoke({ cwd: plainDir }, undefined, { target: { kind: "topic" }, access: "packet", brief: "x".repeat(2 * 1024 * 1024 + 1) }),
    /2 MiB packet limit/i,
  );
  assert.deepEqual(await calls(), []);
  const topicBrief = "Compare event-driven vs polling designs; keep the simplest primitive.";
  const topicResult = await invoke({ cwd: plainDir }, undefined, { target: { kind: "topic" }, access: "packet", brief: topicBrief, members: ["omp-codex"] });
  assert.deepEqual(await calls(), ["omp-codex"], "topic council works outside Git and excludes session cwd executables from PATH");
  assert.equal(await readFile(join(bin, "input-omp-codex"), "utf8"), topicBrief);
  assert.match(topicResult.output, /Topic council\nAccess: packet/);
  const topicAgent = await readFile(join(bin, "agent-omp-codex"), "utf8");
  assert.match(topicAgent, /Simplification principles/);
  assert.doesNotMatch(topicAgent, /PR findings and GitHub conversations/);
} finally {
  process.env.PATH = prevPath;
}

// Repo-grounded topic pins HEAD (ignoring dirty edits) and refuses fallback when source access needs ovnfs.
await writeFile(ledger, "");
const groundedTopic = await invoke({}, undefined, {
  target: { kind: "topic" },
  access: "packet",
  brief: "Brainstorm simplifying caller handling",
  context: [{ path: "caller.txt", start: 2, end: 2 }],
  members: ["omp-codex"],
});
assert.deepEqual(await calls(), ["omp-codex"]);
const groundedInput = await readFile(join(bin, "input-omp-codex"), "utf8");
assert.match(groundedInput, /Council target: Topic/);
assert.match(groundedInput, /^base-only excerpt$/m, "topic excerpt comes from committed HEAD, not dirty index/worktree");
assert.doesNotMatch(groundedInput, /unrelated staged|unrelated unstaged|Tracked Git diff/);
assert.match(groundedTopic.output, /Topic council \(Topic\)\nHead: /);
await writeFile(ledger, "");
await assert.rejects(() => invoke({}, undefined, { target: { kind: "topic" }, access: "source", brief: "Inspect repo architecture" }), /ovnfs/);
assert.deepEqual(await calls(), []);

// The host owns artifact spill. It must get each full report separately.
await writeFile(join(bin, "big"), "");
const large = await invoke();
assert.doesNotMatch(large.output, /long report line/);
for (const [name, agent] of large.agents) {
  const report = await agent.completion;
  assert.equal(report, name + ": " + "long report line\n".repeat(4000) + "last finding");
  assert.equal(agent.messages[0].content[0].text, report);
}

assert.equal(Bun.spawnSync(["mkfifo", gate]).exitCode, 0);
const closingPipe = await open(gate, "r+");
try {
  const closing = await dispatch({}, undefined, { ...params, members: ["omp-codex"] });
  const agent = closing.agents.get("omp-codex");
  await agent.reasoning;
  const pid = Number(await readFile(join(bin, "pid-omp-codex"), "utf8"));
  await hooks.get("session_shutdown")({}, closing.ctx);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  await assert.rejects(agent.completion, { name: "AbortError" });
  assert.deepEqual(agent.messages, [], "no late report after session shutdown");
} finally {
  await closingPipe.close();
}
console.log("council native agent tests passed");
TS
