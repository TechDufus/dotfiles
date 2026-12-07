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
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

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
// Supply just the registration and terminal input boundary; all selection, Git, and dispatch are real.
const schema = { int: () => schema, positive: () => schema, optional: () => schema, describe: () => schema };
const zod = { object: () => schema, string: () => schema, number: () => schema, array: () => schema };
let toolDef;
registerReviewTool({ zod, registerTool(tool) { if (tool.name === "council_review") toolDef = tool; } });
assert.ok(toolDef?.execute, "OMP exposes the council review tool");
assert.equal(toolDef.mergeCallAndResult, true, "council_review merges call and result into one native view");
assert.equal(typeof toolDef.renderCall, "function");
assert.equal(typeof toolDef.renderResult, "function");
const execute = toolDef.execute;
const brief = "Check lock order\twith literal \u001b[31m and \\t.";
const displayedBrief = String.raw`Check lock order\twith literal \u{1b}[31m and \\t.`;
const params = { brief, context: [{ path: "caller.txt", start: 2, end: 2 }] };
const workingMessages = [];
const updates = [];
async function invoke(interact, overrides = {}, signal = new AbortController().signal, request = params) {
  updates.length = 0;
  workingMessages.length = 0;
  return await execute("fixture-call", request, signal, partial => updates.push(partial), {
    cwd: repo, mode: "tui", agent: { kind: "main" }, hasUI: true, toolContext: { hasUI: true },
    ...overrides,
    ui: {
      setWorkingMessage(message) { workingMessages.push(message); },
      async custom(factory, options) {
        assert.ok(interact, "review must not show an approval surface in this case");
        assert.ok(options.overlay && options.fullscreen, "packet belongs on the private alternate screen");
        let settled = false, decision;
        let height = 80;
        const view = await factory({ size: () => ({ columns: 200, rows: height }), requestRender() {} }, undefined, undefined, value => {
          assert.ok(!settled, "approval settles at most once");
          settled = true;
          decision = value;
        });
        await interact({
          render(rows = height) { height = rows; return view.render(200); },
          press: key => view.handleInput(key),
          settled: () => settled,
        });
        assert.ok(settled, "the operator's decision closes the preview");
        return decision;
      },
      confirm() { assert.fail("approval must not use an additional or collab-mirrored dialog"); },
    },
  });
}
const calls = async () => (await readFile(ledger, "utf8")).trim().split("\n").filter(Boolean).sort();

await invoke(null); // Clean tracked checkout.
await writeFile(tracked, "frozen diff fixture\n");
for (const caller of [{ mode: "rpc" }, { hasUI: false }, { toolContext: { hasUI: false } }, { agent: { kind: "sub" } }]) {
  await invoke(null, caller);
}
for (const cancelKey of ["\r", "\x1b"]) {
  await invoke(({ render, press, settled }) => {
    render();
    press("\x1b[200~y\x1b[201~");
    assert.ok(!settled(), "a pasted y is not operator approval");
    press(cancelKey);
  });
  assert.deepEqual(await calls(), [], "Enter and Escape cannot authorize dispatch");
}

await invoke(async ({ render, press }) => {
  assert.match(render().join("\n"), /omp-codex, omp-google/);
  await writeFile(roster, "default: deep\ncabinets: {deep: [omp-google]}\n");
  press("y");
});
assert.deepEqual(await calls(), [], "an affirmative key does not authorize a changed recipient list");
await writeFile(roster, standard);

const controller = new AbortController();
await invoke(({ render, press }) => {
  render();
  press("y");
  controller.abort();
}, {}, controller.signal);
assert.deepEqual(await calls(), [], "a queued approval cannot outlive the initiating tool call");

