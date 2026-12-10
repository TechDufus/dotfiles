import { spawn } from "node:child_process";
import { copyFile, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { findOnPath, gitRoot, searchPath } from "./executables";

export type CouncilTarget =
  | { kind: "working"; repo?: string }
  | { kind: "branch"; branch: string; base: string; repo?: string }
  | { kind: "pr"; pr: string }
  | { kind: "topic"; repo?: string };

export type ResolvedTarget = {
  repo: string; base?: string; head: string; label: string; git: string; roots: [string, ...string[]];
  discussion?: string;
};

type RunGit<T = string> = (
  cwd: string, args: string[], error: string, env?: NodeJS.ProcessEnv, acceptMissing?: boolean, input?: Buffer,
) => Promise<T>;

function run(
  exe: string, cwd: string, args: string[], env: NodeJS.ProcessEnv, error: string,
  signal?: AbortSignal, { acceptMissing = false, input, stdout }: { acceptMissing?: boolean; input?: Buffer; stdout?: number } = {},
): Promise<Buffer> {
  signal?.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  const child = spawn(exe, args, { cwd, env, detached: true, stdio: [input ? "pipe" : "ignore", stdout ?? "pipe", "ignore"] });
  const chunks: Buffer[] = [];
  const abort = () => {
    if (child.pid === undefined) return;
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
  };
  signal?.addEventListener("abort", abort, { once: true });
  child.stdout?.on("data", (data: Buffer) => chunks.push(data));
  let failed = false;
  child.once("error", () => { failed = true; });
  child.stdin?.on("error", () => { failed = true; });
  child.stdin?.end(input);
  child.once("close", (code) => {
    signal?.removeEventListener("abort", abort);
    if (signal?.aborted) reject(signal.reason);
    else if ((code === 0 && !failed) || (code === 1 && acceptMissing)) resolve(Buffer.concat(chunks));
    else reject(new Error(error));
  });
  return promise;
}

const gitOptions = [
  "--no-optional-locks", "--no-replace-objects",
  "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.attributesFile=/dev/null",
  "-c", "gc.auto=0", "-c", "maintenance.auto=false",
];
const treeConfig = /^core\.(autocrlf|checkstat|eol|filemode|ignorecase|symlinks|trustctime)$/;
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const githubOid = /^[0-9a-f]{40}$/;
const githubRepo = /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i;
const number = /^[1-9]\d*$/;

function ghIdentity(value: string): string | undefined {
  const scp = /^git@github\.com:(.+)$/i.exec(value);
  let path = scp?.[1];
  if (!path) {
    try {
      const url = new URL(value);
      const canonical = url.hostname === "github.com" && (!url.port || url.protocol === "ssh:" && url.port === "22");
      const sshAlias = url.hostname === "ssh.github.com" && url.protocol === "ssh:" && url.port === "443";
      if (!canonical && !sshAlias) return;
      if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol)) return;
      path = url.pathname.slice(1);
    } catch { return; }
  }
  const name = path.replace(/\/$/, "").replace(/\.git$/i, "");
  return isGithubRepo(name) ? name : undefined;
}

function isGithubRepo(value: unknown): value is string {
  return typeof value === "string" && githubRepo.test(value) && !/\/\.{1,2}$/.test(value);
}

function configRecords(text: string): Map<string, string> {
  const records = new Map<string, string>();
  for (const entry of text.split("\0")) {
    if (!entry) continue;
    const split = entry.indexOf("\n");
    // A boolean key without an explicit value is true. For remotes, only the
    // first URL is a fetch URL, so preserve the first value below.
    const key = split < 0 ? entry : entry.slice(0, split);
    if (key.startsWith("remote.") && records.has(key)) continue;
    records.set(key, split < 0 ? "true" : entry.slice(split + 1));
  }
  return records;
}

type PullSelector = { name: string; id: string; host: string };

