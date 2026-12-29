#!/usr/bin/env bash
set -euo pipefail

module="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fixture="$(mktemp -d "${TMPDIR:-/tmp}/omp-model-inspect.XXXXXX")"
trap 'rm -rf "$fixture"' EXIT

omp_bin="${OMP_BIN:-$(command -v omp || true)}"
if [ -z "$omp_bin" ]; then
  echo "model-inspect: optional OMP host not installed; skipping runtime integration"
  exit 0
fi
cd "$fixture"
env -i PATH="$PATH" HOME="$fixture/home" XDG_CONFIG_HOME="$fixture/config" \
  XDG_CACHE_HOME="$fixture/cache" XDG_DATA_HOME="$fixture/data" XDG_STATE_HOME="$fixture/state" \
  MISE_DATA_DIR="$fixture/mise" bun - "$module" "$fixture" "$omp_bin" <<'TS'
import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const [, , module, root, omp] = process.argv;
const home = join(root, "home");
const cwd = join(root, "work");
const agent = join(home, ".omp", "agent");
const install = join(home, ".local", "bin");
const inkling = join(home, ".omp", "profiles", "inkling", "agent");
const work = join(home, ".omp", "profiles", "work", "agent");
const extension = join(agent, "extensions", "model-inspect");
await Promise.all([join(agent, "overlays"), extension, install, inkling, work, join(cwd, ".omp")]
  .map(dir => mkdir(dir, { recursive: true })));
await symlink(join(module, "extensions", "model-inspect", "index.ts"), join(extension, "index.ts"), "file");
for (const name of await readdir(join(module, "bin"))) {
  await copyFile(join(module, "bin", name), join(install, name));
  await chmod(join(install, name), 0o755);
}
await copyFile(join(module, "overlays", "reset.yml"), join(agent, "overlays", "reset.yml"));

const config = join(agent, "config.yml");
const globalYaml = `setupVersion: 3
models: { offline: true }
modelRoles:
  default: fixture/base
  smol: fixture/base
  tiny: "@smol"
  task: fixture/base
  extra: "@not-defined"
  cycle: "@cycle"
  future: absent/model:high
# An unrelated setting must never be rendered.
theme: { dark: do-not-print-fixture }
`;
await writeFile(config, globalYaml);
const project = join(cwd, ".omp", "config.yml");
const projectYaml = "modelRoles: { task: fixture/project, image: absent/image, judge: stencil/jev-latest }\n";
await writeFile(project, projectYaml);
await writeFile(join(cwd, "environment.yml"), "modelRoles: { vision: fixture/base }\n");
await writeFile(join(agent, "overlays", "astra.yml"), "modelRoles: { default: fixture/astra }\n");
await writeFile(join(agent, "overlays", "sol.yml"), "modelRoles: { default: fixture/sol }\n");
await writeFile(join(agent, "overlays", "claude.yml"), "modelRoles: { default: fixture/claude, plan: fixture/claude }\n");
await writeFile(join(agent, "overlays", "claude-fable.yml"), "modelRoles: { default: fixture/fable }\n");
const profileConfig = join(inkling, "config.yml");
const profileYaml = "modelRoles: { default: fixture/profile, plan: fixture/profile, judge: typesafe/jev-latest }\n";
await writeFile(profileConfig, profileYaml);
await writeFile(join(inkling, "models.yml"), "providers: {}\n");
await writeFile(join(work, "config.yml"), globalYaml);
await writeFile(join(work, "work.yml"), "modelRoles: { default: fixture/astra, smol: fixture/sol:low, included-sol: fixture/sol, judge: null }\n");
const chatProvider = (ids: string[]) => ({
  baseUrl: "http://127.0.0.1:1/v1", auth: "none", api: "openai-completions",
  models: ids.map(id => ({ id, name: id, reasoning: false, input: ["text"], contextWindow: 12000, maxTokens: 1000 })),
});
const models = join(agent, "models.yml");
const fixture = chatProvider(["base", "astra", "sol", "claude", "fable", "profile", "project"]);
await writeFile(models, JSON.stringify({ providers: { fixture } }));

