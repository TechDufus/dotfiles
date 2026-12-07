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
  *'/omp-codex"'*) member=omp-codex ;;
  *'/omp-google"'*) member=omp-google ;;
  *) exit 98 ;;
esac
dir="$(dirname "$0")"
printf '%s\\n' "$member" >> "$dir/calls"
cat > "$dir/input-$member"
[ "$member" = omp-codex ] || exit 37
printf 'Independent report from %s\\n' "$member"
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
// Supply just the registration and terminal input boundary; all selection, Git, and dispatch are real.
const schema = { int: () => schema, positive: () => schema, optional: () => schema, describe: () => schema };
const zod = { object: () => schema, string: () => schema, number: () => schema, array: () => schema };
let execute;
registerReviewTool({ zod, registerTool(tool) { if (tool.name === "council_review") execute = tool.execute; } });
assert.ok(execute, "OMP exposes the council review tool");
const brief = "Check lock order\twith literal \u001b[31m and \\t.";
const displayedBrief = String.raw`Check lock order\twith literal \u{1b}[31m and \\t.`;
const params = { brief, context: [{ path: "caller.txt", start: 2, end: 2 }] };
async function invoke(interact, overrides = {}, signal = new AbortController().signal, request = params) {
  return await execute("fixture-call", request, signal, undefined, {
    cwd: repo, mode: "tui", agent: { kind: "main" }, hasUI: true, toolContext: { hasUI: true },
    ...overrides,
    ui: {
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
