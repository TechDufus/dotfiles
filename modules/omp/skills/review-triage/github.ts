import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import type {
	ChecksState,
	GitHubClient,
	LocalCheckout,
	MergeableState,
	MergeMethod,
	MergeStateStatus,
	PrComment,
	PrLifecycleState,
	PrReview,
	PrReviewRequest,
	PrSnapshot,
	PrTarget,
	PrViewerReview,
	ReviewDecision,
	ReviewThread,
} from "./types";

const EXEC_TIMEOUT_MS = 30_000;
const MAX_THREAD_PAGES = 10;
const GITHUB_REPO_RE = /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i;
const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$/i;
const PR_NUM_RE = /^[1-9]\d*$/;
const OID_RE = /^[0-9a-f]{40,64}$/i;

const GIT_SAFE_ARGS = [
	"--no-optional-locks",
	"--no-replace-objects",
	"-c", "core.hooksPath=/dev/null",
	"-c", "core.fsmonitor=false",
	"-c", "gc.auto=0",
	"-c", "maintenance.auto=false",
];

function within(target: string, root: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function gitRoot(cwd: string): string | undefined {
	for (let dir = cwd; ; dir = dirname(dir)) {
		if (existsSync(join(dir, ".git"))) return dir;
		if (dir === dirname(dir)) return undefined;
	}
}

function trustedSearchPath(...roots: string[]): string[] {
	const paths = new Set<string>();
	for (const entry of (process.env.PATH ?? "").split(delimiter)) {
		if (!isAbsolute(entry)) continue;
		try {
			const dir = realpathSync(entry);
			if (!roots.some(root => within(dir, root))) paths.add(dir);
		} catch {
			// Skip stale PATH entries.
		}
	}
	return [...paths];
}

function isExecutable(pathname: string): string | undefined {
	try {
		const target = realpathSync(pathname);
		if (!statSync(target).isFile()) return undefined;
		accessSync(target, constants.X_OK);
		return target;
	} catch {
		return undefined;
	}
}

function lookupTrustedExecutable(name: string, ...roots: string[]): { exe: string; paths: string[] } | undefined {
	const paths = trustedSearchPath(...roots);
	for (const dir of paths) {
		const candidate = join(dir, name);
		const target = isExecutable(candidate);
		if (target && !roots.some(r => within(target, r))) {
			return { exe: target, paths };
		}
	}
}

function findTrustedExecutable(name: string, cwd: string, ...exclude: string[]): { exe: string; paths: string[] } {
	const resolved = realpathSync(cwd);
	const found = lookupTrustedExecutable(name, gitRoot(resolved) ?? resolved, ...exclude);
	if (!found) throw new Error(`Cannot locate a trusted '${name}' executable on PATH.`);
	return found;
}

interface RunResult {
	stdout: string;
	stderr: string;
	code: number;
}

function runCommand(
	exe: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
	signal?: AbortSignal,
	timeoutMs = EXEC_TIMEOUT_MS,
): Promise<RunResult> {
	signal?.throwIfAborted();
	const { promise, resolve, reject } = Promise.withResolvers<RunResult>();
	const child = spawn(exe, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
	const outChunks: Buffer[] = [];
	const errChunks: Buffer[] = [];
	let settled = false;
	const killChild = () => {
		if (child.pid !== undefined) {
			try { process.kill(-child.pid, "SIGKILL"); } catch {}
		}
	};
	const timer = setTimeout(() => {
		if (settled) return;
		settled = true;
		killChild();
		reject(new Error(`Command timed out after ${timeoutMs}ms: ${exe} ${args[0] ?? ""}`));
	}, timeoutMs);
	timer.unref?.();
	const onAbort = () => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		killChild();
		reject(signal?.reason ?? new Error("Operation aborted."));
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	child.stdout?.on("data", (chunk: Buffer) => outChunks.push(chunk));
	child.stderr?.on("data", (chunk: Buffer) => errChunks.push(chunk));
	child.once("error", err => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		reject(err);
	});
	child.once("close", code => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		resolve({
			stdout: Buffer.concat(outChunks).toString("utf8"),
			stderr: Buffer.concat(errChunks).toString("utf8"),
			code: code ?? 1,
		});
	});
	return promise;
}

function ghBaseEnv(paths: string[], host?: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		PATH: paths.join(delimiter),
		HOME: process.env.HOME,
		XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
		GH_CONFIG_DIR: process.env.GH_CONFIG_DIR,
		GH_PROMPT_DISABLED: "1",
		GH_NO_UPDATE_NOTIFIER: "1",
		GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
		LC_ALL: "C",
	};
	if (!host || host === "github.com") {
		if (process.env.GH_TOKEN) env.GH_TOKEN = process.env.GH_TOKEN;
		if (process.env.GITHUB_TOKEN) env.GITHUB_TOKEN = process.env.GITHUB_TOKEN;
	}
	return env;
}

function gitBaseEnv(paths: string[]): NodeJS.ProcessEnv {
	return {
		PATH: paths.join(delimiter),
		HOME: process.env.HOME,
		XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
		SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
		GH_CONFIG_DIR: process.env.GH_CONFIG_DIR,
		GH_TOKEN: process.env.GH_TOKEN,
		GITHUB_TOKEN: process.env.GITHUB_TOKEN,
		GIT_TERMINAL_PROMPT: "0",
		LC_ALL: "C",
	};
}

function isValidRepoName(name: string): boolean {
	return GITHUB_REPO_RE.test(name) && !/\/\.{1,2}$/.test(name);
}

function readAuthorLogin(raw: object): string {
	if ("author" in raw && typeof raw.author === "object" && raw.author !== null && "login" in raw.author) {
		const login = raw.author.login;
		if (typeof login === "string" && login) return login;
	}
	return "ghost";
}

function readAuthorIsBot(raw: object): boolean {
	if ("author" in raw && typeof raw.author === "object" && raw.author !== null && "__typename" in raw.author) {
		return raw.author.__typename === "Bot";
	}
	return false;
}

function readGraphqlNodes(parent: object, field: string): unknown[] {
	if (!(field in parent)) return [];
	const conn: unknown = Reflect.get(parent, field);
	if (typeof conn !== "object" || conn === null || !("nodes" in conn)) return [];
	return Array.isArray(conn.nodes) ? conn.nodes : [];
}

