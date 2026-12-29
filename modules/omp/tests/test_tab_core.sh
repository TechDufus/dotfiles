#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/omp-tab-core.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT

export HOME="$scratch/home"
export XDG_STATE_HOME="$scratch/state"
export XDG_CONFIG_HOME="$scratch/config"
export XDG_DATA_HOME="$scratch/data"
export XDG_CACHE_HOME="$scratch/cache"
export GIT_CONFIG_NOSYSTEM=1
export GIT_CONFIG_GLOBAL=/dev/null
unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_COMMON_DIR TERN_PANE TERN_PANE_SOCKET TERN_WINDOW_KEY

mkdir -p "$HOME/.local/bin" "$HOME/.omp/agent/overlays" "$scratch/repos"
# Copy shipped omp wrappers into isolated HOME so wrapper discovery tests real files.
cp "$repo_root/modules/omp/bin/"omp-* "$repo_root/modules/omp/bin/ompw" "$HOME/.local/bin/"

# Create a bare origin repo and a local clone with main branch for real Git freshness tests.
git init -q --bare "$scratch/repos/origin.git"
git -C "$scratch/repos/origin.git" symbolic-ref HEAD refs/heads/main

git clone -q "$scratch/repos/origin.git" "$scratch/repos/work"
git -C "$scratch/repos/work" config user.name "Test User"
git -C "$scratch/repos/work" config user.email "test@example.invalid"
git -C "$scratch/repos/work" config commit.gpgSign false
printf 'v1\n' > "$scratch/repos/work/app.txt"
git -C "$scratch/repos/work" add app.txt
git -C "$scratch/repos/work" commit -qm "initial"
git -C "$scratch/repos/work" push -qu origin main
git -C "$scratch/repos/work" remote set-head origin main

# Second clone pushes new commits to origin/main to simulate remote advancing.
git clone -q "$scratch/repos/origin.git" "$scratch/repos/peer"
git -C "$scratch/repos/peer" config user.name "Peer User"
git -C "$scratch/repos/peer" config user.email "peer@example.invalid"
git -C "$scratch/repos/peer" config commit.gpgSign false

bun - "$repo_root/modules/omp/extensions/tab" "$scratch" <<'TS'
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import * as path from "node:path";

const [, , tabDir, scratch] = process.argv;
const { parseTabCommand } = await import(path.join(tabDir, "parser.ts"));
const {
	buildShellLaunchCommand,
	detectInheritedAgent,
	discoverOmpWrappers,
	resolveAgentSpec,
} = await import(path.join(tabDir, "agent.ts"));
const {
	buildHandoffPrompt,
	parseIssueReference,
	sanitizeReferenceText,
} = await import(path.join(tabDir, "prompt.ts"));
const { resolveBaseForSpawn, parseGitHubRepoFromRemote, pickUniqueNames } = await import(path.join(tabDir, "git-ovnfs.ts"));
const {
	buildCheckoutSeed,
	extractTabNamingFromModelText,
	extractTitleFromModelText,
	fallbackTabTitle,
	generateTabTitle,
	inferBranchPrefix,
	normalizeRepoPrefix,
	sanitizeSlugSegment,
	stripRedundantLeadVerb,
	titleToShortSlug,
} = await import(path.join(tabDir, "title.ts"));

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

// 1. Parser tests
assert.deepEqual(parseTabCommand(""), { kind: "ls", checkGithub: true });
assert.deepEqual(parseTabCommand("ls --no-github"), { kind: "ls", checkGithub: false });
assert.deepEqual(parseTabCommand("gc"), { kind: "gc", apply: false, checkGithub: true });
assert.deepEqual(parseTabCommand("gc --apply --no-github"), { kind: "gc", apply: true, checkGithub: false });
assert.deepEqual(parseTabCommand("focus feat-1"), { kind: "focus", target: "feat-1" });
assert.deepEqual(parseTabCommand("read feat-1 --last 20 --diff"), { kind: "read", target: "feat-1", last: 20, diff: true });
assert.deepEqual(parseTabCommand("wait feat-1 --timeout 90"), { kind: "wait", target: "feat-1", until: "idle,waiting_input", timeoutSeconds: 90 });
assert.deepEqual(parseTabCommand("land feat-1 --dry-run --branch main"), { kind: "land", target: "feat-1", dryRun: true, branch: "main" });
assert.deepEqual(parseTabCommand("close feat-1 --force"), { kind: "close", target: "feat-1", force: true });