const env = {
  PATH: process.env.PATH!, HOME: home, XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"),
  XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), MISE_DATA_DIR: join(root, "mise"),
};
const sandbox = process.platform === "darwin" ? Bun.which("sandbox-exec") : null;
const offline = sandbox ? [sandbox, "-p", "(version 1) (allow default) (deny network*)"] : [];
type Request = (type: string, rest?: object) => Promise<{ data: any; message?: string; nativeModels: boolean }>;
async function withSession(dir: string, overrides: Record<string, string>, check: (request: Request) => Promise<void>, executable = omp) {
  const child = Bun.spawn([
    ...offline, executable, "--mode", "rpc", "--no-session",
  ], { cwd: dir, env: { ...env, ...overrides }, stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 8000 });
  const stderr = new Response(child.stderr).text();
  const output = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  async function nextFrame() {
    while (!pending.includes("\n")) {
      const { value, done } = await output.read();
      assert.ok(!done, "OMP closed before replying");
      pending += value;
    }
    const end = pending.indexOf("\n");
    const frame = JSON.parse(pending.slice(0, end));
    pending = pending.slice(end + 1);
    return frame;
  }
  let id = 0;
  let nativeModels = false;
  async function request(type: string, rest = {}) {
    const requestId = String(++id);
    child.stdin.write(JSON.stringify({ type, id: requestId, ...rest }) + "\n");
    child.stdin.flush();
    let response;
    let message: string | undefined;
    while (!response || (type === "prompt" && !message)) {
      const frame = await nextFrame();
      if (frame.type === "available_commands_update") {
        nativeModels ||= frame.commands.some(command => command.source === "builtin" && command.aliases?.includes("models"));
      }
      if (frame.type === "extension_ui_request" && frame.method === "notify") message = frame.message;
      if (frame.type === "response" && frame.id === requestId) {
        assert.equal(frame.success, true, frame.error);
        response = frame;
      }
    }
    return { data: response.data, message, nativeModels };
  }
  try {
    await check(request);
  } catch (error) {
    child.kill();
    const errorOutput = (await stderr).trim();
    if (errorOutput) console.error(errorOutput);
    throw error;
  } finally {
    child.stdin.end();
    await child.exited;
  }
}
function launcher(report: string, name: string): string {
  const section = report.split("\n\n").find(section => section.startsWith(`${name} (`) || section.startsWith(`${name}:`));
  assert.ok(section, `missing launcher ${name}`);
  return section;
}