let approvedPacket;
const result = await invoke(async ({ render, press, settled }) => {
  assert.doesNotMatch(render(6).join("\n"), /selected caller marker/);
  for (let page = 0; page < 10; page++) press("\x1b[6~");
  assert.match(render().join("\n"), /selected caller marker/, "a short window can scroll through the full packet");
  const [recipients, , ...body] = render(80).slice(1, -1);
  assert.match(recipients, /omp-codex, omp-google/);
  assert.equal(body[0], displayedBrief, "control bytes are escaped unambiguously for terminal display");
  assert.match(body.join("\n"), /^\+frozen diff fixture$/m);
  body[0] = brief;
  approvedPacket = body.join("\n");
  assert.deepEqual(await calls(), [], "no provider launched during local preview");
  assert.ok(!settled());
  await writeFile(tracked, "changed after approval preview\n");
  press("y");
});
assert.deepEqual(await calls(), ["omp-codex", "omp-google"]);
for (const member of ["omp-codex", "omp-google"]) {
  assert.equal(await readFile(join(bin, `input-${member}`), "utf8"), approvedPacket, `${member} did not receive the packet the operator could inspect`);
}
const reports = JSON.parse(result.content[0].text);
assert.deepEqual(reports[0], { member: "omp-codex", report: "Independent report from omp-codex" });
assert.equal(reports[1].member, "omp-google");
assert.equal(reports[1].report, undefined);
assert.match(reports[1].error, /\S/);
assert.doesNotMatch(JSON.stringify(result), /selected caller marker|frozen diff fixture/);
assert.equal(updates[0]?.details?.stage, "approving", "preview phase emits awaiting-approval status");
assert.ok(updates.some(u => u.details?.stage === "running"), "dispatch emits live running progress updates");
assert.equal(workingMessages.at(-1), undefined, "working message is cleared after completion");
assert.equal(result.details?.stage, "done");
assert.equal(result.details?.members?.[0]?.status, "done");
assert.equal(result.details?.members?.[0]?.model, "openai-codex/gpt-6.2-sol");
assert.equal(result.details?.members?.[0]?.thinking, "thinkingMax");
assert.equal(result.details?.members?.[0]?.tokens, 900);
assert.equal(result.details?.members?.[0]?.cost, 0.02);
assert.equal(result.details?.members?.[1]?.status, "failed");

// Verify native TSP node rendering (call, partial running, final collapsed/expanded, and fallback text).
const mockMake = (type, props, key) => ({ type, props, key });
const mockRt = { jsx: mockMake, jsxs: mockMake };
const callTree = renderCouncilCall({ brief: "Check\tlock\u001b[31m order", cabinet: "deep" }, mockRt);
assert.equal(callTree.type, "col");
assert.doesNotMatch(JSON.stringify(callTree), /\u001b/, "rendered call sanitizes control characters");

const runningUpdate = updates.find(u => u.details?.stage === "running" && u.details.members.some(m => m.phase === "thinking"));
assert.ok(runningUpdate, "captured live thinking progress snapshot");
const runningTree = renderCouncilResult(runningUpdate, { expanded: false, isPartial: true }, mockRt);
assert.equal(runningTree.type, "col");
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

const plainTree = renderCouncilResult({ content: [{ type: "text", text: "Council review cancelled. Nothing was sent." }] }, { expanded: false, isPartial: false }, mockRt);
assert.equal(plainTree.type, "text");

// The session stays on the PR base; neither its branch nor its index is the PR head.
git("switch", "-q", "--detach");
await writeFile(tracked, "change belonging to the PR\n");
git("add", "tracked.txt");
git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "PR");
const head = git("rev-parse", "HEAD");
git("switch", "-q", "main");
await writeFile(join(repo, "caller.txt"), "base-only change\nbase-only excerpt\n");
git("add", "caller.txt");
git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base advanced independently");
const base = git("rev-parse", "HEAD");
const previewPR = () => invoke(({ render, press }) => {
  const packet = render().join("\n");
  assert.match(packet, /^\+change belonging to the PR$/m);
  assert.match(packet, /^selected caller marker$/m, "excerpt comes from the PR head");
  assert.doesNotMatch(packet, /base-only|unrelated staged|unrelated unstaged/);
  assert.ok(packet.includes(base) && packet.includes(head), "operator sees both pinned commits");
  press("\x1b");
}, {}, undefined, { ...params, base, head });
assert.match((await previewPR()).content[0].text, /cancelled/i, "clean base checkout still previews the PR");
await writeFile(join(repo, "caller.txt"), "unrelated staged\nunrelated staged excerpt\n");
git("add", "caller.txt");
await writeFile(tracked, "unrelated unstaged\n");
assert.match((await previewPR()).content[0].text, /cancelled/i);
console.log("council tool tests passed");
TS
