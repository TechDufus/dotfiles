#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
root="$(mktemp -d "${TMPDIR:-/tmp}/omp-council-tool.XXXXXX")"
trap 'rm -rf "$root"' EXIT
bun_bin="$(command -v bun)"
home="$root/home"
agent="$home/.omp/agent"
mkdir -p "$agent/skills" "$home/.local/bin" "$root/bin" "$root/work"
ln -s "$repo_root/modules/omp/skills/council" "$agent/skills/council"

env -i HOME="$home" TMPDIR="$root" PATH="$root/bin:/usr/bin:/bin" \
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 "$bun_bin" - "$root" <<'TS'
import { mock } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, open, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const icons = { "status.pending": "○", "status.running": "↻", "icon.intelligence": "◈", "tool.write": "✎", "status.done": "✓", "status.error": "×", "status.aborted": "■" };
mock.module("@oh-my-pi/pi-tui/theme/runtime", () => ({ currentTheme: () => ({ symbols: { preset: "unicode", symbol: key => icons[key] } }) }));
const mockMake = (type, props, key) => ({ type, props, key });
const mockRt = { jsx: mockMake, jsxs: mockMake };
mock.module("@oh-my-pi/pi-tui", () => mockRt);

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
await writeFile(join(home, ".local/bin", "omp-codex"), noProvider, { mode: 0o700 });
await writeFile(join(bin, "acpx"), `#!/bin/sh
set -eu
while [ "$#" -gt 0 ] && [ "$1" != '--agent' ]; do shift; done
case "$2" in
  *'/omp-codex"'*) member=omp-codex; model='openai-codex/gpt-6.2-sol'; thinking='max' ;;
  *'/agy" "acp"'*) member=agy; model='gemini-4-neon'; thinking='xhigh' ;;
  *) exit 98 ;;
esac
dir="$(dirname "$0")"
printf '%s\\n' "$member" >> "$dir/calls"
printf '%s' "$2" > "$dir/agent-$member"
cat > "$dir/input-$member"
trap 'exit 130' INT
printf '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"s-%s","configOptions":[{"id":"model","category":"model","currentValue":"%s"},{"id":"thinking","category":"thought_level","currentValue":"%s"}]}}\\n' "$member" "$model" "$thinking"
printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-%s","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"tracing lock order"}}}}\\n' "$member"
if [ -p "$dir/gate-$member" ]; then read -r release < "$dir/gate-$member"; fi
[ "$member" = omp-codex ] || exit 37
printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Independent report from %s"}}}}\\n' "$member" "$member"
printf '{"jsonrpc":"2.0","id":2,"result":{"stopReason":"end_turn","usage":{"totalTokens":900},"cost":{"amount":0.02}}}\\n'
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
const { renderCouncilCall, renderCouncilResult } = await import(pathToFileURL(join(home, ".omp/agent/skills/council/render.ts")).href);
// Supply just the registration boundary; all selection, Git, and dispatch are real.
const schema = new Proxy(() => schema, { get: () => schema });
const zod = schema;
const hooks = new Map();
const entries = [];
let toolDef, present;
registerReviewTool({
  zod,
  on(name, fn) { hooks.set(name, fn); },
  appendEntry(customType, data) { entries.push(structuredClone({ type: "custom", customType, data })); },
  registerTool(tool) { if (tool.name === "council_review") toolDef = tool; },
  registerTranscriptPresenter(fn) { present = fn; },
});
assert.ok(toolDef?.execute, "OMP exposes the council review tool");
assert.equal(toolDef.loadMode, "essential", "council_review stays a top-level tool rather than a bash tool command");
assert.equal(toolDef.mergeCallAndResult, true, "council_review merges call and result into one native view");
assert.equal(typeof toolDef.renderCall, "function");
assert.equal(typeof toolDef.renderResult, "function");
const execute = toolDef.execute;
const brief = "Check lock order\twith literal \u001b[31m and \\t.";
const params = { target: { kind: "working" }, access: "packet", brief, context: [{ path: "caller.txt", start: 2, end: 2 }] };
const block = result => ({ type: "toolCall", toolName: "council_review", result });
const visibleRows = result => present(block(result)).compact.rows.map(row => row.map(span => span.t).join(""));
let nextCall = 0;
async function dispatch(overrides = {}, signal = new AbortController().signal, request = params) {
  const callId = `fixture-${++nextCall}`;
  const controller = new AbortController();
  const progress = [], frames = [];
  const reasoning = Promise.withResolvers();
  let receipt, completion, shutdown = false;
  receipt = await execute(callId, request, signal, undefined, {
    cwd: repo, mode: "tui", agent: { kind: "main" }, hasUI: true, toolContext: { hasUI: true },
    sessionManager: { async saveArtifact() { return undefined; } },
    startAsyncJob(label, run) {
      const jobId = `job-${nextCall}`;
      completion = run({
        jobId, signal: controller.signal, isShutdown: () => shutdown,
        async reportProgress(text) {
          progress.push(text);
          if (text.includes("omp-codex: Reasoning")) reasoning.resolve();
        },
      });
      return jobId;
    },
    ...overrides,
    ui: {
      refreshTranscript(ids) {
        if (receipt && ids.includes(callId)) {
          frames.push({ rows: visibleRows(receipt), tree: toolDef.renderResult(receipt, { expanded: false }) });
        }
      },
      custom() { assert.fail("council_review must dispatch directly without a blocking approval overlay"); },
      confirm() { assert.fail("council_review must not open a confirmation dialog"); },
    },
  });
  return {
    receipt, completion, progress, frames, reasoning: reasoning.promise,
    cancel() { controller.abort(); },
    shutdown() { shutdown = true; controller.abort(); },
  };
}
async function invoke(...args) {
  const { receipt, completion, progress, frames } = await dispatch(...args);
  if (!completion) return { receipt, output: receipt.content[0].text };
  const output = await completion;
  return { receipt, output, progress, frames, details: entries.at(-1).data.card };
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

const unavailable = await invoke({ startAsyncJob: undefined });
assert.match(unavailable.output, /background jobs/i);
await assert.rejects(() => invoke({ startAsyncJob() { throw new Error("job limit reached"); } }), /job limit/);
assert.deepEqual(await calls(), [], "unavailable or full job managers never launch unowned reviewers");

// Block a real ACP child in its thinking phase. Forcing the queue aborts the
// turn; only the job's own controller should stop this child.
const gate = join(bin, "gate-omp-codex");
assert.equal(Bun.spawnSync(["mkfifo", gate]).exitCode, 0);
const pipe = await open(gate, "r+");
const deadline = setTimeout(() => { throw new Error("Timed out waiting for gated ACP review"); }, 8000);
const single = { ...params, members: ["omp-codex"] };
try {
  const turn = new AbortController();
  const live = await dispatch({}, turn.signal, single);
  assert.match(live.receipt.content[0].text, /proc:\/\/job-\d+/);
  await live.reasoning;
  turn.abort("Interrupted by user");
  assert.match((await invoke()).output, /already in progress/);
  assert.match(present(block(live.receipt)).compact.label, /proc:\/\/job-\d+/);
  await pipe.write("continue\n");
  assert.match(await live.completion, /Independent report from omp-codex/);
  assert.deepEqual(await calls(), ["omp-codex"], "redirecting the lead never dispatches a replacement");

  const cancelled = await dispatch({}, undefined, single);
  await cancelled.reasoning;
  cancelled.cancel();
  assert.match(await cancelled.completion, /omp-codex: cancelled/);
  assert.match(visibleRows(cancelled.receipt)[0], /Cancelled/);

  const closing = await dispatch({}, undefined, single);
  await closing.reasoning;
  const beforeShutdown = entries.length;
  closing.shutdown();
  await closing.completion;
  assert.equal(entries.length, beforeShutdown, "a closing job cannot write into a different session");
} finally {
  clearTimeout(deadline);
  await pipe.close();
  await unlink(gate);
}
await writeFile(ledger, "");

const result = await invoke({}, undefined, { ...params, cabinet: "deep", members: [] });
assert.deepEqual(await calls(), ["agy", "omp-codex"]);
assert.equal(result.details?.cabinet, "deep", "empty strict-mode members array preserves named cabinet");
assert.equal(result.details?.scope?.kind, "working");
const codexInput = await readFile(join(bin, "input-omp-codex"), "utf8");
const agyInput = await readFile(join(bin, "input-agy"), "utf8");
assert.equal(codexInput, agyInput, "all reviewers receive the identical frozen packet");
assert.ok(codexInput.startsWith(brief), "packet begins with the brief");
assert.match(codexInput, /^\+frozen diff fixture$/m);
assert.match(codexInput, /^selected caller marker$/m);

const reportText = result.output;
assert.match(reportText, /^Council reports \(1\/2 done\):/m);
assert.match(reportText, /^- omp-codex: inline \(1 line, 33 B\)$/m);
assert.match(reportText, /^- agy: failed — /m);
assert.match(reportText, /^## Report: omp-codex\n\nIndependent report from omp-codex$/m);
assert.deepEqual(result.details?.reports, { "omp-codex": "Independent report from omp-codex" });
assert.doesNotMatch(JSON.stringify(result), /selected caller marker|frozen diff fixture/);
assert.match(result.progress[0], /^omp-codex: Queued\nagy: Queued$/);
assert.ok(result.progress.some(text => text.includes("Reviewing · openai-codex/gpt-6.2-sol")), "job progress includes model and phase");
assert.equal(result.details?.stage, "done");
assert.equal(result.details?.members?.[0]?.status, "done");
assert.equal(result.details?.members?.[0]?.model, "openai-codex/gpt-6.2-sol");
assert.equal(result.details?.members?.[0]?.thinking, "thinkingMax");
assert.equal(result.details?.members?.[0]?.tokens, 900);
assert.equal(result.details?.members?.[0]?.cost, 0.02);
assert.equal(result.details?.members?.[1]?.status, "failed");

assert.equal(present({ ...block(result.receipt), toolName: "task" }), undefined, "other tools keep their own presentation");
assert.equal(present(block(emptyResult.receipt)), undefined, "no-dispatch messages remain visible");
assert.deepEqual(visibleRows(result.receipt).map(row => row.trim().split(/\s+/)), [
  ["✓", "omp-codex", "Done", "·", "openai-codex/gpt-6.2-sol"], ["×", "agy", "Failed", "·", "gemini-4-neon"],
]);
assert.match(present(block(result.receipt)).compact.label, /2\/2 settled/);
assert.deepEqual(result.frames.at(-1).rows, visibleRows(result.receipt), "job completion refreshes the original tool card");

// Verify native TSP node rendering (call, waiting, thinking, final collapsed/expanded, and fallback text).
const callTree = renderCouncilCall({ brief: "Check\tlock\u001b[31m order", cabinet: "deep", target: { kind: "pr", pr: "pr://team/repo/12" } }, mockRt);
assert.equal(callTree.type, "col");
assert.doesNotMatch(JSON.stringify(callTree), /\u001b/, "rendered call sanitizes control characters");
assert.match(JSON.stringify(callTree), /team\/repo\/12/);
const defaultCallTree = renderCouncilCall({ target: params.target }, mockRt);
assert.match(JSON.stringify(defaultCallTree), /default cabinet.*working changes/);

const waitingTree = result.frames.find(frame => frame.rows.some(row => /^↻ .*Reviewing · \S+/.test(row)))?.tree;
assert.ok(waitingTree, "show live activity and the reported model");
const waitingAgents = waitingTree.props.children.slice(1);
assert.ok(waitingAgents.some(a => a.props.task === "Reviewing" && /Waiting for model response/.test(a.props.tool?.intent)), "waiting phase renders reviewing activity");

const runningTree = result.frames.find(frame => frame.rows.some(row => row.includes("Reasoning")))?.tree;
assert.ok(runningTree, "captured live thinking progress snapshot");

// Strict-mode empty/null option handling and conflict rejection.
await assert.rejects(
  () => invoke({}, undefined, { ...params, cabinet: "deep", members: ["omp-codex"] }),
  /Choose a cabinet or a nonempty list/,
);
await writeFile(ledger, "");
const memberOnly = await invoke({}, undefined, { ...params, cabinet: "", members: ["omp-codex"] });
assert.deepEqual(await calls(), ["omp-codex"]);
assert.equal(memberOnly.details?.cabinet, undefined);
await writeFile(ledger, "");
const strictDefault = await invoke({}, undefined, { ...params, cabinet: null, members: [] });
assert.deepEqual(await calls(), ["agy", "omp-codex"]);
assert.equal(strictDefault.details?.cabinet, undefined);
assert.equal(runningTree.type, "col");
const runningHeader = runningTree.props.children[0];
assert.equal(runningHeader.type, "row");
const [headerTitle, ...headerBadges] = runningHeader.props.children;
assert.equal(headerTitle.props.grow, 1);
assert.equal(headerTitle.props.shrink, 1);
assert.equal(headerTitle.props.basis, 0);
assert.equal(headerTitle.props.truncate, "end");
assert.ok(headerBadges.length > 0 && headerBadges.every(b => b.props.shrink === 0), "status badges must never shrink to 0 under long scopes");
const runningAgents = runningTree.props.children.slice(1);
assert.deepEqual(runningAgents.map(a => a.type), ["agent", "agent"]);
assert.deepEqual(runningAgents.map(a => a.key), ["omp-codex", "agy"]);
assert.ok(runningAgents.some(a => a.props.tool?.name === "find" && /Thinking/.test(a.props.tool?.intent)), "running thinking row renders line-2 activity");

const collapsedTree = toolDef.renderResult(result.receipt, { expanded: false, isPartial: false });
const [doneAgent, failedAgent] = collapsedTree.props.children.slice(1);
assert.equal(doneAgent.props.status, "done");
assert.equal(doneAgent.props.model, "openai-codex/gpt-6.2-sol");
assert.equal(doneAgent.props.thinking, "thinkingMax");
assert.equal(doneAgent.props.stats.tokens, 900);
assert.equal(doneAgent.props.stats.cost, 0.02);
assert.equal(doneAgent.props.collapsible, true);
assert.equal(doneAgent.props.collapsed, true);
assert.equal(doneAgent.props.children.type, "md");
assert.equal(doneAgent.props.children.props.text, "Independent report from omp-codex");
assert.equal(failedAgent.props.status, "failed");
assert.equal(failedAgent.props.collapsible, undefined);
assert.match(failedAgent.props.task, /exit 37/);

hooks.get("session_switch")({}, { agent: { kind: "main" }, sessionManager: { getBranch: () => [] } });
assert.equal(present(block(result.receipt)), undefined, "other sessions do not inherit council reports");
hooks.get("session_start")({}, { agent: { kind: "main" }, sessionManager: { getBranch: () => entries } });
const expandedTree = toolDef.renderResult(result.receipt, { expanded: true, isPartial: false });
assert.equal(expandedTree.props.children[1].props.collapsed, false);
assert.equal(expandedTree.props.children[1].props.children.props.text, "Independent report from omp-codex");

// TUI expansion reads from details.reports even if content[0].text was truncated/elided,
// and still falls back to legacy JSON content[0].text for older transcripts without details.reports.
const truncatedContentResult = { ...result, content: [{ type: "text", text: "[truncated middle elision]" }] };
const resilientTree = renderCouncilResult(truncatedContentResult, { expanded: true, isPartial: false }, mockRt);
assert.equal(resilientTree.props.children[1].props.children.props.text, "Independent report from omp-codex");

const { reports: _droppedReports, ...legacyDetails } = result.details;
const legacyResult = {
  content: [{ type: "text", text: JSON.stringify([{ member: "omp-codex", report: "Legacy JSON report" }]) }],
  details: legacyDetails,
};
const legacyTree = renderCouncilResult(legacyResult, { expanded: true, isPartial: false }, mockRt);
assert.equal(legacyTree.props.children[1].props.children.props.text, "Legacy JSON report");

const plainTree = renderCouncilResult({ content: [{ type: "text", text: "Council review cancelled. Nothing was sent." }] }, { expanded: false, isPartial: false }, mockRt);
assert.equal(plainTree.type, "text");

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
  assert.equal(topicResult.details?.scope?.kind, "topic");
  assert.equal(topicResult.details?.scope?.head, undefined);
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

const topicCallTree = renderCouncilCall({ target: { kind: "topic" }, brief: "Brainstorm" }, mockRt);
assert.match(JSON.stringify(topicCallTree), /default cabinet.*topic/);
const topicRepoCallTree = renderCouncilCall({ target: { kind: "topic", repo: "sub" } }, mockRt);
assert.match(JSON.stringify(topicRepoCallTree), /topic in sub/);

// Large multi-member reports (>50 KB combined) persist each member's report to its own local://<id>.log
// artifact so council_review stays tiny and never triggers OMP's 50 KB spill or Spotlight truncation.
const bigLine = "Finding detail line with concrete file path and rationale — 0123456789abcdef.";
const codexBigReport = Array.from({ length: 400 }, (_, i) => `${i + 1}. omp-codex: ${bigLine}`).join("\n");
const agyBigReport = Array.from({ length: 420 }, (_, i) => `${i + 1}. agy: ${bigLine}`).join("\n");
assert.ok(Buffer.byteLength(codexBigReport) + Buffer.byteLength(agyBigReport) > 60 * 1024);
await writeFile(join(bin, "report-omp-codex.txt"), codexBigReport);
await writeFile(join(bin, "report-agy.txt"), agyBigReport);
await writeFile(join(bin, "acpx"), `#!/bin/sh
set -eu
while [ "$#" -gt 0 ] && [ "$1" != '--agent' ]; do shift; done
case "$2" in
  *'/omp-codex"'*) member=omp-codex; model='openai-codex/gpt-6.2-sol'; thinking='max' ;;
  *'/agy" "acp"'*) member=agy; model='gemini-4-neon'; thinking='xhigh' ;;
  *) exit 98 ;;
