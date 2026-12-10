#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
test_root="$(mktemp -d "${TMPDIR:-/tmp}/omp-council-targets.XXXXXX")"
trap 'rm -rf "$test_root"' EXIT

bun - "$repo_root/modules/omp/skills/council" "$test_root" "$(command -v git)" <<'TS'
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [, , moduleDir, temp, realGit] = process.argv;
const root = await realpath(temp);
const { resolveTarget } = await import(pathToFileURL(join(moduleDir, "target.ts")).href);
const { capturePacket } = await import(pathToFileURL(join(moduleDir, "packet.ts")).href);
const home = join(root, "home");
const snapshots = join(root, "snapshots");
const bin = join(root, "fixture-bin");
const remote = join(root, "remote.git");
await Promise.all([mkdir(home), mkdir(snapshots), mkdir(bin)]);
const env = {
  HOME: home, XDG_CONFIG_HOME: home, PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Council fixture", GIT_AUTHOR_EMAIL: "fixture@localhost",
  GIT_COMMITTER_NAME: "Council fixture", GIT_COMMITTER_EMAIL: "fixture@localhost",
};
const git = (cwd: string, ...args: string[]) => execFileSync(realGit, args, { cwd, env, encoding: "utf8" }).trimEnd();
const put = (dir: string, name: string, text: string) => writeFile(join(dir, name), text + "\n");
async function repo(name: string) {
  const dir = join(root, name);
  await mkdir(dir);
  git(dir, "init", "-q", "--initial-branch=main");
  return dir;
}
async function commitFile(dir: string, name: string, value: string) {
  await put(dir, name, value);
  git(dir, "add", "--", name);
  git(dir, "commit", "-qm", `change ${name}`);
  return git(dir, "rev-parse", "HEAD");
}
async function seed(target: { repo: string; head: string }) {
  assert.equal(git(target.repo, "rev-parse", "--is-bare-repository"), "false");
  assert.equal(git(target.repo, "rev-parse", "HEAD"), target.head);
  assert.deepEqual(await readdir(target.repo), [".git"], "untrusted tracked files must not be checked out in the seed");
  assert.ok(target.repo.startsWith(snapshots + "/"));
}

// The shell fixture translates only the canonical, permitted fetch URLs to
// a disposable bare server. Git still performs real ref/object negotiation.
await put(root, "git-path", resolve(realGit));
await put(bin, "git", `#!/bin/bash
set -eu
fixture="\${BASH_SOURCE[0]%/*}/.."
read -r git < "$fixture/git-path"
args=() fetch=0 local_remote=0
for arg; do
  case "$arg" in
    fetch) fetch=1 ;;
    push|send-pack) exit 91 ;;
    https://github.com/upstream/project.git|https://github.corp.example/upstream/project.git)
      arg="file://$fixture/remote.git"; local_remote=1 ;;
    http://*|https://*) exit 92 ;;
  esac
  args+=("$arg")
done
if (( local_remote )); then
  (( fetch )) || exit 93
  export GIT_ALLOW_PROTOCOL=file
fi
exec "$git" "\${args[@]}"`);
await put(bin, "gh", `#!/bin/bash
set -eu
fixture="\${BASH_SOURCE[0]%/*}/.."
case "\${1-}:\${2-}:\${3-}:\${4-}:\${5-}:\${6-}" in
  config:get:user:--host:github.corp.example:) printf 'fixture-user\\n'; exit ;;
  config:get:user:::) exit 1 ;;
  api:--hostname:github.com:--method:GET:repos/upstream/project/pulls/42) ;;
  api:--hostname:github.com:--method:GET:repos/upstream/project/pulls/43) ;;
  api:--hostname:github.corp.example:--method:GET:repos/upstream/project/pulls/42) ;;
  api:--hostname:github.com:--method:GET:repos/upstream/project/compare/*|api:--hostname:github.corp.example:--method:GET:repos/upstream/project/compare/*)
    range=\${6##*/}
    read -r merge < "$fixture/merge-base"
    printf '{"base":"%s","merge":"%s"}\\n' "\${range%%...*}" "$merge"
    exit ;;
  api:--hostname:*:--method:GET:repos/upstream/project/issues/42/comments\\?per_page=100) feed=conversation ;;
  api:--hostname:*:--method:GET:repos/upstream/project/pulls/42/reviews\\?per_page=100) feed=reviews ;;
  api:--hostname:*:--method:GET:repos/upstream/project/pulls/42/comments\\?per_page=100) feed=inline ;;
  *) printf 'fixture internal diagnostic\\n' >&2; exit 94 ;;
esac
git rev-parse --is-inside-work-tree >/dev/null
if [[ -n \${feed:-} ]]; then
  jq -cr "$8" "$fixture/$feed-1.json"
  if [[ " $* " == *" --paginate "* && -e "$fixture/$feed-2.json" ]]; then jq -cr "$8" "$fixture/$feed-2.json"; fi
else
  exec jq -c "$8" "$fixture/pr.json"
fi`);
await Promise.all([chmod(join(bin, "git"), 0o700), chmod(join(bin, "gh"), 0o700)]);
Object.assign(process.env, {
  HOME: home, XDG_CONFIG_HOME: home, GH_CONFIG_DIR: home,
  PATH: `${bin}${delimiter}${process.env.PATH}`,
});

