#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
acpx="$(command -v acpx || true)"
node="$(command -v node || true)"
if [[ "$acpx" == */mise/shims/* ]] && command -v mise >/dev/null; then
  acpx="$(mise which acpx 2>/dev/null || true)"
  node="$(mise which node 2>/dev/null || true)"
fi
bun - "$repo_root/modules/omp/skills/council" "$(command -v omp || true)" "$(command -v ovnfs || true)" "$acpx" "$node" <<'TS'
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";

const [council, omp, ovnfs, acpx, node] = process.argv.slice(2);
const { withReviewWorkspace } = await import(join(council, "workspace.ts"));
const { runReviewer } = await import(join(council, "review.ts"));
const fixture = mkdtempSync(join(realpathSync("/tmp"), "omp-council-workspace-test-"));
const home = join(fixture, "home");
const bin = join(fixture, "bin");
const repo = join(fixture, "private-repo");
const mount = join(fixture, "mount");
const patch = join(fixture, "changes.patch");
const gitPath = Bun.which("git")!;
const inheritedPath = process.env.PATH!;
const targetBin = join(repo, "bin");
const path = [targetBin, bin, ...(node ? [dirname(node)] : []), inheritedPath].join(delimiter);
const env = { HOME: home, PATH: path, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (...args: string[]) => execFileSync(gitPath, args, { cwd: repo, env, encoding: "utf8" }).trim();
const below = (rel: string) => join(repo, rel);
const testFile = (target: string, text: string) => {
  writeFileSync(target, text);
  chmodSync(target, 0o700);
};

function protocol(command: string, args: string[], cwd: string, childEnv: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { cwd, env: childEnv, signal: AbortSignal.timeout(8000), stdio: ["pipe", "pipe", "pipe"] });
  let diagnostic = "";
  child.on("error", error => { diagnostic += error.message; });
  child.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-1000); });
  child.stdin.on("error", () => {});
  const closed = Promise.withResolvers<number | null>();
  child.once("close", closed.resolve);
  const input = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  return {
    async send(method: string, params: unknown) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
      for (;;) {
        const next = await input.next();
        assert.equal(next.done, false, `peer closed before ${method} replied: ${diagnostic}`);
        const reply = JSON.parse(next.value);
        if (reply.id === id) return reply;
      }
    },
    async close() {
      child.stdin.end();
      await closed.promise;
    },
  };
}

try {
  for (const dir of [home, bin, repo, mount, join(home, ".local", "bin"), join(repo, "src"), join(repo, ".omp")]) mkdirSync(dir, { recursive: true });
  git("init", "-q", "--template=");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@localhost");
  writeFileSync(below("src/caller.ts"), "before\nneedle.* pinned\nafter\n");
  writeFileSync(below("src/no-match.ts"), "needlexx not literal\n");
  writeFileSync(below("src/many.txt"), "repeat-match\n".repeat(60));
  writeFileSync(below(".gitignore"), "ignored.txt\n");
  writeFileSync(below(".omp/config.yml"), "invalid to load at startup [");
  writeFileSync(below(".acpxrc.json"), "invalid to load at startup {");
  writeFileSync(below("bunfig.toml"), 'preload = ["./preload.ts"]\n');
  writeFileSync(below("preload.ts"), 'throw new Error("project preload must not run");\n');
  writeFileSync(below("removed.ts"), "removed line\n");
  writeFileSync(join(fixture, "outside.txt"), "needle.* outside\n");
  symlinkSync(join(fixture, "outside.txt"), below("escape"));
  symlinkSync(fixture, below("escape-dir"));
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("rm", "--quiet", "removed.ts");
  git("update-index", "--add", "--cacheinfo", `160000,${base},gitlink`);
  git("commit", "-qm", "pinned change");
  const head = git("rev-parse", "HEAD");
  const dirty = "needle.* dirty worktree\n";
  writeFileSync(below("src/caller.ts"), dirty);
  writeFileSync(below("ignored.txt"), "needle.* ignored\n");
  const fullPatch = "x".repeat(16383) + "雪\n" + git("diff", base, head) + "\n";
  writeFileSync(patch, fullPatch);

  // Exercise native Git checkout contents through a CLI fixture when ovnfs is not available in CI.
  // The production owner must call cleanup, and the independent reviewer processes record
  // whether the checkout still existed when each of them acknowledged cancellation.
  const mock = join(bin, "ovnfs");
  const latestCwd = join(fixture, "latest-cwd");
  const holdNew = join(fixture, "hold-new");
  testFile(mock, `#!${process.execPath}
    import {execFileSync} from 'node:child_process';
    import {existsSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
    const args = process.argv.slice(2);
    const at = (name) => args[args.indexOf(name)+1];
    const name = args[0] === '--json' ? at('--name') : args[1];
    const path = ${JSON.stringify(mount)} + '/' + name;
    if (args[0] === '--json') {
      mkdirSync(path);
      const seed = args[2];
      execFileSync(${JSON.stringify(gitPath)}, ['-C', seed, '--work-tree='+path, 'checkout', '--force', at('--rev'), '--', '.']);
      writeFileSync(${JSON.stringify(latestCwd)}, path);
      for (let i = 0; i < 300 && existsSync(${JSON.stringify(holdNew)}); i++) await Bun.sleep(10);
      console.log(JSON.stringify({checkout:{path,name,id:name+'-owned'}}));
    } else if (args[0] === 'rm' && at('--if-id') === name+'-owned') {
      rmSync(path,{recursive:true});
    } else process.exit(1);
  `);
  testFile(join(bin, "omp"), "#!/bin/sh\nexit 1\n");
  testFile(join(bin, "agy"), "#!/bin/sh\nexit 1\n");
  const overlays = join(home, ".omp", "agent", "overlays");
  mkdirSync(overlays, { recursive: true });
  symlinkSync(join(council, "../../overlays/reset.yml"), join(overlays, "reset.yml"));
  writeFileSync(join(overlays, "astra.yml"), "modelRoles: {default: council-test/not-selected}\n");
  writeFileSync(join(overlays, "sol.yml"), "modelRoles: {default: council-test/fixture}\n");
  testFile(join(bin, "acpx"), `#!${process.execPath}
    import {existsSync, writeFileSync} from 'node:fs';
    import {basename} from 'node:path';
    const agent = process.argv[process.argv.indexOf('--agent')+1];
    const policy = JSON.parse(process.argv[process.argv.indexOf('--permission-policy')+1]);
    const member = agent.includes("/profile-sol.yml") ? "omp-sol" : basename(agent.match(/^"([^"]+)"/)[1]);
    const marker = ${JSON.stringify(fixture)} + '/' + member;
    process.on('SIGINT', () => setTimeout(() => {
      writeFileSync(marker + '.closed', String(existsSync(process.cwd())));
      process.exit(130);
    }, member === 'omp' ? 20 : 75));
    await new Response(Bun.stdin.stream()).text();
    writeFileSync(marker + '.ready', JSON.stringify({ cwd: process.cwd(), pid: process.pid, policy }));
    setInterval(() => {}, 1000);
  `);
  process.env.HOME = home;
  process.env.PATH = path;
  mkdirSync(targetBin);
  const unexpected = join(fixture, "untrusted-command-executed");
  for (const name of ["acpx", "omp", "agy", "bun", "git", "ovnfs"]) {
    testFile(join(targetBin, name), `#!/bin/sh\nprintf '%s' ${name} > ${JSON.stringify(unexpected)}\nexit 1\n`);
  }

  const controller = new AbortController();
  let opened: string | undefined;
  let config: string | undefined;
  const discussion = join(fixture, "discussion.jsonl");
  const comments = "a".repeat(17000) + "last inline reply";
  writeFileSync(discussion, comments);
  const target = { repo, head, roots: [repo] as [string], discussion };
  await withReviewWorkspace(target, patch, controller.signal, async workspace => {
    ({ cwd: opened, mcpConfig: config } = workspace);
    assert.equal(readFileSync(join(opened, "source", "src", "caller.ts"), "utf8"), "before\nneedle.* pinned\nafter\n");
    for (const candidate of [".omp", ".acpxrc.json", "bunfig.toml", "preload.ts"]) assert.ok(!existsSync(join(opened, candidate)), candidate);
    assert.ok(!existsSync(join(opened, "source", "ignored.txt")));
    const { mcpServers } = JSON.parse(readFileSync(config, "utf8"));
    const [{ command, args }] = mcpServers;
    const client = protocol(command, args, opened, env);
    const call = async (name: string, args: object) => (await client.send("tools/call", { name, arguments: args })).result;
    const read = (args: object) => call("read_review_source", args);
    const search = (args: object) => call("search_review_source", args);
    const output = (result: { content: { text: string }[]; isError?: boolean }) => {
      assert.notEqual(result.isError, true, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    try {
      await client.send("initialize", { protocolVersion: "2025-11-25" });
      const source = output(await read({ path: "src/caller.ts", start: 2, end: 2 }));
      assert.deepEqual(source.lines, ["needle.* pinned"]);
      assert.equal(source.nextLine, 3);
      const first = output(await read({ input: "patch" }));
      assert.equal(first.nextOffset, 16383);
      const next = output(await read({ input: "patch", offset: first.nextOffset }));
      assert.match(next.text, /-removed line/);
      assert.equal(first.text + next.text, fullPatch);
      assert.equal(next.nextOffset, null);
      const thread = output(await read({ input: "discussion" }));
      const tail = output(await read({ input: "discussion", offset: thread.nextOffset }));
      assert.equal(thread.text + tail.text, comments);
      assert.equal(tail.nextOffset, null);
      assert.deepEqual(output(await search({ query: "needle.*", path: "src" })).matches, [{ path: "src/caller.ts", line: 2, text: "needle.* pinned" }]);
      assert.deepEqual(output(await search({ query: "needle.*" })).matches, [{ path: "src/caller.ts", line: 2, text: "needle.* pinned" }]);
      const bounded = output(await search({ query: "repeat-match" }));
      assert.ok(bounded.matches.length > 0 && bounded.matches.length < 60 && bounded.truncated);
      for (const path of ["../outside.txt", join(fixture, "outside.txt"), "src/../src/caller.ts", ".git/config", ".Git/HEAD", "ignored.txt", "escape", "escape-dir/outside.txt", "gitlink", "removed.ts"]) {
        assert.equal((await read({ path })).isError, true, path);
      }
      assert.equal((await search({ query: "needle.*", path: "../outside.txt" })).isError, true);
      assert.equal((await client.send("tools/call", { name: "bash", arguments: { command: "pwd" } })).error.code, -32602);
    } finally {
      await client.close();
    }
    const review = Promise.all(["omp", "omp-sol", "agy"].map(member =>
      runReviewer(member, Buffer.from("fixture review"), { signal: controller.signal, workspace, excludedRoots: [repo] })));
    try {
      const readyFiles = [join(fixture, "omp.ready"), join(fixture, "omp-sol.ready"), join(fixture, "agy.ready")];
      for (let i = 0; i < 300 && !readyFiles.every(existsSync); i++) await Bun.sleep(10);
      for (const ready of readyFiles) assert.equal(JSON.parse(readFileSync(ready, "utf8")).cwd, opened);
      assert.deepEqual(JSON.parse(readFileSync(join(fixture, "agy.ready"), "utf8")).policy, {
        autoApprove: ["mcp tool read_review_source", "mcp tool search_review_source"],
        defaultAction: "deny",
      });
      assert.deepEqual(JSON.parse(readFileSync(join(fixture, "omp.ready"), "utf8")).policy, { defaultAction: "deny" });
    } finally {
      controller.abort();
      const reports = await review;
      assert.ok(reports.every(({ error }) => /cancelled/i.test(error ?? "")));
    }
    for (const member of ["omp", "omp-sol", "agy"]) {
      assert.equal(readFileSync(join(fixture, `${member}.closed`), "utf8"), "true");
      const { pid } = JSON.parse(readFileSync(join(fixture, `${member}.ready`), "utf8"));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
  });
  assert.ok(!existsSync(opened!) && !existsSync(config!), "cleanup after cancelled reviewers");

  // Topic source workspace omits patch/discussion inputs from read_review_source while keeping tracked source browsing.
  await withReviewWorkspace({ repo, head, roots: [repo] as [string] }, undefined, undefined, async workspace => {
    const { mcpServers } = JSON.parse(readFileSync(workspace.mcpConfig, "utf8"));
    const [{ command, args }] = mcpServers;
    const client = protocol(command, args, workspace.cwd, env);
    try {
      await client.send("initialize", { protocolVersion: "2025-11-25" });
      const listed = (await client.send("tools/list", {})).result.tools;
      const readTool = listed.find((t: { name: string }) => t.name === "read_review_source");
      assert.equal("input" in readTool.inputSchema.properties, false, "topic source reader must not advertise diff/discussion inputs");
      assert.equal("offset" in readTool.inputSchema.properties, false);
      const sourceRes = (await client.send("tools/call", { name: "read_review_source", arguments: { path: "src/caller.ts", start: 2, end: 2 } })).result;
      assert.notEqual(sourceRes.isError, true);
      assert.deepEqual(JSON.parse(sourceRes.content[0].text).lines, ["needle.* pinned"]);
      const searchRes = (await client.send("tools/call", { name: "search_review_source", arguments: { query: "needle.*", path: "src" } })).result;
      assert.notEqual(searchRes.isError, true);
      assert.deepEqual(JSON.parse(searchRes.content[0].text).matches, [{ path: "src/caller.ts", line: 2, text: "needle.* pinned" }]);
      const badInput = (await client.send("tools/call", { name: "read_review_source", arguments: { input: "patch" } })).result;
      assert.equal(badInput.isError, true, "topic source reader rejects patch input requests");
    } finally {
      await client.close();
    }
  });
  await assert.rejects(withReviewWorkspace(target, patch, undefined, async () => { throw new Error("fixture failure"); }), /fixture failure/);
  assert.ok(!existsSync(readFileSync(latestCwd, "utf8")), "cleanup after owner failure");

  // Simulate cancellation while the daemon has created the checkout but the CLI
  // hasn't returned its ownership ID. The review must never run or leak the checkout.
  rmSync(latestCwd);
  writeFileSync(holdNew, "");
  const acquiring = new AbortController();
  const acquisition = assert.rejects(withReviewWorkspace(target, patch, acquiring.signal, async () => {
    assert.fail("started a review after cancellation");
  }), { name: "AbortError" });
  try {
    for (let i = 0; i < 200 && !existsSync(latestCwd); i++) await Bun.sleep(10);
    assert.ok(existsSync(readFileSync(latestCwd, "utf8")));
    acquiring.abort();
  } finally {
    rmSync(holdNew);
    await acquisition;
  }
  assert.ok(!existsSync(readFileSync(latestCwd, "utf8")), "cleanup after cancellation during acquisition");
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.equal(readFileSync(below("src/caller.ts"), "utf8"), dirty);
  if (omp && acpx) {
    for (const [name, command] of [["omp", omp], ["acpx", acpx]]) {
      const launcher = join(bin, name);
      rmSync(launcher);
      symlinkSync(command, launcher);
    }
    await withReviewWorkspace(target, patch, undefined, probeInstalledAcpx);
  } else console.log("skip: native OMP through acpx (omp or acpx not installed)");
  if (ovnfs) await probeInstalledOvnfs(ovnfs, head);
  else console.log("skip: native ovnfs probe (ovnfs not installed)");
  assert.ok(!existsSync(unexpected), "a launcher from the selected repository was executed");
} finally {
  process.env.PATH = inheritedPath;
  rmSync(fixture, { recursive: true, force: true });
}

async function probeInstalledAcpx(workspace: { cwd: string; mcpConfig: string }) {
  const readName = "mcp__council_source_read_review_source";
  const searchName = "mcp__council_source_search_review_source";
  const requests: { tools?: { function: { name: string } }[]; messages: { role: string; content: unknown }[] }[] = [];
  // Only a canned local protocol peer; no model runs and no provider credentials.
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.method !== "POST") return new Response(null, { status: 404 });
    if (new URL(request.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 });
    const body = await request.json();
    requests.push(body);
    const nth = requests.length;
    const hasTools = Boolean(body.tools?.length);
    const tool = !hasTools ? undefined
      : nth === 1 ? { name: readName, arguments: JSON.stringify({ path: "src/caller.ts", start: 2, end: 2 }) }
      : nth === 2 ? { name: searchName, arguments: JSON.stringify({ query: "needle.*", path: "src" }) } : undefined;
    const chunk = (delta: unknown, finish_reason: string | null) => JSON.stringify({ id: `fixture-${nth}`, object: "chat.completion.chunk", created: 0, model: "fixture", choices: [{ index: 0, delta, finish_reason }] });
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${nth}`, type: "function", function: tool }] } : { role: "assistant", content: "fixture-done" };
    return new Response(`data: ${chunk(delta, null)}\n\ndata: ${chunk({}, tool ? "tool_calls" : "stop")}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  } });
  const agent = join(home, ".omp", "agent");
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, "models.yml"), JSON.stringify({ providers: { "council-test": {
    baseUrl: `http://127.0.0.1:${server.port}/v1`, auth: "none", api: "openai-completions",
    models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"], contextWindow: 12000, maxTokens: 1000 }],
  } } }));
  const config = join(agent, "config.yml");
  writeFileSync(config, JSON.stringify({ modelRoles: { default: "council-test/not-selected" }, setupVersion: 3 }));
  try {
    const review = await runReviewer("omp-sol", Buffer.from("Exercise the offline fixture."), {
      signal: AbortSignal.timeout(8000), workspace, excludedRoots: [repo],
    });
    assert.equal(review.report, "fixture-done", review.error);
    assert.equal(requests.length, 3);
    for (const { tools } of requests) assert.deepEqual(tools?.map(tool => tool.function.name).sort(), [readName, searchName].sort());
    const results = requests[2].messages.filter(message => message.role === "tool").map(message => JSON.stringify(message.content));
    assert.equal(results.length, 2);
    assert.match(results[0], /needle\.\* pinned/);
    assert.match(results[1], /src\/caller\.ts.*needle\.\* pinned/);
    const rules = readFileSync(join(council, "../review-triage/PR-REVIEW.md"), "utf8").trim();
    const simplifyRules = readFileSync(join(council, "../simplify/SIMPLIFY.md"), "utf8").trim();
    const hasSystemText = (req: typeof requests[number], needle: string) =>
      req.messages.some(({ role, content }) =>
        (role === "system" || role === "developer")
        && (Array.isArray(content) ? content.map(part => part.text).join("") : String(content)).includes(needle));
    assert.ok(hasSystemText(requests[0], rules), "skill-disabled council reviewer did not receive the shared PR rules as instructions");
    assert.ok(hasSystemText(requests[0], simplifyRules), "skill-disabled council reviewer did not receive the shared simplification principles as instructions");
    requests.length = 0;
    writeFileSync(config, JSON.stringify({ modelRoles: { default: "council-test/fixture" }, setupVersion: 3 }));
    const topic = await runReviewer("omp", Buffer.from("Exercise offline topic fixture."), {
      signal: AbortSignal.timeout(8000), excludedRoots: [repo], mode: "topic",
    });
    assert.equal(topic.report, "fixture-done", topic.error);
    assert.ok(hasSystemText(requests[0], simplifyRules), "skill-disabled topic council reviewer did not receive simplification principles");
    assert.equal(hasSystemText(requests[0], rules), false, "skill-disabled topic council reviewer must not receive PR review rules");
    console.log("native acpx / OMP ACP: only the two confined tools advertised and executed offline");
  } finally {
    server.stop(true);
  }
}

async function probeInstalledOvnfs(ovnfs: string, head: string) {
  const state = join(fixture, "ovnfs-state");
  const nativeMount = join(fixture, "ovnfs-mount");
  const native = ["--state", state, "--mount", nativeMount];
  const daemon = spawn(ovnfs, [...native, "serve", "--idle-exit=0"], { cwd: fixture, env, stdio: "ignore" });
  const exited = Promise.withResolvers<void>();
  let ended = false;
  daemon.on("error", () => {});
  daemon.once("close", () => { ended = true; exited.resolve(); });
  try {
    let available = false;
    for (let i = 0; i < 30 && !ended; i++) {
      try {
        execFileSync(ovnfs, [...native, "status"], { cwd: fixture, env, stdio: "ignore", timeout: 250 });
        available = true;
        break;
      } catch { await Bun.sleep(50); }
    }
    if (!available) {
      console.log("skip: native ovnfs probe (private daemon or mount unavailable)");
      return;
    }
    testFile(join(bin, "ovnfs"), `#!/bin/sh\nexec ${JSON.stringify(ovnfs)} --state ${JSON.stringify(state)} --mount ${JSON.stringify(nativeMount)} "$@"\n`);
    let checkout: string | undefined;
    await withReviewWorkspace({ repo, head, roots: [repo] }, patch, undefined, async ({ cwd }) => {
      checkout = cwd;
      assert.equal(readFileSync(join(cwd, "source", "src", "caller.ts"), "utf8"), "before\nneedle.* pinned\nafter\n");
      assert.ok(!existsSync(join(cwd, "bunfig.toml")));
    });
    assert.ok(checkout?.startsWith(nativeMount + "/"));
    const inventory = execFileSync(ovnfs, [...native, "--json", "ls"], { cwd: fixture, env, encoding: "utf8" });
    assert.deepEqual(JSON.parse(inventory).checkouts, []);
    console.log("native ovnfs: trusted seed materialized and owned checkout removed");
  } finally {
    if (!ended) {
      try { execFileSync(ovnfs, [...native, "stop"], { cwd: fixture, env, stdio: "ignore", timeout: 2000 }); }
      catch { daemon.kill("SIGTERM"); }
    }
    await exited.promise;
  }
}
TS