const taskParsed = parseTabCommand("task --agent agy --branch fix/cache --dry-run -- Fix cache invalidation with 'quotes' and $VARS");
assert.equal(taskParsed.kind, "spawn");
assert.equal(taskParsed.options.mode, "task");
assert.equal(taskParsed.options.agent, "agy");
assert.equal(taskParsed.options.branch, "fix/cache");
assert.equal(taskParsed.options.dryRun, true);
assert.equal(taskParsed.options.task, "Fix cache invalidation with 'quotes' and $VARS");

const shortcut = parseTabCommand("refactor the auth middleware");
assert.equal(shortcut.kind, "spawn");
assert.equal(shortcut.options.mode, "task");
assert.equal(shortcut.options.task, "refactor the auth middleware");

const issueParsed = parseTabCommand("issue owner/repo#535 --agent omp-sol -- focus on tests");
assert.equal(issueParsed.kind, "spawn");
assert.equal(issueParsed.options.mode, "issue");
assert.equal(issueParsed.options.issue, "owner/repo#535");
assert.equal(issueParsed.options.agent, "omp-sol");
assert.equal(issueParsed.options.instructions, "focus on tests");

const contextParsed = parseTabCommand("context --fetch -- finish the migration");
assert.equal(contextParsed.kind, "spawn");
assert.equal(contextParsed.options.mode, "context");
assert.equal(contextParsed.options.fetch, true);
assert.equal(contextParsed.options.instructions, "finish the migration");

assert.throws(() => parseTabCommand("task --fetch --no-fetch -- hi"), /Cannot combine/);
assert.throws(() => parseTabCommand("task --unknown -- hi"), /Unknown/);
assert.throws(() => parseTabCommand("issue not-an-issue"), /Invalid GitHub issue/);

assert.deepEqual(parseIssueReference("#42"), { number: 42, raw: "#42" });
assert.deepEqual(parseIssueReference("https://github.com/acme/app/issues/99?foo=bar"), {
	owner: "acme",
	repo: "app",
	number: 99,
	raw: "https://github.com/acme/app/issues/99?foo=bar",
});

assert.equal(parseGitHubRepoFromRemote("git@github.com:redhorse-corp/atlas.git"), "redhorse-corp/atlas");
assert.equal(parseGitHubRepoFromRemote("https://github.com/TechDufus/dotfiles.git"), "TechDufus/dotfiles");

// 2. Wrapper discovery & invoking CLI inheritance
const home = process.env.HOME!;
const wrapperDir = path.join(home, ".local", "bin");
const wrappers = discoverOmpWrappers(wrapperDir, home);
assert.ok(wrappers.some(w => w.name === "omp-astra"), "should discover omp-astra");
assert.ok(wrappers.some(w => w.name === "omp-claude-fable"), "should discover omp-claude-fable");
assert.ok(wrappers.some(w => w.name === "omp-sol"), "should discover omp-sol");
assert.ok(
	wrappers.some(
		w =>
			w.name === "ompw"
			&& w.profile === "work"
			&& w.configs.length === 1
			&& w.configs[0] === path.resolve(home, ".omp/profiles/work/agent/work.yml"),
	),
	"should discover ompw",
);

// Inherited work profile + work.yml matches ompw
const inheritedWork = detectInheritedAgent({
	argv: ["omp", "--profile", "work", "--config", `${home}/.omp/profiles/work/agent/work.yml`],
	homeDir: home,
	wrapperDir,
	env: { HOME: home, OMP_PROFILE: "work" },
});
assert.equal(inheritedWork.command, "ompw");
assert.deepEqual(inheritedWork.extraArgs, []);
assert.equal(inheritedWork.inherited, true);

