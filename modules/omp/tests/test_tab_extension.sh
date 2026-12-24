#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/omp-tab-ext.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT

export HOME="$scratch/home"
export XDG_STATE_HOME="$scratch/state"
export XDG_CONFIG_HOME="$scratch/config"
export XDG_DATA_HOME="$scratch/data"
export XDG_CACHE_HOME="$scratch/cache"
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL=/dev/null
unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_COMMON_DIR TERN_PANE TERN_PANE_SOCKET TERN_WINDOW_KEY

mkdir -p "$HOME/.local/bin" "$scratch/repos" "$scratch/checkouts"
cp "$repo_root/modules/omp/bin/"omp-* "$HOME/.local/bin/"

# Set up bare origin + source repository
git init -q --bare "$scratch/repos/origin.git"
git -C "$scratch/repos/origin.git" symbolic-ref HEAD refs/heads/main
git clone -q "$scratch/repos/origin.git" "$scratch/repos/app"
git -C "$scratch/repos/app" config user.name "Test User"
git -C "$scratch/repos/app" config user.email "test@example.invalid"
git -C "$scratch/repos/app" config commit.gpgSign false
printf 'base\n' > "$scratch/repos/app/README.md"
git -C "$scratch/repos/app" add README.md
git -C "$scratch/repos/app" commit -qm "base commit"
git -C "$scratch/repos/app" push -qu origin main
git -C "$scratch/repos/app" remote set-head origin main
git -C "$scratch/repos/app" remote set-url origin "git@github.com:acme/app.git"

bun - "$repo_root/modules/omp/extensions/tab" "$scratch" <<'TS'
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";

const [, , tabDir, scratch] = process.argv;
const { default: tabExtension } = await import(path.join(tabDir, "index.ts"));

const home = process.env.HOME!;
const stateRoot = path.join(process.env.XDG_STATE_HOME!, "omp", "tabs");
const appRepo = path.join(scratch, "repos", "app");
const checkoutsRoot = path.join(scratch, "checkouts");

const execReal = (command: string, args: string[], opts?: { cwd?: string; timeout?: number }) =>
	new Promise<{ stdout: string; stderr: string; code: number; killed?: boolean }>(resolve => {
		execFile(command, args, { cwd: opts?.cwd, timeout: opts?.timeout ?? 15_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
			if (!err) return resolve({ stdout, stderr, code: 0 });
			const e = err as { code?: number | string; killed?: boolean };
			resolve({
				stdout: stdout ?? "",
				stderr: stderr ?? String(err),
				code: typeof e.code === "number" ? e.code : 1,
				killed: e.killed,
			});
		});
	});

// Stateful mock for ovnfs + tern + gh, delegating git to real git!
interface MockCheckout {
	name: string;
	id: string;
	path: string;
	source: string;
	base: string;
	git: boolean;
	dirty: boolean;
	created: string;
	touched: string;
}

interface MockPane {
	id: number;
	tabId: number;
	sessionId: number;
	tabName: string | null;
	title: string;
	cwd: string;
	state?: "working" | "waiting_input" | "idle" | "exited";
	model?: string | null;
	ompSessionFile?: string | null;
	runningLine?: string | null;
	lastMessage?: string | null;
	ranCommands: string[];
	transcript?: Array<{ role: string; text: string }>;
}

const PARENT_SESSION_FILE = path.join(home, ".omp/agent/sessions/app/parent.jsonl");
const checkouts = new Map<string, MockCheckout>();
const panes = new Map<number, MockPane>();
let nextId = 100;
let focusedPaneId = 10;
const calls: Array<{ command: string; args: string[] }> = [];
const mergedPrs: Array<{ number: number; url: string; headRefName: string; headRefOid: string }> = [];
const appliedCheckouts: string[] = [];

panes.set(10, {
	id: 10,
	tabId: 11,
	sessionId: 1,
	tabName: "Parent",
	title: "Parent OMP",
	cwd: appRepo,
	state: "idle",
	model: "GPT-6.3 Astra",
	ompSessionFile: PARENT_SESSION_FILE,
	runningLine: `omp --config ${home}/.omp/agent/overlays/reset.yml --config ${home}/.omp/agent/overlays/astra.yml`,
	lastMessage: "Ready",
	ranCommands: [],
});