esac
dir="$(dirname "$0")"
cat > /dev/null
printf '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"s-%s","configOptions":[{"id":"model","category":"model","currentValue":"%s"},{"id":"thinking","category":"thought_level","currentValue":"%s"}]}}\\n' "$member" "$model" "$thinking"
"${process.execPath}" -e '
  const text = await Bun.file(process.argv[1]).text();
  const member = process.argv[2];
  console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-" + member, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } }));
' "$dir/report-$member.txt" "$member"
printf '{"jsonrpc":"2.0","id":2,"result":{"stopReason":"end_turn","usage":{"totalTokens":1200},"cost":{"amount":0.04}}}\\n'
`, { mode: 0o700 });

const storedArtifacts = new Map();
let nextArtifactId = 10;
const artifactResult = await invoke({
  sessionManager: {
    async saveArtifact(content) {
      const id = String(nextArtifactId++);
      storedArtifacts.set(id, content);
      return id;
    },
  },
}, undefined, { target: { kind: "topic" }, access: "packet", brief: "Architecture review", cabinet: "deep" });

assert.equal(storedArtifacts.size, 2, "each completed member report is saved as its own artifact");
assert.equal(storedArtifacts.get("10"), codexBigReport);
assert.equal(storedArtifacts.get("11"), agyBigReport);
const artifactText = artifactResult.output;
assert.ok(Buffer.byteLength(artifactText, "utf8") < 1024, "artifact-backed tool output stays tiny (<1 KB)");
assert.match(artifactText, /^Council reports \(2\/2 done\):/m);
assert.match(artifactText, /^- omp-codex: local:\/\/10\.log \(400 lines, /m);
assert.match(artifactText, /^- agy: local:\/\/11\.log \(420 lines, /m);
assert.match(artifactText, /Read every saved `local:\/\/<id>\.log` report in parallel before synthesizing\./);
assert.doesNotMatch(artifactText, /Finding detail line/, "saved report bodies are not duplicated inline");

const artifactTree = toolDef.renderResult(artifactResult.receipt, { expanded: true, isPartial: false });
assert.equal(artifactTree.props.children[1].props.children.props.text, codexBigReport);
assert.equal(artifactTree.props.children[2].props.children.props.text, agyBigReport);

// Partial saveArtifact failure falls back cleanly to multi-line inline for the unsaved member only.
let saveCalls = 0;
const partialSaveResult = await invoke({
  sessionManager: {
    async saveArtifact(content) {
      saveCalls++;
      if (saveCalls === 1) return "20";
      throw new Error("disk full");
    },
  },
}, undefined, { target: { kind: "topic" }, access: "packet", brief: "Partial save test", cabinet: "deep" });
const partialText = partialSaveResult.output;
assert.match(partialText, /^- omp-codex: local:\/\/20\.log \(400 lines, /m);
assert.match(partialText, /^- agy: inline \(420 lines, /m);
assert.match(partialText, /^## Report: agy\n\n1\. agy: /m);
assert.doesNotMatch(partialText, /## Report: omp-codex/);
assert.equal(partialSaveResult.details?.reports?.["omp-codex"], codexBigReport);
assert.equal(partialSaveResult.details?.reports?.["agy"], agyBigReport);

console.log("council tool tests passed");
TS