// Direct process.argv inheritance matches omp-astra
const inheritedAstra = detectInheritedAgent({
	argv: [
		"omp",
		"--config", `${home}/.omp/agent/overlays/reset.yml`,
		"--config", `${home}/.omp/agent/overlays/astra.yml`,
	],
	homeDir: home,
	wrapperDir,
	env: { HOME: home },
});
assert.equal(inheritedAstra.command, "omp-astra");
assert.deepEqual(inheritedAstra.extraArgs, []);
assert.equal(inheritedAstra.inherited, true);

// Restored session argv with layered overlays matches omp-claude-fable and strips --restore
const inheritedFable = detectInheritedAgent({
	argv: [
		"omp",
		"--restore", "/tmp/some-session.jsonl",
		"--config", `${home}/.omp/agent/overlays/reset.yml`,
		"--config", `${home}/.omp/agent/overlays/claude.yml`,
		"--config", `${home}/.omp/agent/overlays/claude-fable.yml`,
	],
	homeDir: home,
	wrapperDir,
	env: { HOME: home },
});
assert.equal(inheritedFable.command, "omp-claude-fable");
assert.deepEqual(inheritedFable.extraArgs, []);

// Fallback to Tern running.line when process.argv has no overlays
const inheritedFromTernLine = detectInheritedAgent({
	argv: ["omp"],
	runningLine: `/Users/x/omp --restore /tmp/s.jsonl --config ${home}/.omp/agent/overlays/reset.yml --config ${home}/.omp/agent/overlays/astra.yml --config ${home}/.omp/agent/overlays/sol.yml`,
	homeDir: home,
	wrapperDir,
	env: { HOME: home },
});
assert.equal(inheritedFromTernLine.command, "omp-sol");

// Custom profile + non-wrapper overlay preserved verbatim
const inheritedCustom = detectInheritedAgent({
	argv: ["omp", "--profile", "inkling", "--config", `${home}/.omp/agent/overlays/custom.yml`],
	homeDir: home,
	wrapperDir,
	env: { HOME: home },
});
assert.equal(inheritedCustom.command, "omp");
assert.deepEqual(inheritedCustom.extraArgs, ["--profile", "inkling", "--config", path.resolve(home, ".omp/agent/overlays/custom.yml")]);

// Explicit agent specs & launch lines
const agySpec = resolveAgentSpec({ agent: "agy", model: "gemini-4-neon" });
assert.equal(agySpec.kind, "agy");
assert.equal(
	buildShellLaunchCommand(agySpec, "/tmp/state/prompts/lane-1.md"),
	`agy --model gemini-4-neon -i "$(cat /tmp/state/prompts/lane-1.md)"`,
);

const ompSpec = resolveAgentSpec({ agent: "omp-astra", model: "opus:high" });
assert.equal(
	buildShellLaunchCommand(ompSpec, "/tmp/state/prompts/lane-2.md"),
	`omp-astra --model opus --thinking high "$(cat /tmp/state/prompts/lane-2.md)"`,
);

const ompwSpec = resolveAgentSpec({ agent: "ompw", thinking: "high" });
assert.equal(ompwSpec.kind, "omp");
assert.equal(
	buildShellLaunchCommand(ompwSpec, "/tmp/state/prompts/lane-2b.md"),
	`ompw --thinking high "$(cat /tmp/state/prompts/lane-2b.md)"`,
);

const codexSpec = resolveAgentSpec({ agent: "codex", model: "gpt-5" });
assert.equal(
	buildShellLaunchCommand(codexSpec, "/tmp/state/prompts/lane-3.md"),
	`codex -m gpt-5 "$(cat /tmp/state/prompts/lane-3.md)"`,
);