async function createRealGitCheckoutDir(name: string, rev: string, dirtyFlag = false): Promise<MockCheckout> {
	const coPath = path.join(checkoutsRoot, name);
	await rm(coPath, { recursive: true, force: true });
	// Clone locally from appRepo to simulate an isolated checkout with its own private .git directory.
	const cloned = await execReal("git", ["clone", "-q", appRepo, coPath]);
	assert.equal(cloned.code, 0, cloned.stderr);
	await execReal("git", ["-C", coPath, "config", "user.name", "Test User"]);
	await execReal("git", ["-C", coPath, "config", "user.email", "test@example.invalid"]);
	await execReal("git", ["-C", coPath, "config", "commit.gpgSign", "false"]);
	const checked = await execReal("git", ["-C", coPath, "checkout", "-q", "--detach", rev]);
	assert.equal(checked.code, 0, checked.stderr);
	const co: MockCheckout = {
		name,
		id: `ID_${name.toUpperCase()}`,
		path: coPath,
		source: appRepo,
		base: "b_base",
		git: true,
		dirty: dirtyFlag,
		created: "2026-12-24T08:00:00Z",
		touched: "2026-12-24T08:05:00Z",
	};
	checkouts.set(name, co);
	return co;
}

const mockExec = async (command: string, args: string[], opts?: { cwd?: string; timeout?: number }) => {
	calls.push({ command, args });
	if (command === "git") {
		// Prevent live network fetch against git@github.com:acme/app.git; simulate local origin fetch.
		if (args.includes("fetch")) {
			return { stdout: "", stderr: "", code: 0 };
		}
		return execReal(command, args, opts);
	}

	if (command === "ovnfs") {
		const filtered = args.filter(a => a !== "--json");
		const sub = filtered[0];
		if (sub === "ls") {
			return { stdout: JSON.stringify({ checkouts: Array.from(checkouts.values()), snapshots: [] }), stderr: "", code: 0 };
		}
		if (sub === "new") {
			const revIdx = filtered.indexOf("--rev");
			const nameIdx = filtered.indexOf("--name");
			const rev = revIdx >= 0 ? filtered[revIdx + 1] : "HEAD";
			const name = nameIdx >= 0 ? filtered[nameIdx + 1] : `co-${++nextId}`;
			const co = await createRealGitCheckoutDir(name, rev, false);
			return { stdout: JSON.stringify({ checkout: co }), stderr: "", code: 0 };
		}
		if (sub === "rm") {
			const name = filtered[1];
			const co = checkouts.get(name);
			if (!co) return { stdout: "", stderr: `unknown checkout ${name}`, code: 1 };
			checkouts.delete(name);
			await rm(co.path, { recursive: true, force: true });
			return { stdout: "", stderr: "", code: 0 };
		}
		if (sub === "diff") {
			const name = filtered[1];
			return { stdout: `diff --git a/file.txt b/file.txt\n+// change in ${name}\n`, stderr: "", code: 0 };
		}
		if (sub === "apply") {
			const name = filtered[1];
			appliedCheckouts.push(name);
			return { stdout: `applied ${name}`, stderr: "", code: 0 };
		}
		return { stdout: "", stderr: `unsupported ovnfs ${sub}`, code: 1 };
	}

	if (command === "tern") {
		const sub = args[0];
		if (sub === "ls") {
			const tabs = Array.from(panes.values()).map((p, idx) => ({
				id: p.tabId,
				number: idx + 1,
				name: p.tabName,
				shown: p.id === focusedPaneId,
				blocks: [{
					id: p.id,
					title: p.title,
					cwd: p.cwd,
					program: "/opt/homebrew/bin/zsh",
					exited: p.state === "exited" ? 0 : null,
					focused: p.id === focusedPaneId,
					live: p.state !== "exited",
				}],
			}));
			return {
				stdout: JSON.stringify({
					sessions: [{ id: 1, name: "Workspace", shown: true, tabs }],
				}),
				stderr: "",
				code: 0,
			};
		}
		if (sub === "agents") {
			if (args[1] === "--json") {
				const list = Array.from(panes.values())
					.filter(p => p.state !== undefined)
					.map(p => ({
						pane: p.id,
						session: p.sessionId,
						tab: p.tabId,
						cwd: p.cwd,
						title: p.title,
						state: p.state,
						model: p.model ?? null,
						command: null,
						omp_session_file: p.ompSessionFile ?? null,
						running: p.runningLine ? { line: p.runningLine, ms: 1000 } : null,
						last_message: p.lastMessage ?? null,
					}));
				return { stdout: JSON.stringify(list), stderr: "", code: 0 };
			}
			if (args[1] === "transcript") {
				const paneId = Number(args[2]);
				const p = panes.get(paneId);
				return { stdout: JSON.stringify({ messages: p?.transcript ?? [] }), stderr: "", code: 0 };
			}
			if (args[1] === "wait") {
				const paneId = Number(args[2]);
				const p = panes.get(paneId);
				return { stdout: JSON.stringify({ state: p?.state ?? "idle", message: p?.lastMessage ?? "done" }), stderr: "", code: 0 };
			}
		}
		if (sub === "new" && args[1] === "tab") {
			const cwdIdx = args.indexOf("--cwd");
			const cwd = cwdIdx >= 0 ? args[cwdIdx + 1] : appRepo;
			const tabId = ++nextId;
			const blockId = ++nextId;
			panes.set(blockId, {
				id: blockId,
				tabId,
				sessionId: 1,
				tabName: null,
				title: "zsh",
				cwd,
				state: "working",
				model: "GPT-6.3 Astra",
				ranCommands: [],
			});
			return { stdout: JSON.stringify({ session: 1, tab: tabId, block: blockId }), stderr: "", code: 0 };
		}
		if (sub === "rename") {
			const p = panes.get(Number(args[1]));
			if (p) p.tabName = args[2];
			return { stdout: JSON.stringify({ block: Number(args[1]) }), stderr: "", code: 0 };
		}
		if (sub === "wait") {
			return { stdout: JSON.stringify({ block: Number(args[1]), status: null }), stderr: "", code: 0 };
		}
		if (sub === "run") {
			const p = panes.get(Number(args[1]));
			if (p) p.ranCommands.push(args[2]);
			return { stdout: JSON.stringify({ block: Number(args[1]) }), stderr: "", code: 0 };
		}
		if (sub === "focus") {
			focusedPaneId = Number(args[1]);
			return { stdout: JSON.stringify({ block: focusedPaneId }), stderr: "", code: 0 };
		}
		if (sub === "close") {
			panes.delete(Number(args[1]));
			return { stdout: JSON.stringify({ block: Number(args[1]) }), stderr: "", code: 0 };
		}
		if (sub === "capture") {
			return { stdout: "captured terminal lines\n", stderr: "", code: 0 };
		}
		return { stdout: "", stderr: `unsupported tern ${sub}`, code: 1 };
	}

	if (command === "gh") {
		if (args[0] === "issue" && args[1] === "view") {
			return {
				stdout: JSON.stringify({ title: "Fix OAuth token refresh", labels: [{ name: "bug" }] }),
				stderr: "",
				code: 0,
			};
		}
		if (args[0] === "pr" && args[1] === "list") {
			return { stdout: JSON.stringify(mergedPrs), stderr: "", code: 0 };
		}
		return { stdout: "", stderr: `unsupported gh ${args.join(" ")}`, code: 1 };
	}

	return { stdout: "", stderr: `unexpected command ${command}`, code: 1 };
};