function parseRemoteIdentity(urlValue: string): { host: string; name: string } | undefined {
	const scp = /^git@([^:]+):(.+)$/i.exec(urlValue.trim());
	let host = "";
	let rawPath = "";
	if (scp) {
		host = scp[1].toLowerCase();
		rawPath = scp[2];
	} else {
		try {
			const parsed = new URL(urlValue.trim());
			if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return undefined;
			host = parsed.hostname.toLowerCase();
			if (host === "ssh.github.com") host = "github.com";
			rawPath = parsed.pathname.replace(/^\/+/, "");
		} catch {
			return undefined;
		}
	}
	if (!HOST_RE.test(host)) return undefined;
	const name = rawPath.replace(/\/$/, "").replace(/\.git$/i, "");
	if (!isValidRepoName(name)) return undefined;
	return { host, name };
}

async function verifyConfiguredHost(ghExe: string, paths: string[], cwd: string, host: string, signal?: AbortSignal): Promise<void> {
	if (host === "github.com") return;
	const env = ghBaseEnv(paths, host);
	const [hostUser, globalUser] = await Promise.all([
		runCommand(ghExe, ["config", "get", "user", "--host", host], cwd, env, signal),
		runCommand(ghExe, ["config", "get", "user"], cwd, env, signal),
	]);
	const h = hostUser.stdout.trim();
	const g = globalUser.stdout.trim();
	if (hostUser.code !== 0 || !h || h === g) {
		throw new Error(`Host '${host}' is not a configured GitHub Enterprise host in gh.`);
	}
}

async function detectLocalRepoIdentity(cwd: string, signal?: AbortSignal): Promise<{ host: string; name: string }> {
	const root = gitRoot(realpathSync(cwd));
	if (!root) throw new Error("A local Git repository is required when repository owner/name is omitted.");
	const { exe: gitExe, paths } = findTrustedExecutable("git", root);
	const res = await runCommand(
		gitExe,
		[...GIT_SAFE_ARGS, "config", "--null", "--get-regexp", "^remote\\..+\\.url$"],
		root,
		gitBaseEnv(paths),
		signal,
	);
	if (res.code !== 0 && res.code !== 1) {
		throw new Error(`Cannot inspect local Git remotes: ${res.stderr.trim() || "git config failed"}`);
	}
	const records = new Map<string, string>();
	for (const entry of res.stdout.split("\0")) {
		if (!entry) continue;
		const nl = entry.indexOf("\n");
		const key = nl < 0 ? entry : entry.slice(0, nl);
		if (key.startsWith("remote.") && records.has(key)) continue;
		records.set(key, nl < 0 ? "" : entry.slice(nl + 1));
	}
	const origin = parseRemoteIdentity(records.get("remote.origin.url") ?? "");
	if (origin) return origin;
	const unique = new Map<string, { host: string; name: string }>();
	for (const url of records.values()) {
		const id = parseRemoteIdentity(url);
		if (id) unique.set(`${id.host}/${id.name.toLowerCase()}`, id);
	}
	if (unique.size === 1) return unique.values().next().value!;
	throw new Error("Cannot unambiguously determine the GitHub repository from local remotes; pass pr://owner/repo/N or a PR URL.");
}

function makeTarget(host: string, name: string, number: number): PrTarget {
	const [owner, repo] = name.split("/");
	return {
		host,
		owner,
		repo,
		name,
		number,
		url: `https://${host}/${name}/pull/${number}`,
	};
}

export async function parsePrSelector(raw: string | undefined, cwd: string, signal?: AbortSignal): Promise<PrTarget> {
	const { exe: ghExe, paths } = findTrustedExecutable("gh", cwd);
	const trimmed = raw?.trim() ?? "";

	if (!trimmed) {
		// Auto-detect current branch's PR via gh pr view.
		const env = ghBaseEnv(paths);
		const res = await runCommand(ghExe, ["pr", "view", "--json", "number,url"], cwd, env, signal);
		if (res.code !== 0) {
			const detail = res.stderr.trim() || res.stdout.trim() || "no open pull request found for current branch";
			throw new Error(`Cannot auto-detect a PR for the current branch (${detail}). Pass pr://N or a GitHub PR URL.`);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(res.stdout);
		} catch {
			throw new Error("gh pr view returned malformed JSON.");
		}
		if (typeof parsed !== "object" || parsed === null || !("url" in parsed) || typeof parsed.url !== "string" || !parsed.url) {
			throw new Error("gh pr view did not return a pull request URL.");
		}
		return parsePrSelector(parsed.url, cwd, signal);
	}

	if (trimmed.startsWith("pr://")) {
		const body = trimmed.slice("pr://".length).replace(/^\/+|\/+$/g, "");
		const parts = body.split("/");
		if (parts.length === 1 && PR_NUM_RE.test(parts[0])) {
			const num = Number(parts[0]);
			if (!Number.isSafeInteger(num)) throw new Error("Invalid pull request number.");
			const local = await detectLocalRepoIdentity(cwd, signal);
			await verifyConfiguredHost(ghExe, paths, cwd, local.host, signal);
			return makeTarget(local.host, local.name, num);
		}
		if (parts.length === 3 && PR_NUM_RE.test(parts[2])) {
			const name = `${parts[0]}/${parts[1]}`;
			const num = Number(parts[2]);
			if (!isValidRepoName(name) || !Number.isSafeInteger(num)) {
				throw new Error(`Invalid pr:// selector: ${trimmed}`);
			}
			return makeTarget("github.com", name, num);
		}
		throw new Error(`Invalid pr:// selector: ${trimmed}. Use pr://N or pr://owner/repo/N.`);
	}

	const bareNum = /^#?([1-9]\d*)$/.exec(trimmed);
	if (bareNum) {
		const num = Number(bareNum[1]);
		if (!Number.isSafeInteger(num)) throw new Error("Invalid pull request number.");
		const local = await detectLocalRepoIdentity(cwd, signal);
		await verifyConfiguredHost(ghExe, paths, cwd, local.host, signal);
		return makeTarget(local.host, local.name, num);
	}

	const target = parsePrUrl(trimmed);
	await verifyConfiguredHost(ghExe, paths, cwd, target.host, signal);
	return target;
}

function parsePrUrl(trimmed: string): PrTarget {
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		throw new Error(`Expected a GitHub pull request URL, pr:// selector, or #number (got '${trimmed}').`);
	}
	const match = /^\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)(?:\/(?:files|commits|checks))?\/?$/.exec(url.pathname);
	const host = url.hostname.toLowerCase();
	if (url.protocol !== "https:" || !HOST_RE.test(host) || url.port || url.username || url.password || !match) {
		throw new Error(`Expected a valid HTTPS GitHub pull request URL (got '${trimmed}').`);
	}
	const name = match[1];
	const num = Number(match[2]);
	if (!isValidRepoName(name) || !Number.isSafeInteger(num)) {
		throw new Error(`Invalid GitHub repository or PR number in URL '${trimmed}'.`);
	}
	return makeTarget(host, name, num);
}

