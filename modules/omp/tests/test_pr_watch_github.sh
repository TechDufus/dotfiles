#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
root="$(mktemp -d "${TMPDIR:-/tmp}/omp-pr-watch-gh.XXXXXX")"
trap 'rm -rf "$root"' EXIT
bun_bin="$(command -v bun)"

mkdir -p "$root/bin" "$root/remote.git" "$root/work" "$root/home"

env -i HOME="$root/home" TMPDIR="$root" PATH="$root/bin:/usr/bin:/bin" \
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 "$bun_bin" - "$repo_root" "$root" <<'TS'
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [, , repoRoot, root] = process.argv;
const bin = join(root, "bin");
const work = join(root, "work");
const remote = join(root, "remote.git");
const logFile = join(root, "gh-calls.log");
await writeFile(logFile, "");

// Fake gh CLI supporting pr view, config get, graphql pagination, and mutations.
await writeFile(join(bin, "gh"), `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$*" >> "${logFile}"
case "$1" in
  pr)
    printf '{"number":77,"url":"https://github.com/acme/widget/pull/77"}\\n'
    ;;
  config)
    if [ "$#" -ge 5 ] && [ "$5" = "ghe.corp.example" ]; then
      printf 'corp-user\\n'
    elif [ "$#" -ge 5 ]; then
      printf 'global-user\\n'
    else
      printf 'global-user\\n'
    fi
    ;;
  api)
    args="$*"
    if printf '%s' "$args" | grep -q 'addPullRequestReviewThreadReply'; then
      printf '{"data":{"addPullRequestReviewThreadReply":{"comment":{"id":"reply-1"}}}}\\n'
    elif printf '%s' "$args" | grep -q 'resolveReviewThread'; then
      printf '{"data":{"resolveReviewThread":{"thread":{"id":"PRRT_1","isResolved":true}}}}\\n'
    elif printf '%s' "$args" | grep -q 'pulls/77/merge'; then
      if printf '%s' "$args" | grep -q 'sha=ffffffffffffffffffffffffffffffffffffffff'; then
        printf '{"message":"Head branch was modified. Review and try the merge again."}\\n'
        exit 1
      fi
      printf '{"sha":"9999999999999999999999999999999999999999","merged":true}\\n'
    elif printf '%s' "$args" | grep -q 'issues/77/comments'; then
      printf '{"id":999}\\n'
    elif printf '%s' "$args" | grep -q 'cursor=PAGE2'; then
      cat <<'JSON'
{"data":{"viewer":{"login":"dev"},"repository":{"isPrivate":true,"squashMergeAllowed":true,"mergeCommitAllowed":false,"rebaseMergeAllowed":true,"pullRequest":{"number":77,"title":"Fix widget","author":{"login":"dev"},"url":"https://github.com/acme/widget/pull/77","state":"OPEN","isDraft":false,"headRefName":"feat/fix","headRefOid":"1111111111111111111111111111111111111111","baseRefName":"main","reviewDecision":"APPROVED","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","commits":{"nodes":[{"commit":{"statusCheckRollup":{"state":"SUCCESS"}}}]},"reviews":{"nodes":[]},"comments":{"nodes":[]},"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"id":"PRRT_2","isResolved":false,"isOutdated":true,"path":"b.ts","line":null,"originalLine":9,"diffSide":"RIGHT","comments":{"nodes":[{"id":"PRRC_2","databaseId":2,"body":"Second page note","createdAt":"2026-12-08T10:05:00Z","updatedAt":"2026-12-08T10:05:00Z","authorAssociation":"NONE","author":{"__typename":"Bot","login":"copilot-pull-request-reviewer"}}]}}]}}}}}
JSON
    else
      cat <<'JSON'
{"data":{"viewer":{"login":"dev"},"repository":{"isPrivate":true,"squashMergeAllowed":true,"mergeCommitAllowed":false,"rebaseMergeAllowed":true,"pullRequest":{"number":77,"title":"Fix widget","author":{"login":"dev"},"url":"https://github.com/acme/widget/pull/77","state":"OPEN","isDraft":false,"headRefName":"feat/fix","headRefOid":"1111111111111111111111111111111111111111","baseRefName":"main","reviewDecision":"APPROVED","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","commits":{"nodes":[{"commit":{"statusCheckRollup":{"state":"SUCCESS"}}}]},"reviews":{"nodes":[{"id":"PRR_1","state":"CHANGES_REQUESTED","body":"Needs guard","submittedAt":"2026-12-08T10:01:00Z","authorAssociation":"MEMBER","author":{"__typename":"User","login":"alex"},"commit":{"oid":"1111111111111111111111111111111111111111"}}]},"comments":{"nodes":[{"id":"IC_1","databaseId":10,"body":"Top-level question","createdAt":"2026-12-08T10:02:00Z","updatedAt":"2026-12-08T10:02:00Z","authorAssociation":"OWNER","author":{"__typename":"User","login":"boss"}}]},"reviewThreads":{"pageInfo":{"hasNextPage":true,"endCursor":"PAGE2"},"nodes":[{"id":"PRRT_1","isResolved":false,"isOutdated":false,"path":"a.ts","line":4,"originalLine":4,"diffSide":"RIGHT","comments":{"nodes":[{"id":"PRRC_1","databaseId":1,"body":"Guard nil","createdAt":"2026-12-08T10:00:00Z","updatedAt":"2026-12-08T10:00:00Z","authorAssociation":"MEMBER","author":{"__typename":"User","login":"alex"}}]}}]}}}}}
JSON
    fi
    ;;
  *)
    exit 99
    ;;
esac
`, { mode: 0o700 });