const source = await repo("source");
const sub = await repo("submodule");
const subTip = await commitFile(sub, "module", "committed module line");
await mkdir(join(source, "nested"));
await put(source, "nested/note", "tracked nested line");
await put(source, "mixed", "base version");
await put(source, "gone", "base deletion");
await put(source, "filtered", "base filter input");
await put(source, "conflict", "original conflict file");
await put(source, ".gitattributes", "filtered filter=fixture");
await put(source, ".gitignore", "*.ignored");
await symlink("mixed", join(source, "link"));
git(source, "add", ".");
git(source, "update-index", "--add", "--cacheinfo", `160000,${subTip},submodule`);
git(source, "commit", "-qm", "working fixture base");
const workingBase = git(source, "rev-parse", "HEAD");
const linked = join(root, "linked worktree");
git(source, "worktree", "add", "-qb", "linked-branch", linked);
await put(linked, "mixed", "staged middle version");
await put(linked, "first", "staged new file");
git(linked, "add", "mixed", "first");
git(linked, "rm", "-q", "gone");
const stages = ["HEAD:conflict", ":mixed", ":first"].map((entry, i) =>
  `100644 ${git(linked, "rev-parse", entry)} ${i + 1}\tconflict`);
git(linked, "rm", "-q", "--cached", "conflict");
execFileSync(realGit, ["update-index", "--index-info"], { cwd: linked, env, input: stages.join("\n") + "\n" });
const conflict = "<<<<<<< ours\nlocal lines\n=======\nother lines\n>>>>>>> theirs";
await put(linked, "conflict", conflict);
git(linked, "update-index", "--split-index");
await put(linked, "mixed", "unstaged final version");
await put(linked, "first", "unstaged on staged addition");
await put(linked, "gone", "recreated untracked deletion");
await put(linked, "unknown", "untracked content");
await put(linked, "secret.ignored", "ignored content");
await put(linked, "filtered", "raw working contents");
await mkdir(join(linked, "submodule"), { recursive: true });
await put(linked, "submodule/.git", `gitdir: ${join(sub, ".git")}`);
await put(linked, "submodule/module", "dirty submodule file");
// A dirty-status traversal would fail, but the gitlink's HEAD is valid.
await put(sub, ".git/index", "not a usable submodule index");
await rm(join(linked, "nested"), { recursive: true });
const outside = join(root, "outside");
await mkdir(outside);
await put(outside, "note", "outside traversal must not be read");
await symlink(outside, join(linked, "nested"));
await rm(join(linked, "link"));
await symlink(join(outside, "note"), join(linked, "link"));
const filterMarker = join(root, "filter-ran");
const originalBin = join(source, "untrusted-tools");
const aliasBin = join(root, "shadow-path");
await Promise.all([mkdir(originalBin), mkdir(aliasBin)]);
await put(originalBin, "git", "#!/bin/sh\nexit 95");
await chmod(join(originalBin, "git"), 0o700);
await symlink(join(originalBin, "git"), join(aliasBin, "git"));
const fixturePath = process.env.PATH;
process.env.PATH = [aliasBin, originalBin, fixturePath].join(delimiter);
git(source, "config", "filter.fixture.clean", `touch '${filterMarker}'; cat`);
git(source, "config", "filter.fixture.required", "true");
const index = git(linked, "rev-parse", "--path-format=absolute", "--git-path", "index");
const beforeIndex = await readFile(index);
const beforeRefs = git(source, "show-ref");
Object.assign(process.env, { GIT_DIR: join(remote, "nonsense"), GIT_INDEX_FILE: filterMarker, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.bare", GIT_CONFIG_VALUE_0: "true" });
const working = await resolveTarget(source, { kind: "working", repo: "../linked worktree" }, snapshots);
process.env.PATH = fixturePath;
assert.deepEqual(await readFile(index), beforeIndex, "working resolution must not refresh or write the user's index");
assert.equal(git(source, "show-ref"), beforeRefs);
assert.equal(working.base, workingBase);
await seed(working);
assert.equal(git(working.repo, "diff", "--name-status", working.base, working.head),
  ["M\tconflict", "M\tfiltered", "A\tfirst", "D\tgone", "M\tlink", "M\tmixed", "D\tnested/note"].join("\n"));
assert.equal(git(working.repo, "show", `${working.head}:mixed`), "unstaged final version");
assert.equal(git(working.repo, "show", `${working.head}:first`), "unstaged on staged addition");
assert.equal(git(working.repo, "show", `${working.head}:filtered`), "raw working contents");
assert.equal(git(working.repo, "show", `${working.head}:conflict`), conflict);
assert.equal(git(working.repo, "show", `${working.head}:link`), join(outside, "note"));
assert.ok(!(await readdir(root)).includes("filter-ran"), "source clean filters must not execute");

const unborn = await repo("unborn");
await put(unborn, "first", "initial staged content");
git(unborn, "add", "first");
await put(unborn, "other", "never staged");
const initial = await resolveTarget(unborn, { kind: "working" }, snapshots);
assert.equal(git(initial.repo, "ls-tree", initial.base), "");
assert.equal(git(initial.repo, "ls-tree", "--name-only", initial.head), "first");
const unbornTopic = await resolveTarget(unborn, { kind: "topic" }, snapshots);
assert.equal(unbornTopic.base, undefined);
assert.equal(git(unbornTopic.repo, "ls-tree", unbornTopic.head), "");

// Topic target pins HEAD shallowly without parent history or dirty worktree edits.
const topic = await resolveTarget(source, { kind: "topic" }, snapshots);
await seed(topic);
assert.equal(topic.base, undefined);
assert.equal(topic.label, "Topic");
assert.equal(topic.head, workingBase);
assert.equal(git(topic.repo, "rev-list", "--count", topic.head), "1");
assert.equal(git(topic.repo, "show", `${topic.head}:mixed`), "base version");
const topicPacket = await capturePacket(topic, [{ path: "mixed", start: 1, end: 1 }], "Evaluate architecture");
assert.ok(topicPacket.startsWith("Evaluate architecture\n"));
assert.match(topicPacket, /Council target: Topic\nHead: /);
assert.match(topicPacket, /Context "mixed":1-1 \(head\):\nbase version/);
assert.doesNotMatch(topicPacket, /Tracked Git diff|input=patch/);
const topicSourcePacket = await capturePacket(topic, [], "Evaluate architecture", undefined, undefined, true);
assert.match(topicSourcePacket, /council source reader/);
assert.doesNotMatch(topicSourcePacket, /input=patch/);
await assert.rejects(resolveTarget(snapshots, { kind: "topic" }, snapshots), /local Git worktree/);

// The explicit branch and its merge base, not HEAD, the base tip, or local changes.
git(source, "switch", "-qc", "feature");
const feature = await commitFile(source, "branch-only", "selected branch content");
git(source, "switch", "-q", "main");
await commitFile(source, "base-only", "advanced base content");
await put(source, "mixed", "unrelated dirty caller content");
git(source, "update-ref", "refs/remotes/origin/feature", feature);
git(source, "update-ref", "refs/tags/refs/heads/origin/feature", feature);
const branch = await resolveTarget(source, { kind: "branch", branch: "feature", base: "main" }, snapshots);
await seed(branch);
assert.equal(branch.base, workingBase);
assert.equal(branch.head, feature);
assert.equal(git(branch.repo, "diff", "--name-only", branch.base, branch.head), "branch-only");
await assert.rejects(resolveTarget(source, { kind: "branch", branch: "origin/feature", base: "main" }, snapshots), /not a local branch/);
await assert.rejects(resolveTarget(source, { kind: "branch", branch: "feature", base: "nonexistent" }, snapshots), /comparison base/);

// An unrelated caller has both a dirty tree and a same-number local ref. The
// fork head is discoverable in the upstream server's PR ref, not the caller.
const upstream = await repo("upstream");
const older = await commitFile(upstream, "old.txt", "outside the shallow review");
git(upstream, "rm", "-q", "old.txt");
const forkPoint = await commitFile(upstream, "pr.txt", "before PR");
git(upstream, "switch", "-qc", "fork-tip");
const forkTip = await commitFile(upstream, "pr.txt", "pinned fork excerpt");
git(upstream, "switch", "-q", "main");
const baseTip = await commitFile(upstream, "advanced", "base advance outside PR");
await mkdir(remote);
git(remote, "init", "-q", "--bare");
git(remote, "config", "uploadpack.allowReachableSHA1InWant", "true");
git(remote, "fetch", "-q", upstream, "refs/heads/main:refs/heads/main", "refs/heads/fork-tip:refs/pull/42/head");
git(source, "update-ref", "refs/pull/42/head", workingBase);
git(source, "remote", "add", "origin", "git@github.com:caller/unrelated.git");
git(source, "switch", "-qc", "in-progress");
await put(source, "wip", "index-only work");
git(source, "add", "--", "wip");
await put(source, "wip", "unstaged work");
await put(source, "scratch", "untracked work");
const sourceIndex = git(source, "rev-parse", "--path-format=absolute", "--git-path", "index");
const indexBeforePr = await readFile(sourceIndex);
const pr = {
  number: 42,
  title: "Repair missing evidence", body: "The PR author explains the change.", user: { login: "author" },
  base: { repo: { full_name: "upstream/project" }, ref: "main", sha: baseTip },
  head: { repo: { full_name: "fork-author/project" }, sha: forkTip },
};
const setMetadata = (data: object) => put(root, "pr.json", JSON.stringify(data));
// Metadata predates an unrelated advance of main on the Git server.
await setMetadata({ ...pr, base: { ...pr.base, sha: forkPoint } });
const item = { id: 12, user: { login: "reviewer" }, body: "Conversation starts here." };
await put(root, "conversation-1.json", JSON.stringify([item]));
await put(root, "conversation-2.json", JSON.stringify([{ ...item, id: 13, body: "Conversation continues on the next page." }]));
await put(root, "reviews-1.json", JSON.stringify([{ ...item, id: 14, state: "CHANGES_REQUESTED", commit_id: forkPoint, body: "Address the original behavior." }]));
await put(root, "inline-1.json", JSON.stringify([{ ...item, id: 15, path: "pr.txt", line: null, original_line: 7, original_commit_id: forkPoint,
  in_reply_to_id: 10, body: "Inline reply on an earlier revision." }]));
await put(root, "merge-base", forkPoint);
const url = "https://github.com/upstream/project/pull/42";
async function serverFiles(dir: string): Promise<unknown> {
  const files = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  return await Promise.all(files.map(async (entry) => {
    const path = join(dir, entry.name);
    return [entry.name, entry.isDirectory() ? await serverFiles(path) : await readFile(path)];
  }));
}
const remoteBefore = await serverFiles(remote);
const fetched = await resolveTarget(source, { kind: "pr", pr: url }, snapshots);
await seed(fetched);
assert.equal(fetched.head, forkTip);
assert.equal(fetched.base, forkPoint);
assert.throws(() => git(fetched.repo, "cat-file", "-e", older), "PR fetch must not transfer unrelated history");
const packet = await capturePacket(fetched, [{ path: "pr.txt", start: 1, end: 1 }], "Review fork PR");
assert.match(packet, /^\+pinned fork excerpt$/m);
assert.match(packet, /Context "pr\.txt":1-1 \(head\):\npinned fork excerpt/);
assert.doesNotMatch(packet, /base advance outside PR|unrelated dirty caller content|branch-only/);
const records = packet.split("\n").filter(line => line.startsWith('{"kind":')).map(line => JSON.parse(line));
assert.deepEqual(records.map(r => r.body), [pr.body, item.body, "Conversation continues on the next page.", "Address the original behavior.", "Inline reply on an earlier revision."]);
assert.equal(records[0].title, pr.title);
assert.equal(records[2].author, "reviewer");
assert.equal(records[3].state, "CHANGES_REQUESTED");
assert.deepEqual([records[4].path, records[4].original_line, records[4].original_commit_id, records[4].in_reply_to_id], ["pr.txt", 7, forkPoint, 10]);
assert.doesNotMatch(packet, /index-only work|unstaged work|untracked work/);
assert.equal(git(source, "symbolic-ref", "--short", "HEAD"), "in-progress");
assert.deepEqual(await readFile(sourceIndex), indexBeforePr);
assert.equal(git(source, "show", ":wip"), "index-only work");
assert.equal(await readFile(join(source, "wip"), "utf8"), "unstaged work\n");
assert.equal(await readFile(join(source, "scratch"), "utf8"), "untracked work\n");
assert.equal((await resolveTarget(source, { kind: "pr", pr: "pr://upstream/project/42" }, snapshots)).head, forkTip);
const enterprise = await resolveTarget(source, { kind: "pr", pr: "https://github.corp.example/upstream/project/pull/42" }, snapshots);
assert.equal(enterprise.head, forkTip);
await assert.rejects(resolveTarget(source, { kind: "pr", pr: "https://unknown.example/upstream/project/pull/42" }, snapshots), /configured GitHub Enterprise host/);
git(source, "remote", "set-url", "origin", "git@github.com:upstream/project.git");
assert.equal((await resolveTarget(source, { kind: "pr", pr: "pr://42" }, snapshots)).head, forkTip);
await assert.rejects(resolveTarget(source, { kind: "pr", pr: "pr://upstream/project/404" }, snapshots), (err: Error) =>
  /verify .*metadata/.test(err.message) && !err.message.includes("fixture internal diagnostic"));
await setMetadata({ ...pr, number: 43 });
await assert.rejects(resolveTarget(source, { kind: "pr", pr: "pr://upstream/project/43" }, snapshots), /Cannot fetch/);
await setMetadata({ ...pr, base: { ...pr.base, repo: { full_name: "attacker/project" } } });
await assert.rejects(resolveTarget(source, { kind: "pr", pr: url }, snapshots), /verify .*metadata/);
await setMetadata(pr);
await rm(join(root, "reviews-1.json"));
await assert.rejects(resolveTarget(source, { kind: "pr", pr: url }, snapshots), /Cannot read review history/);
await put(root, "reviews-1.json", "[]");
const longBody = "Long conversation. ".repeat(120_000) + "Final comment marker.";
await put(root, "conversation-2.json", JSON.stringify([{ ...item, body: longBody }]));
const long = await resolveTarget(source, { kind: "pr", pr: url }, snapshots);
await assert.rejects(capturePacket(long, [], "Review"), /Use source access/);
const paged = await capturePacket(long, [], "Review", join(root, "review.patch"));
assert.match(paged, /input=discussion/);
assert.doesNotMatch(paged, /Long conversation/);
assert.match(await readFile(long.discussion, "utf8"), /Final comment marker/);
await setMetadata({ ...pr, head: { ...pr.head, sha: forkPoint } });
await assert.rejects(resolveTarget(source, { kind: "pr", pr: url }, snapshots), (err: Error) =>
  err.message.includes(`expected ${forkPoint}, fetched ${forkTip}`));
assert.deepEqual(await serverFiles(remote), remoteBefore, "PR resolution must not mutate its server");

await Promise.all([rm(source, { recursive: true }), rm(linked, { recursive: true }), rm(remote, { recursive: true })]);
assert.equal(git(working.repo, "show", `${working.head}:mixed`), "unstaged final version");
assert.equal(git(working.repo, "show", `${working.base}:mixed`), "base version");
assert.equal(git(branch.repo, "show", `${branch.head}:branch-only`), "selected branch content");
assert.equal(git(fetched.repo, "show", `${fetched.head}:pr.txt`), "pinned fork excerpt");
console.log("council target snapshots and verified GitHub selection passed");
TS
