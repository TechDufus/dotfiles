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
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const icons = { "status.pending": "○", "status.running": "↻", "icon.intelligence": "◈", "tool.write": "✎", "status.done": "✓", "status.error": "×", "status.aborted": "■" };
mock.module("@oh-my-pi/pi-tui/theme/runtime", () => ({ currentTheme: () => ({ symbols: { preset: "unicode", symbol: key => icons[key] } }) }));

const root = process.argv[2];
const home = process.env.HOME;
const repo = join(root, "work");
const bin = join(root, "bin");
const roster = join(home, ".omp/agent/cabinets.yml");
const standard = "default: deep\ncabinets: {deep: [omp-codex, omp-google]}\n";
const ledger = join(bin, "calls");
await writeFile(ledger, "");
await writeFile(roster, standard);
const noProvider = "#!/bin/sh\nexit 99\n";
await writeFile(join(bin, "omp"), noProvider, { mode: 0o700 });
for (const name of ["omp-codex", "omp-google"]) {
  await writeFile(join(home, ".local/bin", name), noProvider, { mode: 0o700 });
}
await writeFile(join(bin, "acpx"), `#!/bin/sh
set -eu
while [ "$#" -gt 0 ] && [ "$1" != '--agent' ]; do shift; done
case "$2" in
  *'/omp-codex"'*) member=omp-codex; model='openai-codex/gpt-6.2-sol'; thinking='max' ;;
  *'/omp-google"'*) member=omp-google; model='cursor/gemini-4-neon'; thinking='xhigh' ;;
  *) exit 98 ;;
esac
dir="$(dirname "$0")"
printf '%s\\n' "$member" >> "$dir/calls"
printf '%s' "$2" > "$dir/agent-$member"
cat > "$dir/input-$member"
printf '{"jsonrpc":"2.0","id":1,"result":{"sessionId":"s-%s","configOptions":[{"id":"model","category":"model","currentValue":"%s"},{"id":"thinking","category":"thought_level","currentValue":"%s"}]}}\\n' "$member" "$model" "$thinking"
printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-%s","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"tracing lock order"}}}}\\n' "$member"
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
let toolDef, present;
registerReviewTool({
  zod,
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
const workingMessages = [];
const updates = [];
async function invoke(overrides = {}, signal = new AbortController().signal, request = params) {
  updates.length = 0;
  workingMessages.length = 0;
  return await execute("fixture-call", request, signal, partial => updates.push(partial), {
    cwd: repo, mode: "tui", agent: { kind: "main" }, hasUI: true, toolContext: { hasUI: true },
    ...overrides,
    ui: {
      setWorkingMessage(message) { workingMessages.push(message); },
      custom() { assert.fail("council_review must dispatch directly without a blocking approval overlay"); },
      confirm() { assert.fail("council_review must not open a confirmation dialog"); },
    },
  });
}
const calls = async () => (await readFile(ledger, "utf8")).trim().split("\n").filter(Boolean).sort();

const emptyResult = await invoke(); // Clean tracked checkout.
assert.match(emptyResult.content[0].text, /No tracked changes/i);
assert.deepEqual(await calls(), []);

await writeFile(tracked, "frozen diff fixture\n");
const subResult = await invoke({ agent: { kind: "sub" } });
assert.match(subResult.content[0].text, /main session/i);
assert.deepEqual(await calls(), [], "subagents cannot dispatch council reviews");

const aborted = new AbortController();
aborted.abort();
const cancelResult = await invoke({}, aborted.signal);
assert.match(cancelResult.content[0].text, /cancelled/i);
assert.deepEqual(await calls(), [], "aborted calls do not launch reviewers");

const result = await invoke({}, undefined, { ...params, cabinet: "deep", members: [] });
assert.deepEqual(await calls(), ["omp-codex", "omp-google"]);
assert.equal(result.details?.cabinet, "deep", "empty strict-mode members array preserves named cabinet");
assert.equal(result.details?.scope?.kind, "working");
const codexInput = await readFile(join(bin, "input-omp-codex"), "utf8");
const googleInput = await readFile(join(bin, "input-omp-google"), "utf8");
assert.equal(codexInput, googleInput, "all reviewers receive the identical frozen packet");
assert.ok(codexInput.startsWith(brief), "packet begins with the brief");
assert.match(codexInput, /^\+frozen diff fixture$/m);
assert.match(codexInput, /^selected caller marker$/m);

const reportText = result.content[0].text;
assert.match(reportText, /^Council reports \(1\/2 done\):/m);
assert.match(reportText, /^- omp-codex: inline \(1 line, 33 B\)$/m);
assert.match(reportText, /^- omp-google: failed — /m);
assert.match(reportText, /^## Report: omp-codex\n\nIndependent report from omp-codex$/m);
assert.deepEqual(result.details?.reports, { "omp-codex": "Independent report from omp-codex" });
assert.doesNotMatch(JSON.stringify(result), /selected caller marker|frozen diff fixture/);
assert.equal(updates[0]?.details?.stage, "running", "dispatch emits live running progress immediately");
assert.ok(updates.some(u => u.details?.members?.some(m => m.phase === "waiting")), "captures waiting phase after session/new");
assert.equal(workingMessages.at(-1), undefined, "working message is cleared after completion");
assert.equal(result.details?.stage, "done");
assert.equal(result.details?.members?.[0]?.status, "done");
assert.equal(result.details?.members?.[0]?.model, "openai-codex/gpt-6.2-sol");
assert.equal(result.details?.members?.[0]?.thinking, "thinkingMax");
assert.equal(result.details?.members?.[0]?.tokens, 900);
assert.equal(result.details?.members?.[0]?.cost, 0.02);
assert.equal(result.details?.members?.[1]?.status, "failed");

const block = { type: "toolCall", toolName: "council_review", result };
const visibleRows = (result) => present({ ...block, result }).compact.rows.map(row => row.map(span => span.t).join(""));
assert.equal(present({ ...block, toolName: "task" }), undefined, "other tools keep their own presentation");
assert.equal(present({ ...block, result: emptyResult }), undefined, "no-dispatch messages remain visible");
assert.deepEqual(visibleRows(updates[0]).map(row => row.trim().split(/\s+/)), [["○", "omp-codex", "Queued"], ["○", "omp-google", "Queued"]]);
assert.deepEqual(visibleRows(result).map(row => row.trim().split(/\s+/)), [
  ["✓", "omp-codex", "Done", "·", "openai-codex/gpt-6.2-sol"], ["×", "omp-google", "Failed", "·", "cursor/gemini-4-neon"],
]);
assert.match(present(block).compact.label, /2\/2 settled/);

// Verify native TSP node rendering (call, waiting, thinking, final collapsed/expanded, and fallback text).
const mockMake = (type, props, key) => ({ type, props, key });
const mockRt = { jsx: mockMake, jsxs: mockMake };
const callTree = renderCouncilCall({ brief: "Check\tlock\u001b[31m order", cabinet: "deep", target: { kind: "pr", pr: "pr://team/repo/12" } }, mockRt);
assert.equal(callTree.type, "col");
assert.doesNotMatch(JSON.stringify(callTree), /\u001b/, "rendered call sanitizes control characters");
assert.match(JSON.stringify(callTree), /team\/repo\/12/);
const defaultCallTree = renderCouncilCall({ target: params.target }, mockRt);
assert.match(JSON.stringify(defaultCallTree), /default cabinet.*working changes/);

const waitingUpdate = updates.find(u => u.details?.members?.some(m => m.phase === "waiting"));
assert.ok(waitingUpdate, "captured live waiting progress snapshot");
assert.ok(visibleRows(waitingUpdate).some(row => /^↻ .*Reviewing · \S+\/\S+/.test(row)), "show live activity and the reported model");
const waitingTree = renderCouncilResult(waitingUpdate, { expanded: false, isPartial: true }, mockRt);
const waitingAgents = waitingTree.props.children.slice(1);
assert.ok(waitingAgents.some(a => a.props.task === "Reviewing" && /Waiting for model response/.test(a.props.tool?.intent)), "waiting phase renders reviewing activity");

const runningUpdate = updates.find(u => u.details?.stage === "running" && u.details.members.some(m => m.phase === "thinking"));
assert.ok(runningUpdate, "captured live thinking progress snapshot");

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
assert.deepEqual(await calls(), ["omp-codex", "omp-google"]);
assert.equal(strictDefault.details?.cabinet, undefined);
const runningTree = renderCouncilResult(runningUpdate, { expanded: false, isPartial: true }, mockRt);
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
assert.deepEqual(runningAgents.map(a => a.key), ["omp-codex", "omp-google"]);
assert.ok(runningAgents.some(a => a.props.tool?.name === "find" && /Thinking/.test(a.props.tool?.intent)), "running thinking row renders line-2 activity");

const collapsedTree = renderCouncilResult(result, { expanded: false, isPartial: false }, mockRt);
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

const expandedTree = renderCouncilResult(result, { expanded: true, isPartial: false }, mockRt);
assert.equal(expandedTree.props.children[1].props.collapsed, false);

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
assert.ok(branch.content[1].text.includes(head), "the lead receives the actual reviewed revision");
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
  assert.match(emptyTopic.content[0].text, /Provide a brief/i);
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
  assert.match(topicResult.content[1].text, /Topic council\nAccess: packet/);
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
assert.match(groundedTopic.content[1].text, /Topic council \(Topic\)\nHead: /);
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
const googleBigReport = Array.from({ length: 420 }, (_, i) => `${i + 1}. omp-google: ${bigLine}`).join("\n");
assert.ok(Buffer.byteLength(codexBigReport) + Buffer.byteLength(googleBigReport) > 60 * 1024);
await writeFile(join(bin, "report-omp-codex.txt"), codexBigReport);
await writeFile(join(bin, "report-omp-google.txt"), googleBigReport);
await writeFile(join(bin, "acpx"), `#!/bin/sh
set -eu
while [ "$#" -gt 0 ] && [ "$1" != '--agent' ]; do shift; done
case "$2" in
  *'/omp-codex"'*) member=omp-codex; model='openai-codex/gpt-6.2-sol'; thinking='max' ;;
  *'/omp-google"'*) member=omp-google; model='cursor/gemini-4-neon'; thinking='xhigh' ;;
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
assert.equal(storedArtifacts.get("11"), googleBigReport);
const artifactText = artifactResult.content[0].text;
assert.ok(Buffer.byteLength(artifactText, "utf8") < 1024, "artifact-backed tool output stays tiny (<1 KB)");
assert.match(artifactText, /^Council reports \(2\/2 done\):/m);
assert.match(artifactText, /^- omp-codex: local:\/\/10\.log \(400 lines, /m);
assert.match(artifactText, /^- omp-google: local:\/\/11\.log \(420 lines, /m);
assert.match(artifactText, /Read every saved `local:\/\/<id>\.log` report in parallel before synthesizing\./);
assert.doesNotMatch(artifactText, /Finding detail line/, "saved report bodies are not duplicated inline");

const artifactTree = renderCouncilResult(artifactResult, { expanded: true, isPartial: false }, mockRt);
assert.equal(artifactTree.props.children[1].props.children.props.text, codexBigReport);
assert.equal(artifactTree.props.children[2].props.children.props.text, googleBigReport);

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
const partialText = partialSaveResult.content[0].text;
assert.match(partialText, /^- omp-codex: local:\/\/20\.log \(400 lines, /m);
assert.match(partialText, /^- omp-google: inline \(420 lines, /m);
assert.match(partialText, /^## Report: omp-google\n\n1\. omp-google: /m);
assert.doesNotMatch(partialText, /## Report: omp-codex/);
assert.equal(partialSaveResult.details?.reports?.["omp-codex"], codexBigReport);
assert.equal(partialSaveResult.details?.reports?.["omp-google"], googleBigReport);

console.log("council tool tests passed");
TS
