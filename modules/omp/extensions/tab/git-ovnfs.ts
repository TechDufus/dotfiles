import { randomBytes } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import type {
	CheckoutAudit,
	ExecFn,
	GcItem,
	GcResult,
	LaneRecord,
	MergedPrInfo,
	OvnfsCheckoutInfo,
	ResolvedBase,
	TernSnapshot,
} from "./types";
import { closeTernPane } from "./tern";
import { removeLaneByCheckout } from "./ledger";
import { buildCheckoutSeed, sanitizeSlugSegment, stripRedundantLeadVerb, type BranchPrefix } from "./title";

const GIT_TIMEOUT_MS = 15_000;
const FETCH_TIMEOUT_MS = 8_000;
const OVNFS_TIMEOUT_MS = 30_000;
const GH_TIMEOUT_MS = 15_000;
const DEFAULT_FETCH_STALE_MS = 15 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

async function safeRealpath(target: string): Promise<string> {
	try {
		return await realpath(target);
	} catch {
		return path.resolve(target);
	}
}

async function runGit(exec: ExecFn, repoRoot: string, args: string[], timeout = GIT_TIMEOUT_MS): Promise<string> {
	const result = await exec("git", ["-C", repoRoot, ...args], { cwd: repoRoot, timeout });
	if (result.killed) throw new Error(`git ${args[0] ?? ""} timed out.`);
	if (result.code !== 0) {
		const detail = (result.stderr || result.stdout).trim() || `exit ${result.code}`;
		throw new Error(`git ${args[0] ?? ""} failed: ${detail}`);
	}
	return result.stdout.trim();
}

async function tryGit(exec: ExecFn, repoRoot: string, args: string[], timeout = GIT_TIMEOUT_MS): Promise<string | undefined> {
	const result = await exec("git", ["-C", repoRoot, ...args], { cwd: repoRoot, timeout });
	if (result.killed || result.code !== 0) return undefined;
	return result.stdout.trim();
}

function parseCheckoutList(stdout: string): OvnfsCheckoutInfo[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		throw new Error("ovnfs --json ls returned invalid JSON.");
	}
	const rawList = Array.isArray(parsed)
		? parsed
		: isRecord(parsed) && Array.isArray(parsed.checkouts)
			? parsed.checkouts
			: [];
	const items: OvnfsCheckoutInfo[] = [];
	for (const entry of rawList) {
		if (!isRecord(entry)) continue;
		if (typeof entry.name !== "string" || typeof entry.path !== "string" || typeof entry.source !== "string") {
			continue;
		}
		items.push({
			name: entry.name,
			id: typeof entry.id === "string" ? entry.id : "",
			path: entry.path,
			source: entry.source,
			base: typeof entry.base === "string" ? entry.base : "",
			git: entry.git === true,
			dirty: entry.dirty === true,
			created: typeof entry.created === "string" ? entry.created : "",
			touched: typeof entry.touched === "string" ? entry.touched : "",
		});
	}
	return items;
}

export async function listOvnfsCheckouts(exec: ExecFn, repoRoot?: string): Promise<OvnfsCheckoutInfo[]> {
	const args = repoRoot ? ["--json", "ls", repoRoot] : ["--json", "ls"];
	const res = await exec("ovnfs", args, { cwd: repoRoot, timeout: OVNFS_TIMEOUT_MS });
	if (res.killed) throw new Error("ovnfs ls timed out.");
	if (res.code !== 0) {
		const detail = (res.stderr || res.stdout).trim() || `exit ${res.code}`;
		throw new Error(`ovnfs ls failed: ${detail}`);
	}
	const checkouts = parseCheckoutList(res.stdout);
	if (!repoRoot) return checkouts;
	const canonicalRoot = await safeRealpath(repoRoot);
	const matched: OvnfsCheckoutInfo[] = [];
	for (const co of checkouts) {
		if ((await safeRealpath(co.source)) === canonicalRoot) matched.push(co);
	}
	return matched;
}

export async function resolveCanonicalRepo(exec: ExecFn, cwd: string): Promise<{
	sourceRoot: string;
	repoName: string;
	invokedFromCheckout?: OvnfsCheckoutInfo;
}> {
	const gitTop = await runGit(exec, cwd, ["rev-parse", "--show-toplevel"]);
	const canonicalTop = await safeRealpath(gitTop);

	// If invoked inside an existing ovnfs checkout, resolve back to its canonical source repo
	// so sibling tabs never nest checkouts inside checkouts.
	try {
		const allCheckouts = await listOvnfsCheckouts(exec);
		for (const co of allCheckouts) {
			const coPath = await safeRealpath(co.path);
			if (canonicalTop === coPath || canonicalTop.startsWith(`${coPath}${path.sep}`)) {
				const sourceRoot = await safeRealpath(co.source);
				return {
					sourceRoot,
					repoName: path.basename(sourceRoot),
					invokedFromCheckout: co,
				};
			}
		}
	} catch {
		// If ovnfs daemon isn't reachable yet during a read-only check, proceed with gitTop.
	}

	return {
		sourceRoot: canonicalTop,
		repoName: path.basename(canonicalTop),
	};
}

