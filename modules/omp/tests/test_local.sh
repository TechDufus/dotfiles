#!/usr/bin/env bash
set -euo pipefail

module="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
omp_bin="${OMP_BIN:-$(command -v omp || true)}"
if [ -z "$omp_bin" ]; then
  echo "omp-local: optional OMP host not installed; skipping runtime integration"
  exit 0
fi
root="$(mktemp -d "${TMPDIR:-/tmp}/omp-local.XXXXXX")"
trap 'rm -rf "$root"' EXIT
mkdir -p "$root/bin" "$root/work/.omp" "$root/tmp"
ln -s "$omp_bin" "$root/bin/omp"
cd "$root/work"
env -i PATH="$root/bin:$PATH" HOME="$root/home" TMPDIR="$root/tmp" XDG_CONFIG_HOME="$root/config" \
  XDG_CACHE_HOME="$root/cache" XDG_DATA_HOME="$root/data" XDG_STATE_HOME="$root/state" \
  MISE_DATA_DIR="$root/mise" bun - "$module" <<'TS'
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const module = process.argv[2];
const launcher = join(module, "../zsh/zsh/omp_functions.zsh");
const agent = join(process.env.HOME!, ".omp/profiles/local/agent");
const cloud = "other/project";
await writeFile(".omp/config.yml", JSON.stringify({ modelRoles: { default: cloud, task: cloud, judge: cloud, web: cloud } }));
async function run(args: string[], input = "") {
  const proc = Bun.spawn(["zsh", "-f", "-c", 'source "$1"; shift; omp-local "$@"', "--", launcher, ...args], {
    env: { ...process.env, PI_SMOL_MODEL: cloud }, stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 10000,
  });
  const out = new Response(proc.stdout).text();
  const err = new Response(proc.stderr).text();
  if (input) proc.stdin.write(input);
  proc.stdin.end();
  return { code: await proc.exited, out: await out, err: await err };
}
const rpc = ["--no-session", "--mode", "rpc"];
assert.match((await run(rpc)).err, /profile not installed/);
await mkdir(agent, { recursive: true });
let ids: string[] | null = ["org/first"];
let searchUp = true;
const searches: URL[] = [];
const chatTargets = new Set<string>();
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const url = new URL(req.url);
  if (url.pathname === "/v1/models" && ids) {
    return Response.json({ data: ids.map(id => ({ id, object: "model", max_model_len: 49152 })) });
  }
  if (url.pathname.endsWith("/chat/completions")) {
    const { model } = await req.json();
    chatTargets.add(`${url.pathname} ${model}`);
    const chunk = { id: "local", model, object: "chat.completion.chunk", choices: [
      { index: 0, delta: { role: "assistant", content: "Local reply" }, finish_reason: "stop" },
    ] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  }
  if (url.pathname === "/search") {
    searches.push(url);
    if (searchUp) return Response.json({ results: [{ title: "Local result", url: "https://example.org/result", content: "Answer" }] });
    return new Response("search unavailable", { status: 403 });
  }
  return new Response("unavailable", { status: 503 });
} });
try {
  const config = Bun.YAML.parse(await Bun.file(join(module, "profiles/local/config.yml")).text());
  const models = Bun.YAML.parse(await Bun.file(join(module, "profiles/local/models.yml")).text());
  const baseUrl = `http://127.0.0.1:${server.port}`;
  models.providers.moriarty.baseUrl = `${baseUrl}/v1`;
  models.providers.other = { baseUrl: `${baseUrl}/other`, api: "openai-completions", auth: "none", models: [{ id: "project" }] };
  config.searxng.endpoint = baseUrl;
  await writeFile(join(agent, "config.yml"), JSON.stringify(config));
  await writeFile(join(agent, "models.yml"), JSON.stringify(models));

  for (const id of ["org/first", "replacement:latest"]) {
    ids = [id];
    const result = await run(rpc, '{"type":"get_state","id":"state"}\n{"type":"get_model_picker","id":"picker"}\n');
    assert.equal(result.code, 0, result.err);
    const frames = result.out.trim().split("\n").map(line => JSON.parse(line));
    const model = frames.find(frame => frame.id === "state").data.model;
    assert.deepEqual([model.provider, model.id, model.contextWindow], ["moriarty", id, 49152]);
    const picker = frames.find(frame => frame.id === "picker").data;
    assert.deepEqual(picker.rows.map(row => `${row.provider}/${row.id}`), [`moriarty/${id}`]);
  }
  const chat = await run(["--no-session", "-p", "Hello"]);
  assert.equal(chat.code, 0, chat.err);
  assert.match(chat.out, /Local reply/);
  // OMP may probe reasoning levels before the first turn. All calls must stay local.
  assert.deepEqual([...chatTargets], ["/v1/chat/completions replacement:latest"]);
  for (ids of [[], ["first", "second"], null]) {
    const rejected = await run(rpc);
    assert.notEqual(rejected.code, 0, "must not use the cached model or the project provider");
    assert.match(rejected.err, ids ? /expected one usable model/ : /HTTP 503/);
  }
  const search = await run(["search", "private query", "--compact", "--limit=1"]);
  assert.equal(search.code, 0, search.err + search.out);
  assert.match(search.out, /Local result/);
  assert.equal(searches[0].searchParams.get("q"), "private query");
  assert.equal(searches[0].searchParams.get("format"), "json");
  searchUp = false;
  const failed = await run(["search", "second query"]);
  assert.notEqual(failed.code, 0);
  assert.match(failed.out + failed.err, /403|search unavailable|forbidden/i);
  assert.doesNotMatch(failed.out, /Local result/);
  console.log("omp-local: live model swap, scoped picker, unavailable and ambiguous models, native search and failure passed");
} finally {
  server.stop(true);
}
TS