const PR_SNAPSHOT_QUERY = `
query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    isPrivate
    squashMergeAllowed
    mergeCommitAllowed
    rebaseMergeAllowed
    pullRequest(number: $number) {
      number
      title
      author { login }
      url
      state
      isDraft
      headRefName
      headRefOid
      baseRefName
      reviewDecision
      mergeable
      mergeStateStatus
      viewerLatestReviewRequest {
        id
        asCodeOwner
        requestedReviewer {
          __typename
          ... on User { login }
          ... on Team { slug }
        }
      }
      viewerLatestReview {
        id
        state
        submittedAt
        commit { oid }
      }
      reviewRequests(first: 50) {
        nodes {
          id
          asCodeOwner
          requestedReviewer {
            __typename
            ... on User { login }
            ... on Team { slug }
          }
        }
      }
      timelineItems(last: 20, itemTypes: [REVIEW_REQUESTED_EVENT]) {
        nodes {
          __typename
          ... on ReviewRequestedEvent {
            id
            createdAt
            actor { __typename login }
            requestedReviewer {
              __typename
              ... on User { login }
              ... on Team { slug }
            }
          }
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              state
            }
          }
        }
      }
      reviews(last: 50) {
        totalCount
        nodes {
          id
          state
          body
          submittedAt
          authorAssociation
          author { __typename login }
          commit { oid }
        }
      }
      comments(last: 50) {
        nodes {
          id
          databaseId
          body
          createdAt
          updatedAt
          url
          authorAssociation
          author { __typename login }
        }
      }
      reviewThreads(first: 100, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          originalLine
          diffSide
          comments(last: 30) {
            totalCount
            nodes {
              id
              databaseId
              body
              createdAt
              updatedAt
              url
              authorAssociation
              author { __typename login }
            }
          }
        }
      }
    }
  }
}
`.trim();

const REPLY_THREAD_MUTATION = `
mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { id }
  }
}
`.trim();

const RESOLVE_THREAD_MUTATION = `
mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}
`.trim();

