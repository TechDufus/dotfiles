#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
test_root="$(mktemp -d "${TMPDIR:-/tmp}/omp-council-command.XXXXXX")"
trap 'rm -rf "$test_root"' EXIT

bun - "$repo_root/modules/omp/extensions/council/index.ts" "$test_root" <<'TS'
import { mock } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

mock.module("@oh-my-pi/pi-tui/theme/runtime", () => ({ currentTheme() { assert.fail("commands do not draw tool rows"); } }));

const [, , entry, root] = process.argv;
const home = join(root, "home");
const repo = join(root, "work");
const agent = join(home, ".omp", "agent");
const file = join(agent, "cabinets.yml");
const shadow = join(repo, ".omp", "agent");
await mkdir(agent, { recursive: true });
await mkdir(shadow, { recursive: true });
await writeFile(join(shadow, "cabinets.yml"), "default: shadow\ncabinets: {shadow: [omp]}\n");
process.chdir(repo);
Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: shadow });

// Use the module being shipped, selected by the shell runner at runtime.
const extension = (await import(pathToFileURL(entry).href)).default;
const hooks = new Map();
const commands = new Map();
const messages: string[] = [];
const notices: Array<{text: string; level: string}> = [];
const ui = { notify(text: string, level: string) { notices.push({ text, level }); } };
// Schema building belongs to the runner tool's tests; no tool runs on this path.
const schema = new Proxy(() => schema, { get: () => schema });
extension({
  on: (name, fn) => hooks.set(name, fn),
  registerCommand: (name, cmd) => commands.set(name, cmd),
  registerTool() {}, registerTranscriptPresenter() {}, zod: schema,
  sendUserMessage: (text) => messages.push(text),
});
const command = (args: string, hasUI = true) => commands.get("council").handler(args, { cwd: repo, hasUI, ui });
async function prompt() {
  const systemPrompt = ["fixture policy"];
  const result = await hooks.get("before_agent_start")({ reason: "prompt", systemPrompt });
  assert.deepEqual(systemPrompt, ["fixture policy"], "must not persist roster in the base policy");
  assert.equal(result.systemPrompt[0], systemPrompt[0]);
  return result.systemPrompt.slice(1).join("\n");
}

await writeFile(file, "default: deep\ncabinets: {deep: [omp, omp-muse]}\n");
assert.match(await prompt(), /deep.*default.*omp, omp-muse/);
await command("");
assert.match(notices.at(-1).text, /deep.*omp-muse/);
await writeFile(file, "default: other\ncabinets: {other: [omp-codex]}\n");
const fresh = await prompt();
assert.match(fresh, /other.*default.*omp-codex/);
assert.doesNotMatch(fresh, /deep|shadow|omp-muse/);
await command("list");
assert.match(notices.at(-1).text, /other.*omp-codex/);
assert.deepEqual(messages, [], "listing must not start a model turn");

const request = "other review branch topic against main -- preserve   whitespace\nin focus";
await command(request);
assert.equal(messages.length, 1);
assert.ok(messages[0].includes(request), "operator selection and focus must reach the lead unchanged");
assert.ok(messages[0].includes("council_review"), "alias must supply the review skill, not an unexpanded slash command");

for (const invalid of [
  "default: missing\ncabinets: {deep: [omp]}\n",
  "default: deep\ncabinets: {deep: []}\n",
  "default: deep\ncabinets: {deep: [omp, omp]}\n",
  "default: deep\ncabinets: {deep: [./from-project]}\n",
  'default: deep\ncabinets: {deep: ["omp-muse\\n"]}\n',
  "default: deep\ncabinets: {deep: [omp]}\nextra: true\n",
  undefined,
]) {
  if (invalid === undefined) await rm(file); else await writeFile(file, invalid);
  assert.match(await prompt(), /unavailable/i);
  await command("review");
  assert.equal(notices.at(-1).level, "error");
  assert.equal(messages.length, 1, "invalid roster must not reuse the previous or project selection");
}
console.log("council roster and skill alias passed");
TS