async function prSelector(raw: string, root: string | undefined, git: RunGit): Promise<PullSelector> {
  let path: string;
  let host = "github.com";
  if (raw.startsWith("pr://")) {
    path = raw.slice("pr://".length);
  } else {
    let url: URL;
    try { url = new URL(raw); } catch { throw new Error("Expected a GitHub pull request URL or pr:// selector"); }
    const match = /^\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)(?:\/(?:files|commits|checks))?\/?$/.exec(url.pathname);
    if (url.protocol !== "https:" || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$/.test(url.hostname) ||
        url.port || url.username || url.password || !match) {
      throw new Error("Expected a GitHub pull request URL or pr:// selector");
    }
    host = url.hostname;
    path = `${match[1]}/${match[2]}`;
  }
  let name = path.slice(0, path.lastIndexOf("/"));
  const id = path.slice(path.lastIndexOf("/") + 1);
  if (!number.test(id) || !Number.isSafeInteger(Number(id))) throw new Error("Invalid pull request number");
  if (path === id) {
    if (!root) throw new Error("A local GitHub repository is required for pr://N; specify pr://owner/repo/N instead");
    const urls = configRecords(await git(root, ["config", "--null", "--get-regexp", "^remote\\..+\\.url$"],
      "Cannot read the local repository's GitHub remotes", {}, true));
    const origin = ghIdentity(urls.get("remote.origin.url") ?? "");
    const names = new Map<string, string>();
    for (const url of urls.values()) {
      const identity = ghIdentity(url);
      if (identity) names.set(identity.toLowerCase(), identity);
    }
    name = origin ?? (names.size === 1 ? names.values().next().value! : "");
    if (!name) throw new Error("No unambiguous local GitHub repository matches pr://N; specify pr://owner/repo/N instead");
  }
  if (!isGithubRepo(name)) throw new Error("Invalid GitHub repository in pull request selector");
  return { name, id, host };
}