export async function detectDefaultBranch(exec: ExecFn, repoRoot: string): Promise<string> {
	const originHead = await tryGit(exec, repoRoot, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
	if (originHead && originHead.startsWith("origin/")) {
		return originHead.slice("origin/".length);
	}
	for (const candidate of ["main", "master"]) {
		const exists = await tryGit(exec, repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]);
		if (exists !== undefined) return candidate;
	}
	for (const candidate of ["main", "master"]) {
		const exists = await tryGit(exec, repoRoot, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]);
		if (exists !== undefined) return candidate;
	}
	const current = await tryGit(exec, repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	if (current) return current;
	throw new Error("Could not detect default branch (expected origin/HEAD, main, or master). Pass --base <ref>.");
}

async function isBranchCheckedOutInWorktree(exec: ExecFn, repoRoot: string, branch: string): Promise<boolean> {
	const porcelain = await tryGit(exec, repoRoot, ["worktree", "list", "--porcelain"]);
	if (porcelain) {
		const target = `branch refs/heads/${branch}`;
		return porcelain.split(/\r?\n/).some(line => line.trim() === target);
	}
	const current = await tryGit(exec, repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	return current === branch;
}

async function isFetchStale(exec: ExecFn, repoRoot: string, staleMs = DEFAULT_FETCH_STALE_MS, nowMs = Date.now()): Promise<boolean> {
	const gitDir = await tryGit(exec, repoRoot, ["rev-parse", "--git-common-dir"]);
	if (!gitDir) return true;
	const resolvedDir = path.isAbsolute(gitDir) ? gitDir : path.resolve(repoRoot, gitDir);
	try {
		const st = await stat(path.join(resolvedDir, "FETCH_HEAD"));
		return nowMs - st.mtimeMs >= staleMs;
	} catch {
		return true;
	}
}

export async function resolveBaseForSpawn(
	exec: ExecFn,
	repoRoot: string,
	opts: {
		explicitBase?: string;
		fetch?: boolean;
		noFetch?: boolean;
		dryRun?: boolean;
		fetchStaleMs?: number;
		nowMs?: number;
	} = {},
): Promise<ResolvedBase> {
	const notices: string[] = [];
	const defaultBranch = await detectDefaultBranch(exec, repoRoot);
	const dirtyStatus = await tryGit(exec, repoRoot, ["status", "--porcelain"]);
	const sourceDirty = Boolean(dirtyStatus && dirtyStatus.length > 0);

	if (opts.explicitBase) {
		if (opts.fetch && !opts.noFetch && !opts.dryRun) {
			const fetched = await exec("git", ["-C", repoRoot, "fetch", "--quiet", "origin"], {
				cwd: repoRoot,
				timeout: FETCH_TIMEOUT_MS,
			});
			if (fetched.killed || fetched.code !== 0) {
				notices.push("git fetch origin failed; using local refs.");
			}
		}
		const baseSha = await runGit(exec, repoRoot, ["rev-parse", "--verify", `${opts.explicitBase}^{commit}`]);
		return {
			defaultBranch,
			baseRef: opts.explicitBase,
			baseSha,
			updatedLocalDefault: false,
			fetchedRemote: Boolean(opts.fetch && !opts.noFetch && !opts.dryRun),
			sourceDirty,
			notices,
		};
	}

	const hasOrigin = (await tryGit(exec, repoRoot, ["remote", "get-url", "origin"])) !== undefined;
	let fetchedRemote = false;
	if (hasOrigin && !opts.noFetch && !opts.dryRun) {
		const shouldFetch = opts.fetch === true
			|| await isFetchStale(exec, repoRoot, opts.fetchStaleMs ?? DEFAULT_FETCH_STALE_MS, opts.nowMs ?? Date.now());
		if (shouldFetch) {
			const fetched = await exec(
				"git",
				["-C", repoRoot, "fetch", "--quiet", "origin", defaultBranch],
				{ cwd: repoRoot, timeout: FETCH_TIMEOUT_MS },
			);
			if (!fetched.killed && fetched.code === 0) {
				fetchedRemote = true;
			} else {
				notices.push(`Offline or fetch failed for origin/${defaultBranch}; using local ${defaultBranch}.`);
			}
		}
	}

	const localRef = `refs/heads/${defaultBranch}`;
	const remoteRef = `refs/remotes/origin/${defaultBranch}`;
	const localSha = await tryGit(exec, repoRoot, ["rev-parse", "--verify", `${localRef}^{commit}`]);
	const remoteSha = await tryGit(exec, repoRoot, ["rev-parse", "--verify", `${remoteRef}^{commit}`]);

	if (!localSha && remoteSha) {
		return {
			defaultBranch,
			baseRef: `origin/${defaultBranch}`,
			baseSha: remoteSha,
			updatedLocalDefault: false,
			fetchedRemote,
			sourceDirty,
			notices,
		};
	}
	if (!localSha) {
		throw new Error(`Neither local ${defaultBranch} nor origin/${defaultBranch} exists. Pass --base <ref>.`);
	}
	if (!remoteSha || localSha === remoteSha) {
		return {
			defaultBranch,
			baseRef: defaultBranch,
			baseSha: localSha,
			updatedLocalDefault: false,
			fetchedRemote,
			sourceDirty,
			notices,
		};
	}

	const counts = await tryGit(exec, repoRoot, ["rev-list", "--left-right", "--count", `${localRef}...${remoteRef}`]);
	const [localAheadStr = "0", remoteAheadStr = "0"] = (counts ?? "0\t0").split(/\s+/);
	const localAhead = Number(localAheadStr) || 0;
	const remoteAhead = Number(remoteAheadStr) || 0;

	if (localAhead === 0 && remoteAhead > 0) {
		const checkedOut = await isBranchCheckedOutInWorktree(exec, repoRoot, defaultBranch);
		if (!checkedOut && !opts.dryRun) {
			const updated = await exec(
				"git",
				["-C", repoRoot, "update-ref", localRef, remoteSha, localSha],
				{ cwd: repoRoot, timeout: GIT_TIMEOUT_MS },
			);
			if (!updated.killed && updated.code === 0) {
				notices.push(`Fast-forwarded local ${defaultBranch} (+${remoteAhead} commit${remoteAhead === 1 ? "" : "s"} from origin/${defaultBranch}).`);
				return {
					defaultBranch,
					baseRef: defaultBranch,
					baseSha: remoteSha,
					updatedLocalDefault: true,
					fetchedRemote,
					sourceDirty,
					notices,
				};
			}
		}
		if (opts.dryRun && !checkedOut) {
			notices.push(`Local ${defaultBranch} is ${remoteAhead} behind origin/${defaultBranch} (would fast-forward local ${defaultBranch}).`);
		} else {
			notices.push(`Local ${defaultBranch} is checked out and ${remoteAhead} behind origin/${defaultBranch}; branching checkout off origin/${defaultBranch}.`);
		}
		return {
			defaultBranch,
			baseRef: `origin/${defaultBranch}`,
			baseSha: remoteSha,
			updatedLocalDefault: false,
			fetchedRemote,
			sourceDirty,
			notices,
		};
	}

	if (localAhead > 0 && remoteAhead > 0) {
		notices.push(`Local ${defaultBranch} diverged from origin/${defaultBranch} (+${localAhead}/-${remoteAhead}); kept local ${defaultBranch} untouched.`);
	} else if (localAhead > 0) {
		notices.push(`Local ${defaultBranch} is ${localAhead} ahead of origin/${defaultBranch}; branching off local ${defaultBranch}.`);
	}

	return {
		defaultBranch,
		baseRef: defaultBranch,
		baseSha: localSha,
		updatedLocalDefault: false,
		fetchedRemote,
		sourceDirty,
		notices,
	};
}

export async function listBlockedBranchPrefixes(exec: ExecFn, repoRoot: string): Promise<string[]> {
	const refs = await listBranchRefNames(exec, repoRoot);
	const known = new Set(["fix", "feat", "refactor", "docs", "test", "chore"]);
	return refs.filter(r => known.has(r));
}

async function listBranchRefNames(exec: ExecFn, repoRoot: string): Promise<string[]> {
	const out = await tryGit(exec, repoRoot, [
		"for-each-ref",
		"--format=%(refname)",
		"refs/heads",
		"refs/remotes/origin",
	]);
	if (!out) return [];
	const names = new Set<string>();
	for (const line of out.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.startsWith("refs/heads/")) {
			names.add(trimmed.slice("refs/heads/".length));
		} else if (trimmed.startsWith("refs/remotes/origin/")) {
			const short = trimmed.slice("refs/remotes/origin/".length);
			if (short && short !== "HEAD") names.add(short);
		}
	}
	return Array.from(names);
}