async function ghGraphql(
	target: PrTarget,
	query: string,
	variables: Record<string, string | number | undefined>,
	cwd: string,
	signal?: AbortSignal,
): Promise<object> {
	const { exe: ghExe, paths } = findTrustedExecutable("gh", cwd);
	const args = ["api", "--hostname", target.host, "graphql", "-f", `query=${query}`];
	for (const [key, value] of Object.entries(variables)) {
		if (value === undefined) continue;
		if (typeof value === "number") {
			args.push("-F", `${key}=${value}`);
		} else {
			args.push("-f", `${key}=${value}`);
		}
	}
	const res = await runCommand(ghExe, args, cwd, ghBaseEnv(paths, target.host), signal);
	if (res.code !== 0) {
		throw new Error(`gh api graphql failed: ${res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(res.stdout);
	} catch {
		throw new Error("GitHub GraphQL returned malformed JSON.");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("GitHub GraphQL response was not an object.");
	}
	if ("errors" in parsed && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
		const msg = parsed.errors
			.map(e => (typeof e === "object" && e !== null && "message" in e && typeof e.message === "string" ? e.message : "GraphQL error"))
			.join("; ");
		throw new Error(`GitHub GraphQL error: ${msg}`);
	}
	if (!("data" in parsed) || typeof parsed.data !== "object" || parsed.data === null || Array.isArray(parsed.data)) {
		throw new Error("GitHub GraphQL response missing data.");
	}
	return parsed.data;
}

function normalizeComment(raw: unknown): PrComment | undefined {
	if (typeof raw !== "object" || raw === null || !("id" in raw) || typeof raw.id !== "string") return undefined;
	const createdAt = "createdAt" in raw && typeof raw.createdAt === "string" ? raw.createdAt : "";
	return {
		id: raw.id,
		databaseId: "databaseId" in raw && typeof raw.databaseId === "number" ? raw.databaseId : undefined,
		author: readAuthorLogin(raw),
		authorAssociation: "authorAssociation" in raw && typeof raw.authorAssociation === "string" ? raw.authorAssociation : "NONE",
		authorIsBot: readAuthorIsBot(raw),
		body: "body" in raw && typeof raw.body === "string" ? raw.body : "",
		createdAt,
		updatedAt: "updatedAt" in raw && typeof raw.updatedAt === "string" ? raw.updatedAt : createdAt,
		url: "url" in raw && typeof raw.url === "string" ? raw.url : undefined,
	};
}

function normalizeThread(raw: unknown): ReviewThread | undefined {
	if (typeof raw !== "object" || raw === null || !("id" in raw) || typeof raw.id !== "string") return undefined;
	const comments: PrComment[] = [];
	for (const node of readGraphqlNodes(raw, "comments")) {
		const c = normalizeComment(node);
		if (c) comments.push(c);
	}
	const connection = "comments" in raw ? raw.comments : undefined;
	return {
		id: raw.id,
		isResolved: "isResolved" in raw && raw.isResolved === true,
		isOutdated: "isOutdated" in raw && raw.isOutdated === true,
		path: "path" in raw && typeof raw.path === "string" ? raw.path : null,
		line: "line" in raw && typeof raw.line === "number" ? raw.line : null,
		originalLine: "originalLine" in raw && typeof raw.originalLine === "number" ? raw.originalLine : null,
		diffSide: "diffSide" in raw && typeof raw.diffSide === "string" ? raw.diffSide : null,
		comments,
		...(connection && typeof connection === "object" && "totalCount" in connection && typeof connection.totalCount === "number"
			? { totalComments: connection.totalCount } : {}),
	};
}

function normalizeReview(raw: unknown): PrReview | undefined {
	if (typeof raw !== "object" || raw === null || !("id" in raw) || typeof raw.id !== "string") return undefined;
	let commitOid: string | null = null;
	if ("commit" in raw && typeof raw.commit === "object" && raw.commit !== null && "oid" in raw.commit && typeof raw.commit.oid === "string") {
		commitOid = raw.commit.oid;
	}
	return {
		id: raw.id,
		author: readAuthorLogin(raw),
		authorAssociation: "authorAssociation" in raw && typeof raw.authorAssociation === "string" ? raw.authorAssociation : "NONE",
		authorIsBot: readAuthorIsBot(raw),
		state: "state" in raw && typeof raw.state === "string" ? raw.state : "COMMENTED",
		body: "body" in raw && typeof raw.body === "string" ? raw.body : "",
		submittedAt: "submittedAt" in raw && typeof raw.submittedAt === "string" ? raw.submittedAt : "",
		commitOid,
	};
}

interface PrHeaderMeta {
	url: string;
	title: string;
	prAuthor?: string;
	state: PrLifecycleState;
	isDraft: boolean;
	isPrivate?: boolean;
	headRefName: string;
	headRefOid: string;
	baseRefName: string;
	reviewDecision?: ReviewDecision | null;
	mergeable?: MergeableState;
	mergeStateStatus?: MergeStateStatus;
	checksState?: ChecksState | null;
	allowedMergeMethods?: MergeMethod[];
	viewerReviewRequest?: PrReviewRequest | null;
	viewerLatestReview?: PrViewerReview | null;
}

interface ParsedReviewerRef {
	kind: "user" | "team" | "opaque";
	login?: string;
	teamSlug?: string;
}

function readRequestedReviewer(raw: object): ParsedReviewerRef {
	if (!("requestedReviewer" in raw) || typeof raw.requestedReviewer !== "object" || raw.requestedReviewer === null) {
		return { kind: "opaque" };
	}
	const rr = raw.requestedReviewer;
	const typeName = "__typename" in rr && typeof rr.__typename === "string" ? rr.__typename : "";
	if (typeName === "User" && "login" in rr && typeof rr.login === "string" && rr.login) {
		return { kind: "user", login: rr.login };
	}
	if (typeName === "Team" && "slug" in rr && typeof rr.slug === "string" && rr.slug) {
		return { kind: "team", teamSlug: rr.slug };
	}
	return { kind: "opaque" };
}

function normalizeViewerLatestReview(pr: object): PrViewerReview | null | undefined {
	if (!("viewerLatestReview" in pr)) return undefined;
	const raw: unknown = Reflect.get(pr, "viewerLatestReview");
	if (raw === null) return null;
	if (typeof raw !== "object" || !("id" in raw) || typeof raw.id !== "string" || !raw.id) return undefined;
	let commitOid: string | null = null;
	if ("commit" in raw && typeof raw.commit === "object" && raw.commit !== null && "oid" in raw.commit && typeof raw.commit.oid === "string") {
		commitOid = raw.commit.oid;
	}
	return {
		id: raw.id,
		state: "state" in raw && typeof raw.state === "string" ? raw.state : "COMMENTED",
		submittedAt: "submittedAt" in raw && typeof raw.submittedAt === "string" ? raw.submittedAt : "",
		commitOid,
	};
}

interface ParsedReviewRequestedEvent {
	id: string;
	createdAt: string;
	actorLogin?: string;
	actorIsBot: boolean;
	reviewer: ParsedReviewerRef;
}

function normalizeViewerReviewRequest(
	pr: object,
	viewerLogin: string,
	prAuthor?: string,
): PrReviewRequest | null | undefined {
	const hasField = "viewerLatestReviewRequest" in pr || "reviewRequests" in pr;
	if (!hasField) return undefined;
	const viewerLower = viewerLogin.trim().toLowerCase();

	const events: ParsedReviewRequestedEvent[] = [];
	for (const node of readGraphqlNodes(pr, "timelineItems")) {
		if (typeof node !== "object" || node === null || !("id" in node) || typeof node.id !== "string" || !node.id) {
			continue;
		}
		if ("__typename" in node && typeof node.__typename === "string" && node.__typename !== "ReviewRequestedEvent") {
			continue;
		}
		let actorLogin: string | undefined;
		let actorIsBot = false;
		if ("actor" in node && typeof node.actor === "object" && node.actor !== null) {
			if ("login" in node.actor && typeof node.actor.login === "string" && node.actor.login) {
				actorLogin = node.actor.login;
			}
			if ("__typename" in node.actor && node.actor.__typename === "Bot") {
				actorIsBot = true;
			}
		}
		events.push({
			id: node.id,
			createdAt: "createdAt" in node && typeof node.createdAt === "string" ? node.createdAt : "",
			actorLogin,
			actorIsBot,
			reviewer: readRequestedReviewer(node),
		});
	}

	const findLatestEvent = (match: (ev: ParsedReviewRequestedEvent) => boolean): ParsedReviewRequestedEvent | undefined => {
		for (let i = events.length - 1; i >= 0; i--) {
			if (match(events[i])) return events[i];
		}
		return undefined;
	};

	const buildCandidate = (
		raw: unknown,
		overrideKind?: "user",
	): { req: PrReviewRequest; isDirectUser: boolean; ts: number } | undefined => {
		if (typeof raw !== "object" || raw === null || !("id" in raw) || typeof raw.id !== "string" || !raw.id) {
			return undefined;
		}
		const reviewer = readRequestedReviewer(raw);
		const isDirectUser = overrideKind === "user"
			|| (reviewer.kind === "user" && Boolean(viewerLower) && reviewer.login!.toLowerCase() === viewerLower);
		const teamSlug = reviewer.kind === "team" ? reviewer.teamSlug : undefined;
		const matched = isDirectUser && viewerLower
			? findLatestEvent(ev => ev.reviewer.kind === "user" && ev.reviewer.login?.toLowerCase() === viewerLower)
			: teamSlug
				? findLatestEvent(ev => ev.reviewer.kind === "team" && ev.reviewer.teamSlug?.toLowerCase() === teamSlug.toLowerCase())
				: undefined;
		const requestedAt = matched?.createdAt || undefined;
		const ts = requestedAt ? Date.parse(requestedAt) : NaN;
		return {
			isDirectUser,
			ts: Number.isFinite(ts) ? ts : -1,
			req: {
				id: matched?.id ?? raw.id,
				requestId: raw.id,
				...(matched?.actorLogin || prAuthor ? { requestedBy: matched?.actorLogin || prAuthor } : {}),
				...(matched?.actorIsBot ? { requestedByIsBot: true } : {}),
				...(requestedAt ? { requestedAt } : {}),
				...(teamSlug ? { teamSlug } : {}),
				...("asCodeOwner" in raw && raw.asCodeOwner === true ? { asCodeOwner: true } : {}),
			},
		};
	};

	let directCandidate: ReturnType<typeof buildCandidate>;
	if (viewerLower) {
		for (const node of readGraphqlNodes(pr, "reviewRequests")) {
			if (typeof node !== "object" || node === null) continue;
			const reviewer = readRequestedReviewer(node);
			if (reviewer.kind === "user" && reviewer.login?.toLowerCase() === viewerLower) {
				directCandidate = buildCandidate(node, "user");
				break;
			}
		}
	}

	const viewerLatestRaw: unknown = "viewerLatestReviewRequest" in pr ? Reflect.get(pr, "viewerLatestReviewRequest") : undefined;
	const viewerLatestCandidate = viewerLatestRaw ? buildCandidate(viewerLatestRaw) : undefined;

	if (!directCandidate && !viewerLatestCandidate) return null;
	if (directCandidate && !viewerLatestCandidate) return directCandidate.req;
	if (!directCandidate && viewerLatestCandidate) return viewerLatestCandidate.req;
	// Both present: prefer the newer matched event timestamp, breaking ties in favor of direct user request.
	if (viewerLatestCandidate!.ts > directCandidate!.ts) return viewerLatestCandidate!.req;
	return directCandidate!.req;
}

function readReviewDecision(raw: unknown): ReviewDecision | null | undefined {
	if (raw === null) return null;
	if (raw === "APPROVED" || raw === "CHANGES_REQUESTED" || raw === "REVIEW_REQUIRED") return raw;
	return undefined;
}

function readMergeable(raw: unknown): MergeableState | undefined {
	if (raw === "MERGEABLE" || raw === "CONFLICTING" || raw === "UNKNOWN") return raw;
	return undefined;
}

function readMergeStateStatus(raw: unknown): MergeStateStatus | undefined {
	if (
		raw === "CLEAN" || raw === "HAS_HOOKS" || raw === "UNSTABLE"
		|| raw === "BLOCKED" || raw === "BEHIND" || raw === "DIRTY" || raw === "UNKNOWN"
	) {
		return raw;
	}
	return undefined;
}

function readChecksState(pr: object): ChecksState | null | undefined {
	const commitNodes = readGraphqlNodes(pr, "commits");
	if (commitNodes.length === 0) return undefined;
	const first = commitNodes[0];
	if (typeof first !== "object" || first === null || !("commit" in first)) return undefined;
	const commit = first.commit;
	if (typeof commit !== "object" || commit === null || !("statusCheckRollup" in commit)) return undefined;
	const rollup = commit.statusCheckRollup;
	if (rollup === null) return null;
	if (typeof rollup !== "object" || !("state" in rollup)) return undefined;
	const st = rollup.state;
	if (st === "SUCCESS" || st === "PENDING" || st === "EXPECTED" || st === "FAILURE" || st === "ERROR") return st;
	return undefined;
}

function readAllowedMergeMethods(repo: object | undefined): MergeMethod[] | undefined {
	if (!repo) return undefined;
	const hasAny = "squashMergeAllowed" in repo || "mergeCommitAllowed" in repo || "rebaseMergeAllowed" in repo;
	if (!hasAny) return undefined;
	const methods: MergeMethod[] = [];
	if ("squashMergeAllowed" in repo && repo.squashMergeAllowed === true) methods.push("squash");
	if ("mergeCommitAllowed" in repo && repo.mergeCommitAllowed === true) methods.push("merge");
	if ("rebaseMergeAllowed" in repo && repo.rebaseMergeAllowed === true) methods.push("rebase");
	return methods;
}

export async function fetchPrSnapshot(target: PrTarget, cwd: string, signal?: AbortSignal): Promise<PrSnapshot> {
	let cursor: string | undefined;
	let viewerLogin = "";
	let prMeta: PrHeaderMeta | undefined;
	let totalReviews: number | undefined;
	const threads: ReviewThread[] = [];
	const reviews: PrReview[] = [];
	const conversationComments: PrComment[] = [];

	for (let page = 0; page < MAX_THREAD_PAGES; page++) {
		const data = await ghGraphql(
			target,
			PR_SNAPSHOT_QUERY,
			{ owner: target.owner, repo: target.repo, number: target.number, cursor },
			cwd,
			signal,
		);
		const repo = "repository" in data && typeof data.repository === "object" && data.repository !== null ? data.repository : undefined;
		const pr = repo && "pullRequest" in repo && typeof repo.pullRequest === "object" && repo.pullRequest !== null ? repo.pullRequest : undefined;
		if (!pr) {
			throw new Error(`Pull request ${target.name}#${target.number} was not found.`);
		}
		if (page === 0) {
			if ("viewer" in data && typeof data.viewer === "object" && data.viewer !== null && "login" in data.viewer && typeof data.viewer.login === "string") {
				viewerLogin = data.viewer.login;
			}
			const rawState = "state" in pr && typeof pr.state === "string" ? pr.state.toUpperCase() : "OPEN";
			const rawAuthor = "author" in pr && typeof pr.author === "object" && pr.author !== null && "login" in pr.author && typeof pr.author.login === "string"
				? pr.author.login.trim()
				: "";
			prMeta = {
				url: "url" in pr && typeof pr.url === "string" && pr.url ? pr.url : target.url,
				title: "title" in pr && typeof pr.title === "string" ? pr.title : `${target.name}#${target.number}`,
				...(rawAuthor ? { prAuthor: rawAuthor } : {}),
				state: rawState === "MERGED" || rawState === "CLOSED" ? rawState : "OPEN",
				isDraft: "isDraft" in pr && pr.isDraft === true,
				isPrivate: repo && "isPrivate" in repo && typeof repo.isPrivate === "boolean" ? repo.isPrivate : undefined,
				headRefName: "headRefName" in pr && typeof pr.headRefName === "string" ? pr.headRefName : "",
				headRefOid: "headRefOid" in pr && typeof pr.headRefOid === "string" ? pr.headRefOid : "",
				baseRefName: "baseRefName" in pr && typeof pr.baseRefName === "string" ? pr.baseRefName : "",
				reviewDecision: "reviewDecision" in pr ? readReviewDecision(pr.reviewDecision) : undefined,
				mergeable: "mergeable" in pr ? readMergeable(pr.mergeable) : undefined,
				mergeStateStatus: "mergeStateStatus" in pr ? readMergeStateStatus(pr.mergeStateStatus) : undefined,
				checksState: readChecksState(pr),
				allowedMergeMethods: readAllowedMergeMethods(repo),
				viewerReviewRequest: normalizeViewerReviewRequest(pr, viewerLogin, rawAuthor || undefined),
				viewerLatestReview: normalizeViewerLatestReview(pr),
			};
			const connection = "reviews" in pr ? pr.reviews : undefined;
			if (connection && typeof connection === "object" && "totalCount" in connection && typeof connection.totalCount === "number") {
				totalReviews = connection.totalCount;
			}
			for (const node of readGraphqlNodes(pr, "reviews")) {
				const r = normalizeReview(node);
				if (r) reviews.push(r);
			}
			for (const node of readGraphqlNodes(pr, "comments")) {
				const c = normalizeComment(node);
				if (c) conversationComments.push(c);
			}
		}
		for (const node of readGraphqlNodes(pr, "reviewThreads")) {
			const t = normalizeThread(node);
			if (t) threads.push(t);
		}
		const reviewThreads = "reviewThreads" in pr && typeof pr.reviewThreads === "object" && pr.reviewThreads !== null ? pr.reviewThreads : undefined;
		const pageInfo = reviewThreads && "pageInfo" in reviewThreads && typeof reviewThreads.pageInfo === "object" && reviewThreads.pageInfo !== null
			? reviewThreads.pageInfo
			: undefined;
		if (
			pageInfo
			&& "hasNextPage" in pageInfo && pageInfo.hasNextPage === true
			&& "endCursor" in pageInfo && typeof pageInfo.endCursor === "string" && pageInfo.endCursor
		) {
			cursor = pageInfo.endCursor;
		} else {
			break;
		}
	}

	if (!prMeta) {
		throw new Error(`Pull request ${target.name}#${target.number} was not found.`);
	}

	// GitHub may redirect an old selector after a repository transfer.
	const canonical = prMeta.url === target.url ? target : parsePrUrl(prMeta.url);
	if (canonical.host !== target.host || canonical.number !== target.number) {
		throw new Error("GitHub returned a different host or PR number for the requested pull request.");
	}
	return {
		target: canonical,
		title: prMeta.title,
		...(prMeta.prAuthor ? { prAuthor: prMeta.prAuthor } : {}),
		state: prMeta.state,
		isDraft: prMeta.isDraft,
		...(prMeta.isPrivate !== undefined ? { isPrivate: prMeta.isPrivate } : {}),
		headRefName: prMeta.headRefName,
		headRefOid: prMeta.headRefOid,
		baseRefName: prMeta.baseRefName,
		viewerLogin,
		...(prMeta.reviewDecision !== undefined ? { reviewDecision: prMeta.reviewDecision } : {}),
		...(prMeta.mergeable !== undefined ? { mergeable: prMeta.mergeable } : {}),
		...(prMeta.mergeStateStatus !== undefined ? { mergeStateStatus: prMeta.mergeStateStatus } : {}),
		...(prMeta.checksState !== undefined ? { checksState: prMeta.checksState } : {}),
		...(prMeta.allowedMergeMethods !== undefined ? { allowedMergeMethods: prMeta.allowedMergeMethods } : {}),
		...(prMeta.viewerReviewRequest !== undefined ? { viewerReviewRequest: prMeta.viewerReviewRequest } : {}),
		...(prMeta.viewerLatestReview !== undefined ? { viewerLatestReview: prMeta.viewerLatestReview } : {}),
		reviews,
		totalReviews,
		conversationComments,
		threads,
		fetchedAt: Date.now(),
	};
}