async function commit(git: RunGit, root: string, rev: string, error: string): Promise<string> {
  const oid = (await git(root, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`], error)).trim();
  if (!objectId.test(oid)) throw new Error(error);
  return oid;
}

async function mergeBase(git: RunGit, repo: string, base: string, head: string): Promise<string> {
  const error = "Cannot find a merge base for the selected council comparison";
  const oid = (await git(repo, ["merge-base", base, head], error)).trim();
  if (!objectId.test(oid)) throw new Error(error);
  return oid;
}

async function gitPath(git: RunGit, repo: string, args: string[]): Promise<string> {
  return (await git(repo, ["rev-parse", "--path-format=absolute", ...args], "Cannot locate local Git metadata")).replace(/\n$/, "");
}

async function copyMetadata(from: string, to: string, optional = false): Promise<void> {
  try { await copyFile(from, to); }
  catch (error) {
    if (!optional || (error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error("Cannot copy local Git metadata for council review");
    }
  }
}

async function snapshotCommit(git: RunGit, repo: string, tree: string, note: string, env: NodeJS.ProcessEnv, parent?: string) {
  const error = "Cannot commit the tracked working snapshot";
  const oid = (await git(repo, [
    "-c", "user.name=OMP Council", "-c", "user.email=council@localhost",
    "commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", note,
  ], error, env)).trim();
  if (!objectId.test(oid)) throw new Error(error);
  return oid;
}

async function workingHead(
  git: RunGit, gitBytes: RunGit<Buffer>, root: string, repo: string, base: string, alternate: NodeJS.ProcessEnv,
): Promise<string> {
  const [index, shared, config] = await Promise.all([
    gitPath(git, root, ["--git-path", "index"]),
    gitPath(git, root, ["--shared-index-path"]),
    git(root, ["config", "--null", "--get-regexp", treeConfig.source], "Cannot read local Git tree settings", {}, true),
  ]);
  const gitDir = join(repo, ".git");
  const snapshot = join(gitDir, "source-index");
  // Use Git's actual index semantics (staged deletions, intent to add,
  // assume-unchanged, sparse entries). Never write an index or object to the
  // source; its worktree is only the input to this private Git invocation.
  await copyMetadata(index, snapshot, true);
  if (shared) await copyMetadata(resolve(root, shared), join(gitDir, basename(shared)));
  const settings: string[] = [];
  for (const [key, value] of configRecords(config)) {
    const accepted = key === "core.eol" ? /^(lf|crlf|native)$/i
      : key === "core.checkstat" ? /^(default|minimal)$/i
      : key === "core.autocrlf" ? /^(true|false|yes|no|on|off|input|[0-9]*)$/i
      : /^(true|false|yes|no|on|off|[0-9]*)$/i;
    if (!accepted.test(value)) throw new Error("Unsupported local Git tree setting");
    settings.push("-c", `${key}=${value}`);
  }
  const env = { ...alternate, GIT_INDEX_FILE: snapshot };
  try {
    const args = [`--git-dir=${gitDir}`, `--work-tree=${root}`, "-c", "core.splitIndex=false", ...settings];
    const error = "Cannot freeze the tracked working tree";
    // A raw index/worktree comparison only stats affected paths. Unlike
    // `git add -u`, this explicitly avoids entering dirty submodules.
    const changes = await gitBytes(root, [
      ...args, "diff-files", "--raw", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", "-z",
    ], error, env);
    const removed: Buffer[] = [], modified: Buffer[] = [];
    for (let i = 0; i < changes.length; ) {
      const headerEnd = changes.indexOf(0, i);
      const pathEnd = changes.indexOf(0, headerEnd + 1);
      if (changes[i] !== 58 || headerEnd < i + 15 || pathEnd <= headerEnd + 1) throw new Error(error);
      // Raw format: :<old mode> <new mode> <old oid> <new oid> <status>\0<path>\0.
      // Keep the path as bytes; Git paths need not be UTF-8.
      const group = changes.toString("ascii", i + 8, i + 14) === "000000" ? removed : modified;
      group.push(changes.subarray(headerEnd + 1, pathEnd + 1));
      i = pathEnd + 1;
    }
    // Force-remove paths whose parent turned into a symlink without asking
    // update-index to try to resolve those paths in the source worktree.
    if (removed.length) {
      await git(root, [...args, "update-index", "--force-remove", "-z", "--stdin"], error, env, false, Buffer.concat(removed));
    }
    if (modified.length) {
      await git(root, [...args, "update-index", "--add", "--remove", "--replace", "-z", "--stdin"], error, env, false, Buffer.concat(modified));
    }
    const tree = (await git(repo, ["write-tree"], "Cannot freeze the tracked index", env)).trim();
    const baseTree = (await git(repo, ["rev-parse", `${base}^{tree}`], "Cannot read the comparison tree", alternate)).trim();
    if (tree === baseTree) return base;
    return await snapshotCommit(git, repo, tree, "Freeze council working tree", alternate, base);
  } finally {
    await rm(snapshot, { force: true });
    if (shared) await rm(join(gitDir, basename(shared)), { force: true });
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function pullRequest(
  git: RunGit, listed: PullSelector, repo: string, paths: string[], roots: ResolvedTarget["roots"],
  env: NodeJS.ProcessEnv, signal?: AbortSignal,
): Promise<Pick<ResolvedTarget, "base" | "head" | "label" | "discussion">> {
  const gh = findOnPath("gh", paths, ...roots);
  if (!gh) throw new Error("GitHub CLI is required for a pull request council review");
  const auth: NodeJS.ProcessEnv = {
    GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
    GH_CONFIG_DIR: process.env.GH_CONFIG_DIR,
  };
  const { host } = listed;
  if (host === "github.com") {
    auth.GH_TOKEN = process.env.GH_TOKEN;
    auth.GITHUB_TOKEN = process.env.GITHUB_TOKEN;
  } else {
    // gh config falls back to global settings, so a matching global key does
    // not establish that an untrusted URL refers to a configured host.
    const hostError = "A PR URL must point to GitHub or a configured GitHub Enterprise host";
    const [user, globalUser] = await Promise.all([
      run(gh, repo, ["config", "get", "user", "--host", host], { ...env, ...auth }, hostError, signal, { acceptMissing: true }),
      run(gh, repo, ["config", "get", "user"], { ...env, ...auth }, hostError, signal, { acceptMissing: true }),
    ]);
    if (!user.toString().trim() || user.equals(globalUser)) throw new Error(hostError);
  }
  const error = "Cannot verify the selected GitHub pull request metadata";
  const ghEnv = { ...env, ...auth };
  const api = (endpoint: string, query: string, action: string, stdout?: number) =>
    run(gh, repo, ["api", "--hostname", host, "--method", "GET", endpoint, "--jq", query, ...(stdout === undefined ? [] : ["--paginate"])],
      ghEnv, action, signal, { stdout });
  const pr = `repos/${listed.name}/pulls/${listed.id}`;
  const raw = await api(pr, "{number, title, body, author: .user.login, base: {repo: {full_name: .base.repo.full_name}, sha: .base.sha}, head: {sha: .head.sha}}", error);
  let metadata: { number?: unknown; title?: string; body?: string | null; author?: string | null; base?: { repo?: { full_name?: unknown }; sha?: unknown }; head?: { sha?: unknown } };
  try { metadata = JSON.parse(raw.toString()); } catch { throw new Error(error); }
  const name = metadata?.base?.repo?.full_name;
  const baseTip = metadata?.base?.sha;
  const headTip = metadata?.head?.sha;
  if (metadata?.number !== Number(listed.id) || !isGithubRepo(name) || name.toLowerCase() !== listed.name.toLowerCase() ||
      typeof baseTip !== "string" || !githubOid.test(baseTip) ||
      typeof headTip !== "string" || !githubOid.test(headTip)) throw new Error(error);
  const headRef = `refs/pull/${listed.id}/head`;
  const comparisonError = "Cannot verify the merge base of the pinned GitHub pull request";
  const comparison = await api(`repos/${name}/compare/${baseTip}...${headTip}?per_page=1`,
    "{base: .base_commit.sha, merge: .merge_base_commit.sha}", comparisonError);
  let pinned: { base?: unknown; merge?: unknown };
  try { pinned = JSON.parse(comparison.toString()); } catch { throw new Error(comparisonError); }
  const merge = pinned?.merge;
  if (pinned?.base !== baseTip || typeof merge !== "string" || !githubOid.test(merge)) throw new Error(comparisonError);
  // The target branch may advance independently. Only the PR head and its
  // immutable merge base belong in the review, including for fork PRs.
  const localHead = "refs/council/head";
  const localMerge = "refs/council/comparison";
  const fetchError = "Cannot fetch the selected pull request refs from the verified GitHub repository";
  await git(repo, [
    "-c", "credential.helper=", "-c", `credential.https://${host}.helper=!${shellQuote(gh)} auth git-credential`,
    "-c", "http.followRedirects=false", "fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules",
    "--no-auto-maintenance", "--depth=1", `https://${host}/${name}.git`,
    `${headRef}:${localHead}`, `${merge}:${localMerge}`,
  ], fetchError, { ...auth, GIT_ALLOW_PROTOCOL: "https" });
  const fetched = await commit(git, repo, localHead, fetchError);
  if (fetched !== headTip) {
    throw new Error(`PR #${listed.id} head changed during capture: expected ${headTip}, fetched ${fetched}. Run the review again for the new head.`);
  }
  if (await commit(git, repo, localMerge, comparisonError) !== merge) throw new Error(comparisonError);
  // Keep paginated discussion outside the tracked tree. One JSON record per
  // line preserves authorship, replies and outdated locations without loading
  // a large conversation into every reviewer's initial prompt.
  const discussion = join(repo, ".git", "pr-discussion.jsonl");
  const file = await open(discussion, "ax", 0o600);
  try {
    await file.writeFile(JSON.stringify({ kind: "PR", title: metadata.title, author: metadata.author, body: metadata.body }) + "\n");
    for (const [endpoint, kind, fields] of [
      [`repos/${name}/issues/${listed.id}/comments`, "conversation comment", "created_at"],
      [`${pr}/reviews`, "review", "state, submitted_at, commit_id"],
      [`${pr}/comments`, "inline comment", "path, line, original_line, side, start_line, commit_id, original_commit_id, in_reply_to_id, created_at"],
    ]) {
      await api(`${endpoint}?per_page=100`, `.[] | {kind: "${kind}", id, author: .user.login, body, ${fields}} | @json`,
        `Cannot read ${kind} history for ${name}#${listed.id}. No review was dispatched.`, file.fd);
    }
  } finally {
    await file.close();
  }
  return { base: merge, head: headTip, discussion, label: `${host === "github.com" ? "" : `${host}/`}${name}#${listed.id}` };
}