const git = (cwd, ...args) => {
  const res = Bun.spawnSync(["git", ...args], { cwd, stderr: "pipe" });
  assert.equal(res.exitCode, 0, `git ${args.join(" ")}: ${res.stderr.toString()}`);
  return res.stdout.toString().trim();
};

git(remote, "init", "--bare", "-q", "-b", "main");
git(work, "init", "-q", "-b", "main");
git(work, "remote", "add", "origin", remote);
await writeFile(join(work, "file.txt"), "base\n");
git(work, "add", ".");
git(work, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "init");
git(work, "push", "-q", "-u", "origin", "main");
git(work, "switch", "-q", "-c", "feat/fix");
await writeFile(join(work, "file.txt"), "pr commit 1\n");
git(work, "add", ".");
git(work, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "feat: pr start");
git(work, "push", "-q", "-u", "origin", "feat/fix");
const remoteHead = git(work, "rev-parse", "HEAD");

// Also test a repo with a GitHub remote for pr://N and #N parsing.
const ghWork = join(root, "gh-work");
await Bun.$`mkdir -p ${ghWork}`.quiet();
git(ghWork, "init", "-q", "-b", "main");
git(ghWork, "remote", "add", "origin", "git@github.com:acme/widget.git");

const ghMod = await import(pathToFileURL(join(repoRoot, "modules/omp/skills/review-triage/github.ts")).href);
const {
  fetchPrSnapshot,
  inspectLocalCheckout,
  mergePullRequest,
  parsePrSelector,
  pushPrBranch,
  replyToPrConversation,
  replyToReviewThread,
  resolveReviewThread,
} = ghMod;

// 1. Selector resolution (auto, pr://N, pr://owner/repo/N, #N, URL, configured GHE, unconfigured GHE).
const autoTarget = await parsePrSelector(undefined, work);
assert.equal(autoTarget.name, "acme/widget");
assert.equal(autoTarget.number, 77);
assert.equal((await parsePrSelector("pr://77", ghWork)).name, "acme/widget");
assert.equal((await parsePrSelector("#77", ghWork)).number, 77);
assert.equal((await parsePrSelector("pr://other/repo/12", work)).name, "other/repo");
assert.equal((await parsePrSelector("https://github.com/acme/widget/pull/77/files", work)).number, 77);
assert.equal((await parsePrSelector("https://ghe.corp.example/acme/widget/pull/5", work)).host, "ghe.corp.example");
await assert.rejects(() => parsePrSelector("https://evil.example/acme/widget/pull/5", work), /not a configured GitHub Enterprise host/);
await assert.rejects(() => parsePrSelector("http://github.com/acme/widget/pull/5", work), /valid HTTPS/);