// Register extension in test harness
const tools = new Map<string, any>();
const hooks = new Map<string, any>();
let commandHandler: any;
let commandComplete: any;
const schema: any = new Proxy(() => schema, { get: () => schema });

tabExtension(
	{
		zod: schema,
		registerCommand: (_name: string, def: any) => {
			commandHandler = def.handler;
			commandComplete = def.getArgumentCompletions;
		},
		registerTool: (def: any) => {
			tools.set(def.name, def);
		},
		on: (name: string, fn: any) => hooks.set(name, fn),
	} as any,
	{
		exec: mockExec,
		env: { HOME: home, XDG_STATE_HOME: process.env.XDG_STATE_HOME, TERN_PANE: "10" },
		argv: ["omp", "--config", `${home}/.omp/agent/overlays/reset.yml`, "--config", `${home}/.omp/agent/overlays/astra.yml`],
		wrapperDir: path.join(home, ".local", "bin"),
		homeDir: home,
		stateRoot,
	},
);

const notices: Array<{ text: string; level?: string }> = [];
const widgets: Array<{ key: string; body: unknown }> = [];
const makeCtx = (cwd = appRepo, mode?: string) => ({
	cwd,
	hasUI: true,
	mode: mode ?? "rpc",
	agent: { kind: "main" },
	sessionManager: {
		getSessionFile: () => PARENT_SESSION_FILE,
		getBranch: () => [
			{ type: "message", message: { role: "user", content: "Refactor retry backoff" } },
			{ type: "message", message: { role: "assistant", content: "Ready to split this into a separate branch." } },
		],
	},
	ui: {
		notify: (text: string, level?: string) => notices.push({ text, level }),
		setWidget: (key: string, body: unknown) => widgets.push({ key, body }),
		custom: async () => undefined,
	},
});