export async function resolveTarget(
  cwd: string, target: CouncilTarget, tempRoot: string, signal?: AbortSignal,
): Promise<ResolvedTarget> {
  signal?.throwIfAborted();
  const [session, requested, launch] = await Promise.all([
    realpath(cwd),
    realpath(resolve(cwd, target.kind === "pr" ? "." : target.repo ?? ".")),
    realpath(process.cwd()),
  ]).catch(() => {
    throw new Error("Cannot locate the requested council repository directory");
  });
  const root = gitRoot(requested);
  if (target.kind !== "pr" && !root) throw new Error("Council needs a local Git worktree for this target");
  const pathRoot = root ?? requested;
  const others = new Set([gitRoot(session) ?? session, gitRoot(launch) ?? launch]);
  others.delete(pathRoot);
  const roots: ResolvedTarget["roots"] = [pathRoot, ...others];
  const paths = searchPath(...roots);
  const gitPathname = findOnPath("git", paths, ...roots);
  if (!gitPathname) throw new Error("Cannot locate a trusted Git executable for council review");
  const executable = await realpath(gitPathname);
  const env: NodeJS.ProcessEnv = {
    PATH: [dirname(executable), ...paths].join(delimiter), HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", LC_ALL: "C",
  };
  const gitBytes: RunGit<Buffer> = (dir, args, error, extra, acceptMissing, input) =>
    run(executable, dir, [...gitOptions, ...args], { ...env, ...extra }, error, signal, { acceptMissing, input });
  const git: RunGit = async (...args) => (await gitBytes(...args)).toString();
  const listed = target.kind === "pr" ? await prSelector(target.pr, root, git) : undefined;
  const objectFormat = listed ? "sha1" : (await git(root!, ["rev-parse", "--show-object-format"],
    "Cannot determine the local Git object format")).trim();
  if (objectFormat !== "sha1" && objectFormat !== "sha256") throw new Error("Unsupported Git object format");
  const privateRoot = await realpath(tempRoot);
  if (root) {
    const rel = relative(root, privateRoot);
    if (rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))) {
      throw new Error("The private council repository must be outside the source worktree");
    }
  }
  const repo = await mkdtemp(join(privateRoot, "repo-"));
  await git(repo, ["init", "--quiet", "--template=", `--object-format=${objectFormat}`], "Cannot initialize a private council repository");
  if (listed) {
    const result = await pullRequest(git, listed, repo, paths, roots, env, signal);
    await git(repo, ["update-ref", "--no-deref", "HEAD", result.head], "Cannot pin the private council repository HEAD");
    return { repo, git: executable, roots, ...result };
  }

  const source = root!;
  const objects = await gitPath(git, source, ["--git-path", "objects"]);
  // Alternate objects are read-only inputs during construction, not persistent
  // repository configuration. Materialize the bounded comparison below.
  const alternate = { GIT_ALTERNATE_OBJECT_DIRECTORIES: `"${objects.replace(/["\\]/g, "\\$&")}"` };
  let base: string | undefined;
  let head: string;
  let label: string;
  if (target.kind === "branch") {
    const ref = target.branch.startsWith("refs/heads/") ? target.branch : `refs/heads/${target.branch}`;
    const branchError = "The selected council branch is not a local branch";
    await git(source, ["check-ref-format", ref], branchError);
    const [rawTip, comparison] = await Promise.all([
      git(source, ["show-ref", "--verify", "--hash", "--", ref], branchError),
      commit(git, source, target.base, "Cannot resolve the specified council comparison base"),
    ]);
    const tip = rawTip.trim();
    if (!objectId.test(tip) || await commit(git, source, tip, branchError) !== tip) throw new Error(branchError);
    base = await mergeBase(git, source, comparison, tip);
    head = tip;
    label = `${target.branch} against ${target.base}`;
  } else {
    const headError = "Cannot resolve HEAD for the tracked council comparison";
    const refs = await git(source, ["show-ref", "--head", "HEAD"], headError, {}, true);
    const tip = /^([0-9a-f]+) HEAD$/m.exec(refs)?.[1];
    let pinnedHead: string;
    if (tip) {
      pinnedHead = await commit(git, source, tip, headError);
    } else {
      await git(source, ["symbolic-ref", "--quiet", "HEAD"], headError);
      const empty = (await git(repo, ["mktree"], "Cannot create the empty comparison tree")).trim();
      pinnedHead = await snapshotCommit(git, repo, empty, "Empty council comparison", {});
    }
    if (target.kind === "topic") {
      head = pinnedHead;
      label = "Topic";
    } else {
      base = pinnedHead;
      head = await workingHead(git, gitBytes, source, repo, base, alternate);
      label = "Working tree";
    }
  }
  await git(repo, ["update-ref", "--no-deref", "HEAD", head], "Cannot pin the private council repository HEAD", alternate);
  // A local review only needs these exact commits and their trees. Git's
  // shallow boundary retains those IDs without scanning or packing unrelated
  // history. Preserve the working snapshot's synthetic parent relationship.
  if (base !== undefined) {
    await git(repo, ["update-ref", "refs/council/base", base], "Cannot pin the private council comparison base", alternate);
  }
  const shallow = base !== undefined
    ? `${base}\n${target.kind === "branch" && head !== base ? `${head}\n` : ""}`
    : `${head}\n`;
  await writeFile(join(repo, ".git", "shallow"), shallow, { mode: 0o600 });
  await git(repo, ["repack", "-a", "-d"], "Cannot make the private council repository independent of the source", alternate);
  return { repo, ...(base !== undefined ? { base } : {}), head, label, git: executable, roots };
}