assert.throws(() => resolveAgentSpec({ agent: "omp; rm -rf /" }), /Unsafe/);
assert.throws(() => resolveAgentSpec({ agent: "agy", thinking: "high" }), /only supported for omp/);
assert.throws(() => buildShellLaunchCommand(agySpec, "/tmp/bad path;id.md"), /unsafe prompt file/);

// 3. Prompt construction & sanitizer
assert.equal(sanitizeReferenceText("a\r\nb\u2028c\u0007d\te"), "a\nb\nc\\u0007d\te");

const issueOmp = buildHandoffPrompt({
	mode: "issue",
	checkoutName: "issue-535",
	branch: "fix/issue-535",
	baseRef: "main",
	baseSha: "abcdef1234567890",
	agentKind: "omp",
	issueRepo: "acme/app",
	issueNumber: 535,
	instructions: "Keep backwards compatibility.",
});
assert.match(issueOmp.prompt, /issue:\/\/acme\/app\/535/);
assert.match(issueOmp.prompt, /## Additional user direction[\s\S]*Keep backwards compatibility\./);

const issueAgy = buildHandoffPrompt({
	mode: "issue",
	checkoutName: "issue-535",
	branch: "fix/issue-535",
	baseRef: "main",
	baseSha: "abcdef1234567890",
	agentKind: "agy",
	issueRepo: "acme/app",
	issueNumber: 535,
});
assert.match(issueAgy.prompt, /gh issue view 535 --repo acme\/app --comments/);

const contextPrompt = buildHandoffPrompt({
	mode: "context",
	checkoutName: "tab-ctx",
	branch: "tab/ctx",
	baseRef: "main",
	baseSha: "abcdef1234567890",
	agentKind: "omp",
	sessionManager: {
		getBranch: () => [
			{ type: "compaction", summary: "Prior summary\u0000line" },
			{ type: "tool_result", role: "tool", content: "SECRET TOOL OUTPUT SHOULD BE EXCLUDED" },
			{ type: "message", message: { role: "user", content: "Investigate timeout bug" } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Found race in pool.ts" }] } },
		],
	},
	instructions: "Add regression test.",
});
assert.doesNotMatch(contextPrompt.prompt, /SECRET TOOL OUTPUT/);
assert.match(contextPrompt.prompt, /> LATEST COMPACTION SUMMARY:\n> \| Prior summary\\u0000line/);
assert.match(contextPrompt.prompt, /> \| Investigate timeout bug/);
assert.match(contextPrompt.prompt, /## Additional user direction[\s\S]*Add regression test\./);

// 4. Smart main freshness & auto-update detection (real Git repos!)
const workRepo = path.join(scratch, "repos", "work");
const peerRepo = path.join(scratch, "repos", "peer");

// 4a. Up-to-date local main
const base1 = await resolveBaseForSpawn(execReal, workRepo, { noFetch: true });
assert.equal(base1.defaultBranch, "main");
assert.equal(base1.baseRef, "main");
assert.equal(base1.updatedLocalDefault, false);

// 4b. Advance origin/main while workRepo is on a dirty feature branch -> atomic fast-forward of local main!
await writeFile(path.join(peerRepo, "app.txt"), "v2\n");
await execReal("git", ["-C", peerRepo, "commit", "-am", "upstream v2"]);
await execReal("git", ["-C", peerRepo, "push", "-q", "origin", "main"]);
const remoteV2 = (await execReal("git", ["-C", peerRepo, "rev-parse", "HEAD"])).stdout.trim();

await execReal("git", ["-C", workRepo, "checkout", "-qb", "feat/local-work"]);
await writeFile(path.join(workRepo, "dirty.txt"), "uncommitted\n");

const base2 = await resolveBaseForSpawn(execReal, workRepo, { fetch: true });
assert.equal(base2.baseRef, "main");
assert.equal(base2.baseSha, remoteV2);
assert.equal(base2.updatedLocalDefault, true);
assert.equal(base2.sourceDirty, true);
assert.equal((await execReal("git", ["-C", workRepo, "rev-parse", "refs/heads/main"])).stdout.trim(), remoteV2);
assert.equal((await execReal("git", ["-C", workRepo, "symbolic-ref", "--short", "HEAD"])).stdout.trim(), "feat/local-work");

// 4c. Advance origin/main while local main IS checked out -> leave source working tree untouched, base off origin/main!
await execReal("git", ["-C", workRepo, "checkout", "-q", "main"]);
await writeFile(path.join(peerRepo, "app.txt"), "v3\n");
await execReal("git", ["-C", peerRepo, "commit", "-am", "upstream v3"]);
await execReal("git", ["-C", peerRepo, "push", "-q", "origin", "main"]);
const remoteV3 = (await execReal("git", ["-C", peerRepo, "rev-parse", "HEAD"])).stdout.trim();

const base3 = await resolveBaseForSpawn(execReal, workRepo, { fetch: true });
assert.equal(base3.baseRef, "origin/main");
assert.equal(base3.baseSha, remoteV3);
assert.equal(base3.updatedLocalDefault, false);
assert.equal((await execReal("git", ["-C", workRepo, "rev-parse", "refs/heads/main"])).stdout.trim(), remoteV2, "checked-out local main must not be mutated");
assert.match(base3.notices.join(" "), /checked out/);

// 4d. Diverged local main -> never overwrite local main, warn and use local main!
await writeFile(path.join(workRepo, "local-only.txt"), "local\n");
await execReal("git", ["-C", workRepo, "add", "local-only.txt"]);
await execReal("git", ["-C", workRepo, "commit", "-qm", "local diverged commit"]);
const divergedSha = (await execReal("git", ["-C", workRepo, "rev-parse", "HEAD"])).stdout.trim();
await execReal("git", ["-C", workRepo, "checkout", "-q", "feat/local-work"]);

const base4 = await resolveBaseForSpawn(execReal, workRepo, { fetch: true });
assert.equal(base4.baseRef, "main");
assert.equal(base4.baseSha, divergedSha);
assert.equal(base4.updatedLocalDefault, false);
assert.match(base4.notices.join(" "), /diverged/);

// 5. AI title generation, leaked <think> stripping, and smart filler-stripped fallback
assert.equal(
	extractTitleFromModelText("<think>considering words</think>\n<title>Test Tern tab command</title>"),
	"Test Tern tab command",
);
assert.equal(extractTitleFromModelText("<title>none</title>"), undefined);
assert.equal(titleToShortSlug("Test the Tern tab command"), "test-tern-tab-command");

const fallbackTitle = fallbackTabTitle({
	mode: "task",
	text: "i want to test tern tab command just see if it spawns properly",
});
assert.equal(fallbackTitle.source, "fallback");
assert.match(fallbackTitle.title, /^Test tern tab command/i);
assert.equal(fallbackTitle.slug, "test-tern-tab-command");

let capturedSystemPrompt: unknown;
let capturedMaxTokens: unknown;
const aiTitle = await generateTabTitle(
	{
		mode: "task",
		text: "i want to test tern tab command just see if it spawns",
		repoName: ".dotfiles",
		blockedPrefixes: ["test"],
	},
	{
		host: {
			models: { resolve: spec => (spec === "@smol" ? { provider: "openai-codex", id: "gpt-6-luna" } : undefined) },
			modelRegistry: { getApiKey: async () => "test-key" },
			sessionId: "sess-1",
		},
		complete: async (_model, context, options) => {
			capturedSystemPrompt = context.systemPrompt;
			capturedMaxTokens = options?.maxTokens;
			return {
				stopReason: "stop",
				content: [{ type: "text", text: '<tab>{"title":"Smoke check Tern tab spawn","type":"chore","slug":"tern-tab-smoke"}</tab>' }],
			};
		},
	},
);
assert.ok(Array.isArray(capturedSystemPrompt), "pi-ai Context.systemPrompt must be string[]");
assert.equal(capturedMaxTokens, 1024, "maxTokens must match OMP TITLE_MAX_TOKENS");
assert.equal(aiTitle.source, "ai");
assert.equal(aiTitle.title, "Smoke check Tern tab spawn");
assert.equal(aiTitle.branchPrefix, "chore");
assert.equal(aiTitle.slug, "tern-tab-smoke");
assert.equal(aiTitle.modelId, "openai-codex/gpt-6-luna");

assert.deepEqual(
	extractTabNamingFromModelText('<think>thinking</think>\n<tab>{"title":"Fix OAuth refresh","type":"fix","slug":"oauth-refresh"}</tab>'),
	{ title: "Fix OAuth refresh", branchPrefix: "fix", slug: "oauth-refresh" },
);

// 6. Intelligent repo-scoped checkout naming, conventional branch prefixes, reserved/injection guards, remote collision checks
assert.equal(normalizeRepoPrefix(".dotfiles"), "dotfiles");
assert.equal(inferBranchPrefix("Fix OAuth token refresh"), "fix");
assert.equal(inferBranchPrefix("Refactor retry queue"), "refactor");
assert.equal(inferBranchPrefix("Document API rate limits"), "docs");
assert.equal(inferBranchPrefix("Test Tern tab command"), "test");
assert.equal(inferBranchPrefix("Bump Bun runtime"), "chore");
assert.equal(inferBranchPrefix("Add dark mode toggle"), "feat");

assert.equal(stripRedundantLeadVerb("fix-oauth-token-refresh", "fix"), "oauth-token-refresh");
assert.equal(stripRedundantLeadVerb("refactor-retry-queue", "refactor"), "retry-queue");
assert.equal(sanitizeSlugSegment("main"), "");
assert.equal(sanitizeSlugSegment("--rm-rf"), "rm-rf");
assert.equal(sanitizeSlugSegment("../../etc/passwd"), "etc-passwd");
assert.equal(buildCheckoutSeed(".dotfiles", "tern-tab-command"), "dotfiles-tern-tab-command");
assert.equal(buildCheckoutSeed("atlas", "atlas-oauth-refresh"), "atlas-oauth-refresh");
assert.equal(buildCheckoutSeed("atlas", "oauth-token-refresh", 535), "atlas-issue-535-oauth-token-refresh");

// Remote branch collision detection: create refs/remotes/origin/fix/oauth-refresh and verify disambiguation to -2!
const headSha = (await execReal("git", ["-C", workRepo, "rev-parse", "HEAD"])).stdout.trim();
await execReal("git", ["-C", workRepo, "update-ref", "refs/remotes/origin/fix/oauth-refresh", headSha]);
const picked = await pickUniqueNames(execReal, workRepo, {
	repoName: "atlas",
	slugSeed: "fix-oauth-refresh",
	branchPrefix: "fix",
});
assert.equal(picked.branch, "fix/oauth-refresh-2");
assert.equal(picked.checkoutName, "atlas-oauth-refresh");

// Git D/F ref conflict: existing refs/heads/test forbids refs/heads/test/<slug>;
// auto-naming must pick a non-conflicting prefix and explicit --branch must fail early cleanly.
await execReal("git", ["-C", workRepo, "update-ref", "refs/heads/test", headSha]);
const dfPicked = await pickUniqueNames(execReal, workRepo, {
	repoName: ".dotfiles",
	slugSeed: "test-tern-tab-command",
	branchPrefix: "test",
});
assert.equal(dfPicked.branch, "tests/tern-tab-command");
assert.equal(dfPicked.checkoutName, "dotfiles-tern-tab-command");
// Prove Git actually accepts creating that branch despite refs/heads/test existing.
const createdDfBranch = await execReal("git", ["-C", workRepo, "branch", dfPicked.branch, headSha]);
assert.equal(createdDfBranch.code, 0, createdDfBranch.stderr);

await assert.rejects(
	() => pickUniqueNames(execReal, workRepo, {
		repoName: ".dotfiles",
		requestedBranch: "test/explicit-conflict",
		slugSeed: "explicit",
		branchPrefix: "test",
	}),
	/conflicting Git ref 'test'/,
);

console.log("tab core tests passed");
TS