const ctx = makeCtx();

// 1. Dry-run makes zero mutations and uses clean single-line plain-text notify (no raw Markdown)
await commandHandler("issue #535 --dry-run", ctx);
assert.equal(checkouts.size, 0, "dry-run must not create ovnfs checkout");
assert.equal(panes.size, 1, "dry-run must not create tern tab");
const dryNotice = notices.at(-1)!.text;
assert.match(dryNotice, /Dry-run:/);
assert.match(dryNotice, /fix\/issue-535-oauth-token-refresh/);
assert.match(dryNotice, /checkout app-issue-535-oauth-token-refresh/);
assert.match(dryNotice, /omp-astra/);
assert.doesNotMatch(dryNotice, /###|\|\s*---|\*\*|`|\n/, "notify toast must be plain single-line text without Markdown");

// 2. Real spawn with inherited wrapper (omp-astra) via /tab issue #535
await commandHandler("issue #535 -- add unit test", ctx);
const spawnNotice = notices.at(-1)!.text;
assert.match(spawnNotice, /^Spawned omp-astra/);
assert.doesNotMatch(spawnNotice, /###|\|\s*---|\*\*|`|\n/, "spawn notify toast must be plain single-line text without Markdown");
assert.equal(checkouts.size, 1);
const [spawnedCo] = Array.from(checkouts.values());
assert.equal(spawnedCo.name, "app-issue-535-oauth-token-refresh");
const spawnedBranch = (await execReal("git", ["-C", spawnedCo.path, "symbolic-ref", "--short", "HEAD"])).stdout.trim();
assert.equal(spawnedBranch, "fix/issue-535-oauth-token-refresh");

const spawnedPane = Array.from(panes.values()).find(p => p.id !== 10)!;
assert.equal(spawnedPane.ranCommands.length, 1);
assert.match(
	spawnedPane.ranCommands[0],
	/^printf '\\033\]0;%s\\007' 'Fix OAuth token refresh' && omp-astra "\$\(cat .+\.md\)"$/,
);
// Must NOT call `tern rename` (which pins tab.name permanently and blocks OMP/agy auto-titles).
assert.equal(spawnedPane.tabName, null, "tab.name must stay null so OMP/agy OSC titles can take over");
assert.equal(calls.some(c => c.command === "tern" && c.args[0] === "rename"), false, "must not call tern rename on spawned tabs");

// A brand-new idle live tab with no edits yet must NOT be prematurely flagged as merged/gc.
spawnedPane.state = "idle";
const freshAudit = await tools.get("tab_list").execute("t1b", { checkGithub: false }, undefined, undefined, ctx);
assert.deepEqual(freshAudit.details.gcEligible, [], "fresh live idle tab must not be flagged gc-eligible");

// Check ledger & prompt file permissions (0600)
const ledgerRaw = await readFile(path.join(stateRoot, "ledger.json"), "utf8");
const ledger = JSON.parse(ledgerRaw);
assert.equal(ledger.length, 1);
assert.equal((await stat(path.join(stateRoot, "ledger.json"))).mode & 0o077, 0);
assert.equal((await stat(ledger[0].promptFile)).mode & 0o077, 0);
const promptText = await readFile(ledger[0].promptFile, "utf8");
assert.match(promptText, /issue:\/\/acme\/app\/535/);
assert.match(promptText, /add unit test/);

// 3. Spawning from INSIDE an existing ovnfs checkout resolves back to canonical source repo (no nesting)
//    and explicit --agent agy uses `-i`!
const agyRes = await tools.get("tab_spawn").execute(
	"t1",
	{ mode: "context", agent: "agy", branch: "feat/agy-lane", instructions: "Ship it" },
	undefined,
	undefined,
	makeCtx(spawnedCo.path),
);
assert.match(agyRes.content[0].text, /agy/);
const agyCo = checkouts.get("app-agy-lane")!;
assert.equal(agyCo.source, appRepo, "nested invocation must target canonical source repo");
const agyPane = Array.from(panes.values()).find(p => p.cwd === agyCo.path)!;
assert.match(agyPane.ranCommands[0], /^printf '\\033\]0;%s\\007' 'Ship it' && agy -i "\$\(cat .+\.md\)"$/);

// 4. Audit + GC test matrix across all checkout states!
const baseSha = (await execReal("git", ["-C", appRepo, "rev-parse", "HEAD"])).stdout.trim();

// 4a. Make spawnedCo dirty -> protected
await writeFile(path.join(spawnedCo.path, "wip.txt"), "dirty\n");
spawnedPane.state = "idle";

// 4b. Keep agyPane working -> active, protected
agyPane.state = "working";

// 4c. unmerged-lane: clean tree, +1 unmerged commit -> protected
const unmergedCo = await createRealGitCheckoutDir("unmerged-lane", baseSha, true);
await execReal("git", ["-C", unmergedCo.path, "checkout", "-qb", "feat/unmerged"]);
await writeFile(path.join(unmergedCo.path, "u.txt"), "unmerged\n");
await execReal("git", ["-C", unmergedCo.path, "add", "u.txt"]);
await execReal("git", ["-C", unmergedCo.path, "commit", "-qm", "unmerged work"]);

// 4d. merged-git-lane: commit merged into main in source repo -> gc-eligible (merged_git)!
const mergedGitCo = await createRealGitCheckoutDir("merged-git-lane", baseSha, true);
await execReal("git", ["-C", mergedGitCo.path, "checkout", "-qb", "feat/merged-git"]);
await writeFile(path.join(mergedGitCo.path, "mg.txt"), "merged\n");
await execReal("git", ["-C", mergedGitCo.path, "add", "mg.txt"]);
await execReal("git", ["-C", mergedGitCo.path, "commit", "-qm", "merged commit"]);
const mergedGitSha = (await execReal("git", ["-C", mergedGitCo.path, "rev-parse", "HEAD"])).stdout.trim();
// Pull that commit into appRepo's main to simulate upstream regular merge.
await execReal("git", ["-C", appRepo, "fetch", "-q", mergedGitCo.path, "feat/merged-git"]);
await execReal("git", ["-C", appRepo, "merge", "--ff-only", "-q", mergedGitSha]);
// Also attach an idle Tern pane to verify gc closes its tab!
panes.set(500, {
	id: 500,
	tabId: 501,
	sessionId: 1,
	tabName: "merged-git-lane",
	title: "idle omp",
	cwd: mergedGitCo.path,
	state: "idle",
	ranCommands: [],
});

// 4e. squash-merged-pr: NOT a git ancestor of main, but matches merged PR #88 headRefName + headRefOid -> gc-eligible!
const squashCo = await createRealGitCheckoutDir("squash-merged-pr", baseSha, true);
await execReal("git", ["-C", squashCo.path, "checkout", "-qb", "feat/squash-pr"]);
await writeFile(path.join(squashCo.path, "sq.txt"), "squashed\n");
await execReal("git", ["-C", squashCo.path, "add", "sq.txt"]);
await execReal("git", ["-C", squashCo.path, "commit", "-qm", "squash PR commit"]);
const squashSha = (await execReal("git", ["-C", squashCo.path, "rev-parse", "HEAD"])).stdout.trim();
mergedPrs.push({
	number: 88,
	url: "https://github.com/acme/app/pull/88",
	headRefName: "feat/squash-pr",
	headRefOid: squashSha,
});

// 4f. squash-pr-followup: same branch name as merged PR #88, BUT extra local commit after merge -> MUST STAY PROTECTED!
const followUpCo = await createRealGitCheckoutDir("squash-pr-followup", baseSha, true);
await execReal("git", ["-C", followUpCo.path, "checkout", "-qb", "feat/squash-pr"]);
await writeFile(path.join(followUpCo.path, "f1.txt"), "extra\n");
await execReal("git", ["-C", followUpCo.path, "add", "f1.txt"]);
await execReal("git", ["-C", followUpCo.path, "commit", "-qm", "post-merge followup"]);

// 4g. orphan-empty: no Tern pane, clean, no changes -> gc-eligible!
await createRealGitCheckoutDir("orphan-empty", baseSha, false);

// Run tab_list and verify classification
const listRes = await tools.get("tab_list").execute("t2", { checkGithub: true }, undefined, undefined, ctx);
const gcEligibleNames = [...listRes.details.gcEligible].sort();
assert.deepEqual(gcEligibleNames, ["merged-git-lane", "orphan-empty", "squash-merged-pr"]);

// Run gc dry-run: nothing deleted
const gcDry = await tools.get("tab_cleanup").execute("t3", { action: "gc", apply: false }, undefined, undefined, ctx);
assert.equal(gcDry.details.applied, false);
assert.equal(checkouts.size, 7);
assert.ok(panes.has(500));

// Run gc --apply: ONLY the 3 proven eligible checkouts removed + idle pane 500 closed; all 4 protected survive!
const gcApply = await tools.get("tab_cleanup").execute("t4", { action: "gc", apply: true }, undefined, undefined, ctx);
assert.equal(gcApply.details.applied, true);
assert.deepEqual(gcApply.details.eligible.sort(), ["merged-git-lane", "orphan-empty", "squash-merged-pr"]);
assert.equal(checkouts.has("merged-git-lane"), false);
assert.equal(checkouts.has("squash-merged-pr"), false);
assert.equal(checkouts.has("orphan-empty"), false);
assert.equal(panes.has(500), false, "idle tab for gc-ed checkout should close");
assert.equal(checkouts.has(spawnedCo.name), true, "dirty checkout must survive gc");
assert.equal(checkouts.has("app-agy-lane"), true, "working agent checkout must survive gc");
assert.equal(checkouts.has("unmerged-lane"), true, "unmerged checkout must survive gc");
assert.equal(checkouts.has("squash-pr-followup"), true, "post-merge follow-up commit must survive gc");

// 5. Current invoking checkout must NEVER be gc-eligible even if idle & empty!
const selfEmpty = await createRealGitCheckoutDir("self-empty", baseSha, false);
const gcFromSelf = await tools.get("tab_cleanup").execute("t5", { action: "gc", apply: false }, undefined, undefined, makeCtx(selfEmpty.path));
assert.equal(gcFromSelf.details.eligible.includes("self-empty"), false, "caller's own checkout must be protected from gc");

// 6. tab_read (transcript + diff), tab_wait, focus, land, guarded close
spawnedPane.transcript = [{ role: "assistant", text: "Implemented OAuth refresh fix." }];
const readTranscript = await tools.get("tab_read").execute("t6", { target: spawnedCo.name }, undefined, undefined, ctx);
assert.match(readTranscript.content[0].text, /Implemented OAuth refresh fix/);

const readDiff = await tools.get("tab_read").execute("t7", { target: spawnedCo.name, diff: true }, undefined, undefined, ctx);
assert.match(readDiff.content[0].text, /change in/);

spawnedPane.lastMessage = "All tests green.";
const waited = await tools.get("tab_wait").execute("t8", { target: spawnedCo.name, timeoutSeconds: 10 }, undefined, undefined, ctx);
assert.match(waited.content[0].text, /All tests green/);

await commandHandler(`focus ${spawnedCo.name}`, ctx);
assert.equal(focusedPaneId, spawnedPane.id);

await commandHandler(`land ${spawnedCo.name}`, ctx);
assert.deepEqual(appliedCheckouts, [spawnedCo.name]);

// Guarded close refuses dirty checkout without --force, succeeds with --force
await assert.rejects(
	() => tools.get("tab_cleanup").execute("t9", { action: "close", target: spawnedCo.name, force: false }, undefined, undefined, ctx),
	/uncommitted change/,
);
assert.equal(checkouts.has(spawnedCo.name), true);

await tools.get("tab_cleanup").execute("t10", { action: "close", target: spawnedCo.name, force: true }, undefined, undefined, ctx);
assert.equal(checkouts.has(spawnedCo.name), false);
assert.equal(existsSync(spawnedCo.path), false);

// 7. Completions & RPC widget check
const topComps = commandComplete("");
assert.ok(topComps.some((c: any) => c.label === "task"));
assert.ok(topComps.some((c: any) => c.label === "gc"));

const agentComps = commandComplete("task --agent omp-a");
assert.ok(agentComps.some((c: any) => c.label === "omp-astra"));

const closeComps = commandComplete("close unmerged");
assert.ok(closeComps.some((c: any) => c.label === "unmerged-lane"));

assert.ok(widgets.some(w => w.key === "tab" && Array.isArray(w.body)), "RPC host widget should use string array");

console.log("tab extension tests passed");
TS