export async function replyToReviewThread(
	target: PrTarget,
	threadId: string,
	body: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<void> {
	if (!threadId.trim()) throw new Error("Missing review thread ID.");
	if (!body.trim()) throw new Error("Reply body must not be empty.");
	const data = await ghGraphql(target, REPLY_THREAD_MUTATION, { threadId, body }, cwd, signal);
	const result = "addPullRequestReviewThreadReply" in data ? data.addPullRequestReviewThreadReply : undefined;
	const comment = typeof result === "object" && result !== null && "comment" in result ? result.comment : undefined;
	if (typeof comment !== "object" || comment === null || !("id" in comment) || typeof comment.id !== "string" || !comment.id.trim()) {
		throw new Error("GitHub did not confirm creation of the review thread reply.");
	}
}

export async function replyToPrConversation(
	target: PrTarget,
	body: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<void> {
	if (!body.trim()) throw new Error("Reply body must not be empty.");
	const { exe: ghExe, paths } = findTrustedExecutable("gh", cwd);
	const endpoint = `repos/${target.owner}/${target.repo}/issues/${target.number}/comments`;
	const res = await runCommand(
		ghExe,
		["api", "--hostname", target.host, "--method", "POST", endpoint, "-f", `body=${body}`],
		cwd,
		ghBaseEnv(paths, target.host),
		signal,
	);
	if (res.code !== 0) {
		throw new Error(`Failed to post PR conversation comment: ${res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`}`);
	}
	let comment: unknown;
	try {
		comment = JSON.parse(res.stdout);
	} catch {
		throw new Error("GitHub did not confirm creation of the PR conversation comment.");
	}
	if (typeof comment !== "object" || comment === null || !("id" in comment) || typeof comment.id !== "number" || comment.id <= 0) {
		throw new Error("GitHub did not confirm creation of the PR conversation comment.");
	}
}

export async function resolveReviewThread(
	target: PrTarget,
	threadId: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<void> {
	if (!threadId.trim()) throw new Error("Missing review thread ID.");
	const data = await ghGraphql(target, RESOLVE_THREAD_MUTATION, { threadId }, cwd, signal);
	const result = "resolveReviewThread" in data ? data.resolveReviewThread : undefined;
	const thread = typeof result === "object" && result !== null && "thread" in result ? result.thread : undefined;
	if (
		typeof thread !== "object" || thread === null ||
		!("id" in thread) || thread.id !== threadId ||
		!("isResolved" in thread) || thread.isResolved !== true
	) {
		throw new Error("GitHub did not confirm resolution of the requested review thread.");
	}
}

async function approvePullRequest(
	target: PrTarget,
	headOid: string,
	viewerLogin: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<void> {
	if (!OID_RE.test(headOid)) throw new Error("Approval requires the full reviewed commit OID.");
	const { exe, paths } = findTrustedExecutable("gh", cwd);
	const endpoint = `repos/${target.owner}/${target.repo}/pulls/${target.number}/reviews`;
	const res = await runCommand(
		exe,
		["api", "--hostname", target.host, "--method", "POST", endpoint, "-f", "event=APPROVE", "-f", `commit_id=${headOid}`],
		cwd,
		ghBaseEnv(paths, target.host),
		signal,
	);
	if (res.code !== 0) {
		throw new Error(`GitHub approval failed: ${res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`}`);
	}
	const review = JSON.parse(res.stdout);
	if (
		!Number.isSafeInteger(review?.id) || review.id <= 0 || review.state !== "APPROVED"
		|| review.commit_id !== headOid || review.user?.login?.toLowerCase() !== viewerLogin.toLowerCase()
	) {
		throw new Error("GitHub did not confirm your approval of the reviewed commit.");
	}
}

export async function mergePullRequest(
	target: PrTarget,
	expectedHeadOid: string,
	method: MergeMethod,
	cwd: string,
	signal?: AbortSignal,
): Promise<{ sha?: string }> {
	if (!OID_RE.test(expectedHeadOid)) {
		throw new Error(`Refusing to merge: invalid expected head commit OID '${expectedHeadOid}'.`);
	}
	const { exe: ghExe, paths } = findTrustedExecutable("gh", cwd);
	const endpoint = `repos/${target.owner}/${target.repo}/pulls/${target.number}/merge`;
	const res = await runCommand(
		ghExe,
		[
			"api",
			"--hostname", target.host,
			"--method", "PUT",
			endpoint,
			"-f", `sha=${expectedHeadOid}`,
			"-f", `merge_method=${method}`,
		],
		cwd,
		ghBaseEnv(paths, target.host),
		signal,
		60_000,
	);
	if (res.code !== 0) {
		let detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
		try {
			const parsed: unknown = JSON.parse(res.stdout);
			if (typeof parsed === "object" && parsed !== null && "message" in parsed && typeof parsed.message === "string" && parsed.message) {
				detail = parsed.message;
			}
		} catch {}
		throw new Error(`GitHub merge failed: ${detail}`);
	}
	let sha: string | undefined;
	try {
		const parsed: unknown = JSON.parse(res.stdout);
		if (typeof parsed === "object" && parsed !== null && "sha" in parsed && typeof parsed.sha === "string") {
			sha = parsed.sha;
		}
	} catch {}
	return { sha };
}

export async function updatePullRequestBranch(
	target: PrTarget,
	expectedHeadOid: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<{ message?: string }> {
	if (!OID_RE.test(expectedHeadOid)) {
		throw new Error(`Refusing to update branch: invalid expected head commit OID '${expectedHeadOid}'.`);
	}
	const { exe: ghExe, paths } = findTrustedExecutable("gh", cwd);
	const endpoint = `repos/${target.owner}/${target.repo}/pulls/${target.number}/update-branch`;
	const res = await runCommand(
		ghExe,
		[
			"api",
			"--hostname", target.host,
			"--method", "PUT",
			endpoint,
			"-f", `expected_head_sha=${expectedHeadOid}`,
		],
		cwd,
		ghBaseEnv(paths, target.host),
		signal,
		60_000,
	);
	if (res.code !== 0) {
		let detail = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
		try {
			const parsed: unknown = JSON.parse(res.stdout);
			if (typeof parsed === "object" && parsed !== null && "message" in parsed && typeof parsed.message === "string" && parsed.message) {
				detail = parsed.message;
			}
		} catch {}
		throw new Error(`GitHub update-branch failed: ${detail}`);
	}
	let message: string | undefined;
	try {
		const parsed: unknown = JSON.parse(res.stdout);
		if (typeof parsed === "object" && parsed !== null && "message" in parsed && typeof parsed.message === "string") {
			message = parsed.message;
		}
	} catch {}
	return { message };
}

type CheckoutTip = Omit<LocalCheckout, "dirty">;

async function checkoutTip(root: string, source: string, signal?: AbortSignal): Promise<CheckoutTip> {
	const { exe, paths } = findTrustedExecutable("git", root, source);
	const result = await runCommand(
		exe, [...GIT_SAFE_ARGS, "rev-parse", "HEAD", "--symbolic-full-name", "HEAD"], root, gitBaseEnv(paths), signal,
	);
	const [head, ref] = result.stdout.trim().split("\n");
	if (result.code !== 0 || !OID_RE.test(head)) {
		throw new Error(`Cannot determine local Git HEAD: ${result.stderr.trim() || "git rev-parse failed"}`);
	}
	return { root, head, branch: ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : "" };
}

async function ovnfsTip(sessionRoot: string, branch: string, head: string, signal?: AbortSignal) {
	const ovnfs = lookupTrustedExecutable("ovnfs", sessionRoot);
	if (!ovnfs) return;
	const result = await runCommand(ovnfs.exe, ["--json", "ls", "."], sessionRoot, {
		PATH: ovnfs.paths.join(delimiter),
		HOME: process.env.HOME,
		XDG_STATE_HOME: process.env.XDG_STATE_HOME,
		OVNFS_STATE: process.env.OVNFS_STATE,
		OVNFS_MOUNT: process.env.OVNFS_MOUNT,
	}, signal);
	if (result.code !== 0) throw new Error("Cannot list ovnfs checkouts for this repository.");
	const { checkouts } = JSON.parse(result.stdout);
	if (!Array.isArray(checkouts)) throw new Error("Invalid ovnfs checkout list.");

	// Only the exact session Git root can identify its source, not a parent checkout or the first sibling.
	const sources = new Map<string, string>();
	for (const entry of checkouts) {
		if (entry?.git !== true || typeof entry.path !== "string" || !isAbsolute(entry.path)) continue;
		if (typeof entry.source !== "string" || !isAbsolute(entry.source) || !existsSync(join(entry.path, ".git"))) continue;
		const root = realpathSync(entry.path);
		if (sources.has(root) && sources.get(root) !== entry.source) {
			throw new Error("Refusing to push: conflicting ovnfs sources for the same checkout.");
		}
		sources.set(root, entry.source);
	}
	const source = sources.get(sessionRoot) ?? sessionRoot;

	// ovnfs reports changes since creation, not Git cleanliness. Only run status on the selected tree.
	let match: CheckoutTip | undefined;
	for (const [root, owner] of sources) {
		if (root === sessionRoot || owner !== source) continue;
		const tip = await checkoutTip(root, sessionRoot, signal);
		if (tip.branch !== branch || tip.head !== head) continue;
		if (match && match.root !== tip.root) {
			throw new Error(`Refusing to push: multiple ovnfs checkouts match '${branch}' at ${head.slice(0, 7)}.`);
		}
		match = tip;
	}
	return match;
}

export async function inspectLocalCheckout(
	cwd: string,
	signal?: AbortSignal,
	expected?: { branch: string; head: string },
): Promise<LocalCheckout> {
	const sessionRoot = gitRoot(realpathSync(cwd));
	if (!sessionRoot) throw new Error("Not inside a local Git repository.");
	let tip = await checkoutTip(sessionRoot, sessionRoot, signal);
	if (expected?.branch && OID_RE.test(expected.head) && (tip.branch !== expected.branch || tip.head !== expected.head)) {
		const match = await ovnfsTip(sessionRoot, expected.branch, expected.head, signal);
		if (!match) {
			throw new Error(`Refusing to push: neither the session nor an ovnfs checkout matches expected PR branch '${expected.branch}' at ${expected.head.slice(0, 7)}.`);
		}
		tip = match;
	}
	const { exe, paths } = findTrustedExecutable("git", tip.root, sessionRoot);
	const status = await runCommand(
		exe, [...GIT_SAFE_ARGS, "status", "--porcelain=v1", "--untracked-files=normal"], tip.root, gitBaseEnv(paths), signal,
	);
	if (status.code !== 0) throw new Error(`Cannot inspect Git working tree: ${status.stderr.trim() || "git status failed"}`);
	return { ...tip, dirty: status.stdout.length > 0 };
}

export async function pushPrBranch(
	cwd: string,
	expectedBranch: string,
	expectedLocalHead: string,
	expectedRemoteHead: string,
	target: PrTarget,
	signal?: AbortSignal,
	watchCwd = cwd,
): Promise<string> {
	if (!OID_RE.test(expectedLocalHead) || !OID_RE.test(expectedRemoteHead)) {
		throw new Error("Refusing to push: expected full local and remote commit OIDs.");
	}
	const checkout = await inspectLocalCheckout(cwd, signal, { branch: expectedBranch, head: expectedLocalHead });
	if (checkout.dirty) {
		throw new Error("Refusing to push: local working tree has uncommitted changes.");
	}
	if (!expectedBranch || checkout.branch !== expectedBranch) {
		throw new Error(`Refusing to push: checked out on '${checkout.branch || "detached HEAD"}', expected PR branch '${expectedBranch}'.`);
	}
	if (checkout.head !== expectedLocalHead) {
		throw new Error(`Refusing to push: local HEAD (${checkout.head.slice(0, 7)}) changed from expected (${expectedLocalHead.slice(0, 7)}).`);
	}
	if (checkout.head === expectedRemoteHead) {
		throw new Error("Nothing new to push: local HEAD already matches remote PR head.");
	}
	const { exe: gitExe, paths } = findTrustedExecutable("git", cwd, checkout.root);
	const env = gitBaseEnv(paths);

	// Ensure fast-forward over the last observed remote head (never force-push).
	const ancestor = await runCommand(
		gitExe,
		[...GIT_SAFE_ARGS, "merge-base", "--is-ancestor", expectedRemoteHead, checkout.head],
		checkout.root,
		env,
		signal,
	);
	if (ancestor.code !== 0) {
		throw new Error(
			`Refusing to push: remote PR head ${expectedRemoteHead.slice(0, 7)} is not an ancestor of local HEAD ${checkout.head.slice(0, 7)}.`,
		);
	}

	// Determine target remote: configured branch remote, else matching target remote, else origin.
	let remote = "origin";
	const branchRemote = await runCommand(
		gitExe,
		[...GIT_SAFE_ARGS, "config", "--get", `branch.${expectedBranch}.remote`],
		checkout.root,
		env,
		signal,
	);
	if (branchRemote.code === 0 && branchRemote.stdout.trim()) {
		remote = branchRemote.stdout.trim();
	} else {
		const remotes = await runCommand(
			gitExe,
			[...GIT_SAFE_ARGS, "config", "--null", "--get-regexp", "^remote\\..+\\.url$"],
			checkout.root,
			env,
			signal,
		);
		if (remotes.code === 0) {
			for (const entry of remotes.stdout.split("\0")) {
				if (!entry) continue;
				const nl = entry.indexOf("\n");
				const key = nl < 0 ? entry : entry.slice(0, nl);
				const val = nl < 0 ? "" : entry.slice(nl + 1);
				const id = parseRemoteIdentity(val);
				if (id && id.host === target.host && id.name.toLowerCase() === target.name.toLowerCase()) {
					const m = /^remote\.(.+)\.url$/.exec(key);
					if (m?.[1]) {
						remote = m[1];
						break;
					}
				}
			}
		}
	}

	const args = [...GIT_SAFE_ARGS, "remote", "get-url", "--push", "--all", "--", remote];
	const destination = await runCommand(gitExe, args, checkout.root, env, signal);
	const url = destination.stdout.trim();
	if (destination.code !== 0 || !url || url.includes("\n")) {
		throw new Error("Refusing to push: expected a single push destination.");
	}

	// /move changes where we look, not which remote the watch trusted at startup.
	if (cwd !== watchCwd || gitRoot(realpathSync(cwd)) !== checkout.root) {
		const id = parseRemoteIdentity(url);
		if (id?.host !== target.host || id.name.toLowerCase() !== target.name.toLowerCase()) {
			const original = await runCommand(gitExe, args, watchCwd, env, signal);
			if (original.code !== 0 || original.stdout.trim() !== url) {
				throw new Error("Refusing to push: push destination differs from the PR and original session remote.");
			}
		}
	}

	// A remote advance between polls can still be an ancestor of the verified tip.
	const ref = `refs/heads/${expectedBranch}`;
	const advertised = await runCommand(gitExe, [...GIT_SAFE_ARGS, "ls-remote", "--refs", "--", url, ref], checkout.root, env, signal);
	if (advertised.code !== 0) throw new Error("Refusing to push: cannot verify the remote PR head.");
	if (advertised.stdout.trim() !== `${expectedRemoteHead}\t${ref}`) {
		throw new Error("Refusing to push: remote PR head moved since this wave was evaluated.");
	}
	const push = await runCommand(
		gitExe,
		["--no-optional-locks", "push", "--", remote, `${checkout.head}:${ref}`],
		checkout.root,
		env,
		signal,
		60_000,
	);
	if (push.code !== 0) {
		throw new Error(`git push failed: ${push.stderr.trim() || push.stdout.trim() || `exit ${push.code}`}`);
	}
	return checkout.head;
}

export function createGitHubClient(watchCwd?: string): GitHubClient {
	return {
		resolveTarget: parsePrSelector,
		fetchSnapshot: fetchPrSnapshot,
		replyToThread: replyToReviewThread,
		replyToConversation: replyToPrConversation,
		resolveThread: resolveReviewThread,
		approvePullRequest,
		mergePullRequest,
		updateBranch: updatePullRequestBranch,
		inspectCheckout: inspectLocalCheckout,
		pushBranch: (cwd, branch, localHead, remoteHead, target, signal) =>
			pushPrBranch(cwd, branch, localHead, remoteHead, target, signal, watchCwd),
	};
}