await withSession(cwd, {
  // An explicit empty OMP_PROFILE wins over PI_PROFILE. These overlays are relative to cwd.
  OMP_PROFILE: "", PI_PROFILE: "inkling", PI_CONFIG_FILES: "environment.yml", PI_SMOL_MODEL: "fixture/project",
}, async request => {
  const state = (await request("get_state")).data;
  assert.equal(state.model.id, "base", "test must start a real OMP session with the base model");
  const result = await request("prompt", { message: "/model-inspect" });
  assert.ok(result.message, "the extension command must return a report without an agent turn");
  const report = result.message;
  assert.ok(result.nativeModels, "model-inspect must not replace the bundled /models command");
  const base = launcher(report, "omp");
  assert.match(base, /default: fixture\/base \[global\]/);
  assert.match(base, /task: fixture\/project \[project\]/);
  assert.match(base, /judge: stencil\/jev-latest \[project/);
  assert.match(base, /smol: fixture\/project \[environment PI_SMOL_MODEL\]/);
  assert.match(base, /extra: @not-defined .*missing role @not-defined/);
  assert.match(base, /cycle: @cycle .*alias cycle/);
  assert.match(base, /future: absent\/model:high .*missing from offline catalog: absent\/model/);
  assert.doesNotMatch(report, /do-not-print-fixture/);

  const sol = launcher(report, "omp-sol");
  assert.match(sol, /environment\.yml → reset\.yml → astra\.yml → sol\.yml/);
  assert.match(sol, /default: fixture\/sol \[overlay override\]/);
  assert.match(sol, /task: OMP default \[overlay cleared\]/, "base roles never leak into a wrapper");
  assert.match(sol, /judge: typesafe\/jev-latest \[overlay override/, "a project cannot route the work judge to Stencil");
  assert.match(sol, /future: absent\/model:high \[global; inherited; /);
  const fable = launcher(report, "omp-claude-fable");
  assert.match(fable, /environment\.yml → reset\.yml → claude\.yml → claude-fable\.yml/);
  assert.match(fable, /default: fixture\/fable \[overlay override\]/);
  assert.match(fable, /plan: fixture\/claude \[overlay override\]/);
  assert.match(fable, /task: OMP default \[overlay cleared\]/);
  assert.match(fable, /vision: OMP default \[overlay cleared\]/);
  assert.match(fable, /tiny: @smol \(OMP default\) \[overlay cleared\]/);
  assert.match(launcher(report, "omp-claude-terra"), /missing overlay claude-terra\.yml/, "a missing overlay is not treated as an empty one");

  const profile = launcher(report, "omp-inkling");
  assert.match(profile, /inkling profile; bundled only catalog/);
  assert.match(profile, /default: fixture\/profile \[overlay; same as launcher base; missing from offline catalog: fixture\/profile\]/);
  assert.match(profile, /judge: typesafe\/jev-latest \[overlay override/);
  assert.match(profile, /task: fixture\/project \[project; inherited; missing from offline catalog/);
  assert.doesNotMatch(profile, /extra:|not-defined/);

  const workReport = launcher(report, "ompw");
  assert.match(workReport, /work profile; bundled only catalog/);
  assert.match(workReport, /work\.yml/);
  assert.match(workReport, /default: fixture\/astra \[overlay override; missing from offline catalog: fixture\/astra\]/);
  assert.match(workReport, /included-sol: fixture\/sol \[overlay override; missing from offline catalog: fixture\/sol\]/);
  assert.match(workReport, /judge: OMP default \[overlay cleared\]/);

  await writeFile(join(agent, "overlays", "claude-fable.yml"), "modelRoles: { default: fixture/changed }\n");
  const only = (await request("prompt", { message: "/model-inspect omp-claude-fable" })).message!;
  assert.match(launcher(only, "omp-claude-fable"), /default: fixture\/changed/);
  assert.doesNotMatch(only, /^omp-sol /m, "focused inspection does not render unrelated launchers");
  assert.equal((await request("get_state")).data.model.id, state.model.id);
  assert.deepEqual((await request("get_messages")).data.messages, []);
  assert.equal(await readFile(config, "utf8"), globalYaml);
  assert.equal(await readFile(project, "utf8"), projectYaml);
  assert.deepEqual((await readdir(inkling)).sort(), ["config.yml", "models.yml"], "inspection does not start or initialize the named profile");
  assert.deepEqual((await readdir(work)).sort(), ["config.yml", "work.yml"], "inspection does not start or initialize the work profile");
});
console.log("Offline OMP model inspection passed: overlay order, inheritance, profiles, references, and read-only command dispatch");

// Use the shipped config outside the fixture project. Keep the working fixture/base
// provider available so an empty scope that opens the whole picker also fails.
const stencilIds = ["openai/fixture-astra", "anthropic/fixture-opus"];
await copyFile(join(module, "config.yml"), config);
await writeFile(models, JSON.stringify({ providers: { fixture, stencil: chatProvider(stencilIds) } }));
await withSession(root, { STENCIL_CLOUD_URL: "http://127.0.0.1:1" }, async request => {
  const { model } = (await request("get_state")).data;
  assert.equal(model?.provider, "stencil", "plain omp must start on a Stencil chat model");
  const { rows } = (await request("get_model_picker")).data;
  assert.ok(rows.every(row => row.provider === "stencil"), "other chat providers must stay out of the picker");
  for (const id of stencilIds) assert.ok(rows.some(row => row.id === id), `missing Stencil model ${id}`);
});
console.log("Plain OMP startup and Stencil-only chat picker passed");

// Only regular OMP is signed in. Test actual lookup as well as the picker:
// OMP lists command-backed providers even if their credential command fails.
await symlink(omp, join(install, "omp"));
const ompw = join(install, "ompw");
const workEnv = { PATH: `${install}:${env.PATH}` };
await copyFile(config, join(work, "config.yml"));
for (const file of ["work.yml", "models.yml"]) {
  await copyFile(join(module, "profiles", "work", file), join(work, file));
}
const accounts = join(root, "accounts.json");
await writeFile(accounts, JSON.stringify({
  version: 1,
  credentials: ["openai-codex", "cursor", "xai-oauth"].map(provider => ({
    provider, credential: { type: "oauth", access: `fixture-${provider}`, refresh: "fixture", expires: 4102444800000 },
  })),
}), { mode: 0o600 });
function run(...args: string[]) {
  return Bun.spawnSync([...offline, ...args], { cwd: root, env: { ...env, ...workEnv }, timeout: 8000 });
}
assert.equal(run(omp, "auth", "import", accounts).exitCode, 0);
for (const provider of ["openai-codex", "cursor"]) {
  const lookup = run(ompw, "token", provider);
  assert.equal(lookup.exitCode, 0, `work could not resolve ${provider}`);
  assert.ok(lookup.stdout.toString().trim() === `fixture-${provider}`, `wrong ${provider} account`);
}
assert.equal(run(omp, "token", "xai-oauth").exitCode, 0);
assert.notEqual(run(ompw, "token", "xai-oauth").exitCode, 0, "an unrelated default login leaked into work");
await withSession(root, workEnv, async request => {
  const { model } = (await request("get_state")).data;
  assert.equal(`${model?.provider}/${model?.id}`, "openai-codex/gpt-6.3-astra");
  const { rows } = (await request("get_model_picker", { query: "cursor/grok-4.7" })).data;
  assert.ok(rows.some(row => row.provider === "cursor" && row.id === "grok-4.7"), "Cursor Grok missing from the work picker");
  const selected = (await request("set_model", { provider: "cursor", modelId: "grok-4.7" })).data;
  assert.equal(`${selected.provider}/${selected.id}`, "cursor/grok-4.7");
}, ompw);
console.log("Work OMP startup, scoped subscription lookup and Cursor Grok picker passed");
TS