function findRefConflict(candidate: string, existingRefs: readonly string[]): { kind: "exact" | "df"; ref: string } | undefined {
	for (const ref of existingRefs) {
		if (ref === candidate) return { kind: "exact", ref };
		if (candidate.startsWith(`${ref}/`) || ref.startsWith(`${candidate}/`)) {
			return { kind: "df", ref };
		}
	}
	return undefined;
}

export async function pickUniqueNames(
	exec: ExecFn,
	repoRoot: string,
	opts: {
		repoName: string;
		requestedBranch?: string;
		slugSeed: string;
		branchPrefix: BranchPrefix;
		issueNumber?: number;
	},
): Promise<{ checkoutName: string; branch: string }> {
	let existingCheckouts: Set<string>;
	try {
		existingCheckouts = new Set((await listOvnfsCheckouts(exec)).map(c => c.name));
	} catch {
		existingCheckouts = new Set();
	}
	const existingRefs = await listBranchRefNames(exec, repoRoot);

	const cleanSlug = sanitizeSlugSegment(opts.slugSeed, 30);
	const strippedSlug = cleanSlug ? stripRedundantLeadVerb(cleanSlug, opts.branchPrefix) : "";

	let baseBranch: string;
	if (opts.requestedBranch) {
		baseBranch = opts.requestedBranch.trim();
		await runGit(exec, repoRoot, ["check-ref-format", "--branch", baseBranch]);
		const dfConflict = findRefConflict(baseBranch, existingRefs);
		if (dfConflict?.kind === "df") {
			throw new Error(
				`Cannot create branch '${baseBranch}': conflicting Git ref '${dfConflict.ref}' already exists. Pass a different --branch.`,
			);
		}
	} else {
		const tail = opts.issueNumber
			? (strippedSlug ? `issue-${opts.issueNumber}-${strippedSlug}` : `issue-${opts.issueNumber}`)
			: (strippedSlug || `work-${randomBytes(2).toString("hex")}`);
		// If a flat branch like `refs/heads/test` already exists, Git forbids creating
		// `refs/heads/test/<tail>` (D/F ref conflict). Try clean non-conflicting alternatives.
		const prefixFallbacks: Record<BranchPrefix, readonly string[]> = {
			test: ["test", "tests", "feat", "work"],
			fix: ["fix", "bugfix", "work"],
			feat: ["feat", "feature", "work"],
			refactor: ["refactor", "cleanup", "work"],
			docs: ["docs", "doc", "work"],
			chore: ["chore", "maint", "work"],
		};
		const candidates = [
			...prefixFallbacks[opts.branchPrefix].map(p => `${p}/${tail}`),
			`${opts.branchPrefix}-${tail}`,
		];
		const nonDf = candidates.find(c => findRefConflict(c, existingRefs)?.kind !== "df");
		baseBranch = nonDf ?? `${opts.branchPrefix}-${tail}`;
		await runGit(exec, repoRoot, ["check-ref-format", "--branch", baseBranch]);
	}

	let branch: string | undefined;
	for (let suffix = 1; suffix <= 20; suffix++) {
		const candidate = suffix === 1 ? baseBranch : `${baseBranch}-${suffix}`;
		if (!findRefConflict(candidate, existingRefs)) {
			branch = candidate;
			break;
		}
	}
	if (!branch) {
		branch = `${baseBranch}-${randomBytes(2).toString("hex")}`;
	}

	const checkoutSlugInput = opts.requestedBranch
		? opts.requestedBranch.trim().replace(/^(?:feat|fix|refactor|docs|test|chore|tab)\//i, "")
		: strippedSlug || cleanSlug;
	const checkoutSeed = buildCheckoutSeed(
		opts.repoName,
		checkoutSlugInput,
		opts.requestedBranch ? undefined : opts.issueNumber,
	);

	let checkoutName: string | undefined;
	for (let suffix = 1; suffix <= 20; suffix++) {
		const candidate = suffix === 1 ? checkoutSeed : `${checkoutSeed}-${suffix}`;
		if (!existingCheckouts.has(candidate)) {
			checkoutName = candidate;
			break;
		}
	}
	if (!checkoutName) {
		checkoutName = `${checkoutSeed.slice(0, 43)}-${randomBytes(2).toString("hex")}`;
	}

	return { checkoutName, branch };
}

export async function createOvnfsCheckout(
	exec: ExecFn,
	repoRoot: string,
	opts: { checkoutName: string; baseSha: string; branch: string },
): Promise<{ checkoutId: string; checkoutPath: string; checkoutName: string }> {
	const created = await exec(
		"ovnfs",
		["--json", "new", repoRoot, "--rev", opts.baseSha, "--name", opts.checkoutName],
		{ cwd: repoRoot, timeout: OVNFS_TIMEOUT_MS },
	);
	if (created.killed) throw new Error("ovnfs new timed out.");
	if (created.code !== 0) {
		const detail = (created.stderr || created.stdout).trim() || `exit ${created.code}`;
		throw new Error(`ovnfs new failed: ${detail}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(created.stdout);
	} catch {
		throw new Error("ovnfs --json new returned invalid JSON.");
	}
	const co = isRecord(parsed) && isRecord(parsed.checkout) ? parsed.checkout : parsed;
	if (!isRecord(co) || typeof co.path !== "string" || !path.isAbsolute(co.path)) {
		throw new Error("ovnfs --json new did not return an absolute checkout path.");
	}
	const checkoutPath = co.path;
	const checkoutId = typeof co.id === "string" ? co.id : "";
	const checkoutName = typeof co.name === "string" ? co.name : opts.checkoutName;

	try {
		await runGit(exec, checkoutPath, ["checkout", "-B", opts.branch, opts.baseSha]);
	} catch (error) {
		// Clean up the fresh empty checkout if branch creation fails.
		await exec("ovnfs", ["rm", checkoutName], { cwd: repoRoot, timeout: OVNFS_TIMEOUT_MS }).catch(() => {});
		throw error;
	}

	return { checkoutId, checkoutPath, checkoutName };
}

export function parseGitHubRepoFromRemote(url: string): string | undefined {
	const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/)([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+?)(?:\.git)?$/i.exec(url.trim());
	return match ? `${match[1]}/${match[2]}` : undefined;
}

export async function resolveGitHubRepo(exec: ExecFn, repoRoot: string): Promise<string | undefined> {
	const url = await tryGit(exec, repoRoot, ["remote", "get-url", "origin"]);
	return url ? parseGitHubRepoFromRemote(url) : undefined;
}

export async function fetchIssueMetadata(
	exec: ExecFn,
	repoRoot: string,
	ghRepo: string,
	issueNumber: number,
): Promise<{ title?: string; labels: string[] }> {
	const res = await exec(
		"gh",
		["issue", "view", String(issueNumber), "--repo", ghRepo, "--json", "title,labels"],
		{ cwd: repoRoot, timeout: GH_TIMEOUT_MS },
	);
	if (res.killed || res.code !== 0 || !res.stdout.trim()) return { labels: [] };
	try {
		const parsed = JSON.parse(res.stdout) as unknown;
		if (!isRecord(parsed)) return { labels: [] };
		const title = typeof parsed.title === "string" ? parsed.title : undefined;
		const labels = Array.isArray(parsed.labels)
			? parsed.labels
				.map(l => (isRecord(l) && typeof l.name === "string" ? l.name : typeof l === "string" ? l : ""))
				.filter(Boolean)
			: [];
		return { title, labels };
	} catch {
		return { labels: [] };
	}
}

async function fetchMergedPrs(
	exec: ExecFn,
	repoRoot: string,
	ghRepo: string,
): Promise<{ prs: MergedPrInfo[]; ok: boolean; note?: string }> {
	const res = await exec(
		"gh",
		["pr", "list", "--repo", ghRepo, "--state", "merged", "--limit", "100", "--json", "number,url,headRefName,headRefOid"],
		{ cwd: repoRoot, timeout: GH_TIMEOUT_MS },
	);
	if (res.killed || res.code !== 0) {
		const detail = (res.stderr || res.stdout).trim();
		return { prs: [], ok: false, note: detail ? `GitHub PR check skipped (${detail.split(/\r?\n/, 1)[0]})` : "GitHub PR check unavailable." };
	}
	try {
		const parsed = JSON.parse(res.stdout) as unknown;
		if (!Array.isArray(parsed)) return { prs: [], ok: false, note: "GitHub PR list returned malformed JSON." };
		const prs: MergedPrInfo[] = [];
		for (const item of parsed) {
			if (!isRecord(item)) continue;
			if (
				typeof item.number === "number"
				&& typeof item.url === "string"
				&& typeof item.headRefName === "string"
				&& typeof item.headRefOid === "string"
			) {
				prs.push({
					number: item.number,
					url: item.url,
					headRefName: item.headRefName,
					headRefOid: item.headRefOid,
				});
			}
		}
		return { prs, ok: true };
	} catch {
		return { prs: [], ok: false, note: "GitHub PR list returned invalid JSON." };
	}
}

const FRESH_TAB_GRACE_MS = 5 * 60 * 1000;

export async function auditRepoCheckouts(
	exec: ExecFn,
	repoRoot: string,
	tern: TernSnapshot | undefined,
	ledger: LaneRecord[],
	opts: { checkGithub?: boolean; excludeCheckoutName?: string; excludePaneId?: number; nowMs?: number } = {},
): Promise<{ audits: CheckoutAudit[]; checkedGithub: boolean; githubNote?: string }> {
	const checkouts = await listOvnfsCheckouts(exec, repoRoot);
	const defaultBranch = await detectDefaultBranch(exec, repoRoot).catch(() => "main");
	const originDefaultSha = await tryGit(exec, repoRoot, ["rev-parse", "--verify", `refs/remotes/origin/${defaultBranch}^{commit}`]);
	const localDefaultSha = await tryGit(exec, repoRoot, ["rev-parse", "--verify", `refs/heads/${defaultBranch}^{commit}`]);
	const compareRefs = Array.from(new Set([originDefaultSha, localDefaultSha].filter((v): v is string => Boolean(v))));
	// Prefer whichever default ref is newer for ahead/behind counts.
	let primaryCompareRef = originDefaultSha ?? localDefaultSha;
	if (originDefaultSha && localDefaultSha && originDefaultSha !== localDefaultSha) {
		const originBehindLocal = await exec("git", ["-C", repoRoot, "merge-base", "--is-ancestor", originDefaultSha, localDefaultSha], {
			cwd: repoRoot,
			timeout: GIT_TIMEOUT_MS,
		});
		if (!originBehindLocal.killed && originBehindLocal.code === 0) {
			primaryCompareRef = localDefaultSha;
		}
	}

	let mergedPrs: MergedPrInfo[] = [];
	let checkedGithub = false;
	let githubNote: string | undefined;
	if (opts.checkGithub) {
		const ghRepo = await resolveGitHubRepo(exec, repoRoot);
		if (ghRepo) {
			const fetched = await fetchMergedPrs(exec, repoRoot, ghRepo);
			mergedPrs = fetched.prs;
			checkedGithub = fetched.ok;
			githubNote = fetched.note;
		} else {
			githubNote = "No GitHub origin remote detected; skipped PR merge check.";
		}
	}

	const ledgerByCheckout = new Map(ledger.map(r => [r.checkoutName, r]));
	const agentByPane = new Map((tern?.agents ?? []).map(a => [a.pane, a]));
	const paneLocations = new Map<number, { sessionId: number; sessionName: string; tabId: number; tabName?: string; title: string; cwd: string; exited: number | null }>();
	for (const session of tern?.sessions ?? []) {
		for (const tab of session.tabs) {
			for (const block of tab.blocks) {
				paneLocations.set(block.id, {
					sessionId: session.id,
					sessionName: session.name,
					tabId: tab.id,
					tabName: tab.name ?? undefined,
					title: block.title,
					cwd: block.cwd,
					exited: block.exited,
				});
			}
		}
	}

	const audits: CheckoutAudit[] = [];
	for (const co of checkouts) {
		const coReal = await safeRealpath(co.path);
		const record = ledgerByCheckout.get(co.name);

		// Match live Tern pane: prefer exact recorded pane id, else fall back to cwd match.
		let matchedPaneId: number | undefined;
		if (record && paneLocations.has(record.ternPaneId)) {
			matchedPaneId = record.ternPaneId;
		} else {
			for (const [paneId, loc] of paneLocations) {
				if (!loc.cwd) continue;
				const locReal = await safeRealpath(loc.cwd);
				if (locReal === coReal || locReal.startsWith(`${coReal}${path.sep}`)) {
					matchedPaneId = paneId;
					break;
				}
			}
		}

		const loc = matchedPaneId !== undefined ? paneLocations.get(matchedPaneId) : undefined;
		const agent = matchedPaneId !== undefined ? agentByPane.get(matchedPaneId) : undefined;
		const agentState = agent
			? agent.state
			: loc
				? (loc.exited !== null ? "exited" : "shell")
				: "orphan";

		let gitBranch: string | undefined;
		let headSha: string | undefined;
		let dirtyFiles = 0;
		let aheadCount = 0;
		let behindCount = 0;
		let isAncestorOfDefault = false;

		if (co.git) {
			gitBranch = await tryGit(exec, co.path, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
			headSha = await tryGit(exec, co.path, ["rev-parse", "--verify", "HEAD^{commit}"]);
			const porcelain = await tryGit(exec, co.path, ["status", "--porcelain"]);
			if (porcelain !== undefined) {
				dirtyFiles = porcelain ? porcelain.split(/\r?\n/).filter(Boolean).length : 0;
			}
			if (headSha && primaryCompareRef) {
				// Compare using source repo's primaryCompareRef if reachable inside checkout's private gitdir;
				// fall back to checkout's own origin/<default> / <default> ref.
				const checkoutCompare =
					(await tryGit(exec, co.path, ["rev-parse", "--verify", `${primaryCompareRef}^{commit}`]))
					?? (await tryGit(exec, co.path, ["rev-parse", "--verify", `refs/remotes/origin/${defaultBranch}^{commit}`]))
					?? (await tryGit(exec, co.path, ["rev-parse", "--verify", `refs/heads/${defaultBranch}^{commit}`]));
				if (checkoutCompare) {
					const counts = await tryGit(exec, co.path, ["rev-list", "--left-right", "--count", `${checkoutCompare}...HEAD`]);
					if (counts) {
						const [behindStr = "0", aheadStr = "0"] = counts.split(/\s+/);
						behindCount = Number(behindStr) || 0;
						aheadCount = Number(aheadStr) || 0;
					}
					const anc = await exec("git", ["-C", co.path, "merge-base", "--is-ancestor", headSha, checkoutCompare], {
						cwd: co.path,
						timeout: GIT_TIMEOUT_MS,
					});
					isAncestorOfDefault = !anc.killed && anc.code === 0;
				}
			}
		}

		// Also check if HEAD commit exists and is an ancestor of either origin/<default> or local <default>
		// in the SOURCE repo (in case commits were merged locally or upstream and fetched in sourceRepo).
		if (!isAncestorOfDefault && headSha && compareRefs.length > 0) {
			for (const refSha of compareRefs) {
				const srcAnc = await exec("git", ["-C", repoRoot, "merge-base", "--is-ancestor", headSha, refSha], {
					cwd: repoRoot,
					timeout: GIT_TIMEOUT_MS,
				});
				if (!srcAnc.killed && srcAnc.code === 0) {
					isAncestorOfDefault = true;
					aheadCount = 0;
					break;
				}
			}
		}

		const mergedPr = gitBranch && headSha
			? mergedPrs.find(pr => pr.headRefName === gitBranch && pr.headRefOid === headSha)
			: undefined;

		let mergeStatus: CheckoutAudit["mergeStatus"];
		let gcEligible = false;
		let gcReason: string;

		const isCurrentCaller = (opts.excludeCheckoutName !== undefined && co.name === opts.excludeCheckoutName)
			|| (opts.excludePaneId !== undefined && matchedPaneId === opts.excludePaneId);
		const nowMs = opts.nowMs ?? Date.now();
		const createdMs = Date.parse(record?.createdAt || co.created || "");
		const isFreshLiveTab = (agentState === "idle" || agentState === "shell")
			&& Number.isFinite(createdMs)
			&& nowMs - createdMs < FRESH_TAB_GRACE_MS;

		if (isCurrentCaller) {
			mergeStatus = "active";
			gcReason = "Current invoking tab";
		} else if (agentState === "working" || agentState === "waiting_input") {
			mergeStatus = "active";
			gcReason = `Active agent (${agentState})`;
		} else if (dirtyFiles > 0) {
			mergeStatus = "dirty";
			gcReason = `${dirtyFiles} uncommitted change${dirtyFiles === 1 ? "" : "s"}`;
		} else if (mergedPr) {
			mergeStatus = "merged_pr";
			gcEligible = true;
			gcReason = `PR #${mergedPr.number} merged upstream`;
		} else if (headSha && isAncestorOfDefault) {
			const hasMergedCommits = record
				? headSha !== record.baseSha
				: co.dirty;
			if (hasMergedCommits) {
				mergeStatus = "merged_git";
				gcEligible = true;
				gcReason = `Merged into ${defaultBranch}`;
			} else if (isFreshLiveTab) {
				mergeStatus = "active";
				gcReason = "Live tab (starting)";
			} else if (agentState === "idle" || agentState === "shell") {
				mergeStatus = "active";
				gcReason = "Live tab (no changes yet)";
			} else {
				mergeStatus = "empty";
				gcEligible = true;
				gcReason = "No uncommitted changes or unmerged commits";
			}
		} else if (aheadCount > 0) {
			mergeStatus = "unmerged";
			gcReason = `+${aheadCount} unmerged commit${aheadCount === 1 ? "" : "s"}`;
		} else if (!co.dirty && dirtyFiles === 0) {
			if (agentState === "idle" || agentState === "shell") {
				mergeStatus = "active";
				gcReason = isFreshLiveTab ? "Live tab (starting)" : "Live tab (no changes yet)";
			} else {
				mergeStatus = "empty";
				gcEligible = true;
				gcReason = "Empty checkout (no changes)";
			}
		} else {
			mergeStatus = "unknown";
			gcReason = "Could not prove clean merge state";
		}

		audits.push({
			checkoutName: co.name,
			checkoutId: co.id,
			checkoutPath: co.path,
			source: co.source,
			ovnfsDirty: co.dirty,
			created: co.created,
			touched: co.touched,
			ledger: record,
			ternPaneId: matchedPaneId,
			ternTabId: loc?.tabId ?? record?.ternTabId,
			ternSessionId: loc?.sessionId ?? record?.ternSessionId,
			ternSessionName: loc?.sessionName ?? record?.ternSessionName,
			tabName: loc?.tabName,
			paneTitle: loc?.title,
			agentState,
			agentModel: agent?.model ?? undefined,
			lastMessage: agent?.lastMessage ?? undefined,
			gitBranch: gitBranch ?? record?.branch,
			headSha,
			dirtyFiles,
			aheadCount,
			behindCount,
			mergeStatus,
			mergedPr,
			gcEligible,
			gcReason,
		});
	}

	// Sort: active first, then unmerged/dirty, then gc-eligible, then alphabetical.
	const rank = (a: CheckoutAudit): number => {
		if (a.agentState === "waiting_input") return 0;
		if (a.agentState === "working") return 1;
		if (a.mergeStatus === "dirty" || a.mergeStatus === "unmerged") return 2;
		if (a.gcEligible) return 3;
		return 4;
	};
	audits.sort((a, b) => rank(a) - rank(b) || a.checkoutName.localeCompare(b.checkoutName));
	return { audits, checkedGithub, githubNote };
}

export async function removeCheckoutAndTab(
	exec: ExecFn,
	stateRoot: string,
	audit: CheckoutAudit,
	opts: { force?: boolean; closeTab?: boolean } = {},
): Promise<{ removedCheckout: boolean; closedTab: boolean }> {
	if (!opts.force) {
		if (audit.agentState === "working" || audit.agentState === "waiting_input") {
			throw new Error(`Refusing to close '${audit.checkoutName}': agent is ${audit.agentState}. Pass --force to override.`);
		}
		if (audit.dirtyFiles > 0) {
			throw new Error(`Refusing to remove '${audit.checkoutName}': ${audit.dirtyFiles} uncommitted change(s). Commit, /tab land, or pass --force.`);
		}
		if (audit.mergeStatus === "unmerged" || audit.mergeStatus === "unknown") {
			throw new Error(`Refusing to remove '${audit.checkoutName}': ${audit.gcReason}. Push/merge, /tab land, or pass --force.`);
		}
	}

	let closedTab = false;
	if (opts.closeTab !== false && audit.ternPaneId !== undefined) {
		try {
			await closeTernPane(exec, audit.ternPaneId, audit.source);
			closedTab = true;
		} catch {
			// Tab may already have been closed manually.
		}
	}

	const rmRes = await exec("ovnfs", ["rm", audit.checkoutName], {
		cwd: audit.source,
		timeout: OVNFS_TIMEOUT_MS,
	});
	if (rmRes.killed) throw new Error(`ovnfs rm ${audit.checkoutName} timed out.`);
	if (rmRes.code !== 0) {
		const detail = (rmRes.stderr || rmRes.stdout).trim() || `exit ${rmRes.code}`;
		throw new Error(`ovnfs rm ${audit.checkoutName} failed: ${detail}`);
	}

	await removeLaneByCheckout(stateRoot, audit.checkoutName);
	return { removedCheckout: true, closedTab };
}

export async function runGc(
	exec: ExecFn,
	stateRoot: string,
	repoRoot: string,
	tern: TernSnapshot | undefined,
	ledger: LaneRecord[],
	opts: { apply?: boolean; checkGithub?: boolean; excludeCheckoutName?: string; excludePaneId?: number } = {},
): Promise<GcResult> {
	const { audits, checkedGithub, githubNote } = await auditRepoCheckouts(exec, repoRoot, tern, ledger, {
		checkGithub: opts.checkGithub ?? true,
		excludeCheckoutName: opts.excludeCheckoutName,
		excludePaneId: opts.excludePaneId,
	});
	const eligibleAudits = audits.filter(a => a.gcEligible);
	const skipped = audits.filter(a => !a.gcEligible);
	const eligible: GcItem[] = [];

	for (const audit of eligibleAudits) {
		const action: GcItem["action"] = audit.ternPaneId !== undefined
			? "remove_checkout_and_close_tab"
			: "remove_checkout";
		if (!opts.apply) {
			eligible.push({ audit, action });
			continue;
		}
		try {
			const res = await removeCheckoutAndTab(exec, stateRoot, audit, { force: false, closeTab: true });
			eligible.push({
				audit,
				action,
				removedCheckout: res.removedCheckout,
				closedTab: res.closedTab,
			});
		} catch (error) {
			eligible.push({
				audit,
				action,
				removedCheckout: false,
				closedTab: false,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	return {
		repoRoot,
		applied: Boolean(opts.apply),
		checkedGithub,
		githubNote,
		eligible,
		skipped,
	};
}

export async function diffOvnfsCheckout(exec: ExecFn, repoRoot: string, checkoutName: string, patch = false): Promise<string> {
	const args = patch ? ["diff", checkoutName, "-p"] : ["diff", checkoutName];
	const res = await exec("ovnfs", args, { cwd: repoRoot, timeout: OVNFS_TIMEOUT_MS });
	if (res.killed) throw new Error(`ovnfs diff ${checkoutName} timed out.`);
	if (res.code !== 0) {
		const detail = (res.stderr || res.stdout).trim() || `exit ${res.code}`;
		throw new Error(`ovnfs diff ${checkoutName} failed: ${detail}`);
	}
	return res.stdout.trim();
}

export async function applyOvnfsCheckout(
	exec: ExecFn,
	repoRoot: string,
	checkoutName: string,
	opts: { dryRun?: boolean; branch?: string } = {},
): Promise<string> {
	const args = ["apply", checkoutName];
	if (opts.dryRun) args.push("--dry-run");
	if (opts.branch) args.push("--branch", opts.branch);
	const res = await exec("ovnfs", args, { cwd: repoRoot, timeout: OVNFS_TIMEOUT_MS });
	if (res.killed) throw new Error(`ovnfs apply ${checkoutName} timed out.`);
	if (res.code !== 0) {
		const detail = (res.stderr || res.stdout).trim() || `exit ${res.code}`;
		throw new Error(`ovnfs apply ${checkoutName} failed: ${detail}`);
	}
	return (res.stdout || res.stderr).trim();
}