// 2. GraphQL snapshot pagination merges page 1 + page 2 cleanly, capturing isPrivate, merge readiness, and Bot author types.
const snap = await fetchPrSnapshot(autoTarget, work);
assert.equal(snap.viewerLogin, "dev");
assert.equal(snap.prAuthor, "dev");
assert.equal(snap.isPrivate, true);
assert.equal(snap.reviewDecision, "APPROVED");
assert.equal(snap.mergeable, "MERGEABLE");
assert.equal(snap.mergeStateStatus, "CLEAN");
assert.equal(snap.checksState, "SUCCESS");
assert.deepEqual(snap.allowedMergeMethods, ["squash", "rebase"]);
assert.equal(snap.threads.length, 2);
assert.deepEqual(snap.threads.map(t => t.id), ["PRRT_1", "PRRT_2"]);
assert.equal(snap.threads[0].comments[0].authorIsBot, false);
assert.equal(snap.threads[1].isOutdated, true);
assert.equal(snap.threads[1].comments[0].authorIsBot, true);
assert.equal(snap.reviews.length, 1);
assert.equal(snap.conversationComments.length, 1);

// 3. Mutations call expected GraphQL/REST endpoints (including atomic head-OID PR merge).
await replyToReviewThread(autoTarget, "PRRT_1", "Fixed in abc1234", work);
await resolveReviewThread(autoTarget, "PRRT_1", work);
await replyToPrConversation(autoTarget, "Answered!", work);
const merged = await mergePullRequest(autoTarget, "1111111111111111111111111111111111111111", "squash", work);
assert.equal(merged.sha, "9999999999999999999999999999999999999999");
await assert.rejects(() => mergePullRequest(autoTarget, "not-a-sha", "squash", work), /invalid expected head commit OID/);
await assert.rejects(
  () => mergePullRequest(autoTarget, "ffffffffffffffffffffffffffffffffffffffff", "squash", work),
  /Head branch was modified/,
);
const logged = await readFile(logFile, "utf8");
assert.match(logged, /addPullRequestReviewThreadReply/);
assert.match(logged, /resolveReviewThread/);
assert.match(logged, /issues\/77\/comments/);
assert.match(logged, /--method PUT repos\/acme\/widget\/pulls\/77\/merge -f sha=1111111111111111111111111111111111111111 -f merge_method=squash/);

// 4. Push guardrails: dirty tree, wrong branch, same head, non-ancestor, and clean fast-forward.
const checkout = await inspectLocalCheckout(work);
assert.equal(checkout.branch, "feat/fix");
assert.equal(checkout.dirty, false);

// Refuses when nothing new to push.
await assert.rejects(() => pushPrBranch(work, "feat/fix", remoteHead, remoteHead, autoTarget), /already matches/);

// Create a new verified commit on feat/fix.
await writeFile(join(work, "file.txt"), "pr commit 2\n");
git(work, "add", ".");
git(work, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fix: address review");
const newHead = git(work, "rev-parse", "HEAD");

// Refuses dirty tree.
await writeFile(join(work, "scratch.txt"), "untracked\n");
await assert.rejects(() => pushPrBranch(work, "feat/fix", newHead, remoteHead, autoTarget), /uncommitted changes/);
await Bun.$`rm ${join(work, "scratch.txt")}`.quiet();

// Refuses wrong branch.
await assert.rejects(() => pushPrBranch(work, "other-branch", newHead, remoteHead, autoTarget), /expected PR branch/);

// Refuses when remote head is not an ancestor (diverged history — never force-pushes).
const unrelated = git(work, "rev-parse", "main");
const fakeDiverged = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
await assert.rejects(() => pushPrBranch(work, "feat/fix", newHead, fakeDiverged, autoTarget), /not an ancestor/);
assert.ok(unrelated);

// Succeeds on clean fast-forward commit and updates bare remote!
const pushed = await pushPrBranch(work, "feat/fix", newHead, remoteHead, autoTarget);
assert.equal(pushed, newHead);
assert.equal(git(remote, "rev-parse", "refs/heads/feat/fix"), newHead);

console.log("pr-watch github tests passed");
TS
