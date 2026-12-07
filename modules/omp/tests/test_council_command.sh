#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
test_root="$(mktemp -d "${TMPDIR:-/tmp}/omp-council-command.XXXXXX")"
trap 'rm -rf "$test_root"' EXIT

bun - "$repo_root/modules/omp/extensions/council/index.ts" "$test_root" <<'TS'
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [, , extensionPath, root] = process.argv;
const home = join(root, "home");
const repo = join(root, "work");
const bin = join(root, "bin");
const wrappers = join(home, ".local", "bin");
const roster = join(home, ".omp", "agent", "cabinets.yml");
const projectAgentDir = join(repo, ".omp", "agent");
const ledger = join(bin, "calls");
for (const dir of [bin, wrappers, join(home, ".omp", "agent"), projectAgentDir]) {
  await mkdir(dir, { recursive: true });
}
process.chdir(repo);
Object.assign(process.env, {
  HOME: home,
  PATH: `${bin}:/usr/bin:/bin`,
  PI_CODING_AGENT_DIR: projectAgentDir,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
});
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"]) {
  delete process.env[name];
}

const failIfInvoked = "#!/bin/sh\nexit 99\n";
await writeFile(join(bin, "omp"), failIfInvoked, { mode: 0o700 });
for (const member of ["omp-codex", "omp-google", "omp-muse"]) {
  await writeFile(join(wrappers, member), failIfInvoked, { mode: 0o700 });
}
await writeFile(join(bin, "acpx"), `#!/bin/sh
set -eu
agent=''
while [ "$#" -gt 0 ]; do
  if [ "$1" = '--agent' ]; then agent="$2"; break; fi
  shift
done
case "$agent" in
  *'/omp-codex"'*) member=omp-codex ;;
  *'/omp-google"'*) member=omp-google ;;
  *'/omp-muse"'*) member=omp-muse ;;
  *'/omp"'*) member=omp ;;
  *) exit 98 ;;
esac
dir="$(dirname "$0")"
printf '%s\\n' "$member" >> "$dir/calls"
cat > "$dir/input-$member"
[ ! -f "$dir/fail-$member" ] || exit 37
printf 'Independent fixture finding from %s\\n' "$member"
`, { mode: 0o700 });
await writeFile(ledger, "");
async function calls() {
  return (await readFile(ledger, "utf8")).split("\n").filter(Boolean).sort();
}
function git(...args) {
  const result = Bun.spawnSync(["git", ...args], { cwd: repo, stderr: "pipe" });
  assert.equal(result.exitCode, 0, `git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

git("init", "-q");
const tracked = join(repo, "tracked.txt");
await writeFile(tracked, "baseline fixture\n");
git("add", "tracked.txt");
git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "baseline");
git("tag", "fixture-base");
await writeFile(tracked, "committed fixture\n");
git("add", "tracked.txt");
git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "committed");
await writeFile(join(repo, "untracked.txt"), "untracked fixture must stay local\n");
await writeFile(join(projectAgentDir, "cabinets.yml"), "default: shadow\ncabinets: {shadow: [omp-google]}\n");

const standard = "default: deep\ncabinets:\n  deep: [omp, omp-codex, omp-google, omp-muse]\n  quick: [omp-codex, omp-muse]\n";
await writeFile(roster, standard);
const extension = (await import(pathToFileURL(extensionPath).href)).default;
const hooks = new Map();
const notices = [];
const previews = [];
const messages = [];
let confirm = () => false;
let confirmations = 0;
let handler;
extension({
  on(name, hook) { hooks.set(name, hook); },
  registerCommand(name, command) { if (name === "council") handler = command.handler; },
  sendUserMessage(message) { messages.push(message); },
});
assert.equal(typeof handler, "function", "OMP should expose /council");
const ctx = {
  cwd: repo,
  hasUI: true,
  ui: {
    notify(message, level) { notices.push({ message, level }); },
    async custom(factory) {
      return new Promise((resolve, reject) => {
        const host = { size: () => ({ rows: 100, columns: 200 }), requestRender() {} };
        Promise.resolve(factory(host, undefined, undefined, resolve)).then(view => {
          previews.push(view.render(200).slice(1, -1).join("\n"));
          view.handleInput("\r");
        }).catch(reject);
      });
    },
    async confirm() { confirmations++; return confirm(); },
  },
};
async function context(base) {
  const policy = [base];
  const result = await hooks.get("before_agent_start")({ reason: "prompt", systemPrompt: policy }, ctx);
  assert.deepEqual(policy, [base], "the roster must not mutate the host's base policy");
  assert.equal(result.systemPrompt[0], base);
  return result.systemPrompt.slice(1).join("\n");
}

const first = await context("original policy");
assert.match(first, /deep.*default.*omp, omp-codex, omp-google, omp-muse/);
assert.match(first, /quick.*omp-codex, omp-muse/);
assert.doesNotMatch(first, /shadow/);
await handler("", ctx);
assert.match(notices.at(-1).message, /quick.*omp-codex, omp-muse/);
await writeFile(roster, "default: later\ncabinets: {later: [omp-google]}\n");
const refreshed = await context("policy after compaction");
assert.match(refreshed, /later.*default.*omp-google/);
assert.doesNotMatch(refreshed, /deep|quick|shadow/);
await handler("list", ctx);
assert.match(notices.at(-1).message, /later.*omp-google/);
assert.doesNotMatch(notices.at(-1).message, /deep|quick|shadow/);
await rm(roster);
assert.match(await context("policy after roster deletion"), /unavailable/i);
await handler("list", ctx);
assert.equal(notices.at(-1).level, "error", "listing must not fall back to a project roster");
assert.doesNotMatch(notices.at(-1).message, /shadow|later/);

for (const invalid of [
  "default: deep\ncabinets: [broken]\n",
  "default: missing\ncabinets: {deep: [omp]}\n",
  "default: deep\ncabinets: {deep: []}\n",
  "default: deep\ncabinets: {deep: [omp, omp]}\n",
  "default: deep\ncabinets: {deep: [./omp-muse]}\n",
  'default: deep\ncabinets: {deep: ["omp-muse\\n"]}\n',
  "default: deep\ncabinets: {deep: [omp]}\nextra: true\n",
]) {
  await writeFile(roster, invalid);
  assert.match(await context("ordinary chat policy"), /unavailable/i, invalid);
  await handler("review", ctx);
  assert.equal(notices.at(-1).level, "error", invalid);
}
await writeFile(roster, standard);
await handler("review", ctx);
assert.match(notices.at(-1).message, /no tracked changes/i, "untracked content alone is not a review packet");

const working = "working fixture\nsecond tracked line\n";
await writeFile(tracked, working);
for (const invalid of [
  "unknown review",
  "quick review --with omp-muse",
  "review --with omp-codex,omp-unknown",
  "review --with omp-codex,omp-codex",
  "review --base",
  "review --base fixture-base --working-tree",
  "review check --unexpected",
]) {
  await handler(invalid, ctx);
  assert.equal(notices.at(-1).level, "error", invalid);
}
await handler("review", { ...ctx, hasUI: false });
assert.equal(notices.at(-1).level, "error", "headless review denies dispatch");
assert.equal(previews.length, 0, "invalid, empty, and headless requests cannot reach the review prompt");
assert.deepEqual(await calls(), [], "list, ordinary context, and invalid/empty reviews cannot call providers");
assert.deepEqual(messages, [], "list and invalid/empty reviews never start a parent turn");

await handler("quick review --working-tree", ctx);
assert.match(previews.at(-1), /omp-codex, omp-muse/);
assert.match(previews.at(-1), /working tree vs HEAD/);
assert.match(previews.at(-1), /-committed fixture\n\+working fixture/);
assert.equal(confirmations, 1);
assert.deepEqual(await calls(), [], "declining after preview cannot dispatch");

confirm = async () => {
  await writeFile(roster, "default: deep\ncabinets: {deep: [omp], quick: [omp-google]}\n");
  return true;
};
await handler("quick review", ctx);
assert.equal(notices.at(-1).level, "error", "an approval cannot authorize a changed reviewer selection");
assert.deepEqual(await calls(), []);
await writeFile(roster, standard);

const approvedPatch = git("diff", "--no-color", "fixture-base", "--");
const focus = "Check   lock order\nand literal --flags";
await writeFile(join(bin, "fail-omp-google"), "");
confirm = async () => {
  assert.deepEqual(await calls(), [], "the frozen patch must be inspected before the first dispatch");
  assert.match(previews.at(-1), /omp-google, omp-muse/);
  assert.match(previews.at(-1), /merge base.*fixture-base/);
  assert.ok(previews.at(-1).includes(focus));
  assert.ok(previews.at(-1).endsWith(approvedPatch), "the entire outgoing patch is available in preflight");
  await writeFile(tracked, "change made after seeing preflight\n");
  return true;
};
await handler(`review --base fixture-base --with omp-google,omp-muse -- ${focus}`, ctx);
assert.deepEqual(await calls(), ["omp-google", "omp-muse"], "only the explicitly rostered reviewers run, once each");
for (const member of ["omp-google", "omp-muse"]) {
  const brief = await readFile(join(bin, `input-${member}`), "utf8");
  assert.ok(brief.endsWith(approvedPatch), "dispatch must use the approved snapshot, not reread Git");
  assert.ok(brief.includes(focus), "reviewers receive the focus shown at approval");
  assert.doesNotMatch(brief, /change made after seeing preflight|untracked fixture must stay local/);
}
assert.equal(notices.at(-1).level, "warning");
assert.match(notices.at(-1).message, /partial.*\n.*omp-google/i);
assert.equal(messages.length, 1, "a partial result starts one synthesis, not one synthesis per reviewer");
assert.match(messages[0], /verify/i);
assert.match(messages[0], /Independent fixture finding from omp-muse/);
assert.doesNotMatch(messages[0], /Independent fixture finding from omp-google/);

await writeFile(ledger, "");
await writeFile(join(bin, "fail-omp-muse"), "");
confirm = () => true;
await handler("review --with omp-muse", ctx);
assert.deepEqual(await calls(), ["omp-muse"], "total failure must come from a real attempted reviewer launch");
assert.equal(notices.at(-1).level, "error");
assert.match(notices.at(-1).message, /no reviewer produced a report/i);
assert.equal(messages.length, 1, "total failure cannot start a synthesis with no evidence");

await writeFile(ledger, "");
await writeFile(roster, "default: later\ncabinets: {later: [omp, omp-codex]}\n");
await handler("review --working-tree", ctx);
assert.deepEqual(await calls(), ["omp", "omp-codex"], "review must use the newly selected default, not the startup default");
assert.equal(messages.length, 2, "two successful reviewers share one new synthesis");
for (const member of ["omp", "omp-codex"]) {
  const marker = `Independent fixture finding from ${member}"`;
  assert.equal(messages.at(-1).split(marker).length, 2, `synthesis includes the actual ${member} report exactly once`);
}

await writeFile(ledger, "");
confirm = async () => { await hooks.get("session_shutdown")({}, ctx); return true; };
await handler("review", ctx);
assert.deepEqual(await calls(), [], "a closing session cannot dispatch after confirmation");
assert.equal(messages.length, 2);
console.log("council command tests passed");
TS
