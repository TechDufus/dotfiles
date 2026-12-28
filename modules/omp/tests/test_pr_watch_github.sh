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
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [, , repoRoot, root] = process.argv;
const bin = join(root, "bin");
const work = join(root, "work");
const remote = join(root, "remote.git");
const logFile = join(root, "gh-calls.log");
const resolveResponse = join(root, "gh-resolve-response.json");
const replyResponse = join(root, "gh-reply-response.json");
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
      cat "${replyResponse}"
    elif printf '%s' "$args" | grep -q 'resolveReviewThread'; then
      cat "${resolveResponse}"
    elif printf '%s' "$args" | grep -q 'pulls/78/reviews'; then
      cat "${replyResponse}"
    elif printf '%s' "$args" | grep -q 'pulls/77/merge'; then
      if printf '%s' "$args" | grep -q 'sha=ffffffffffffffffffffffffffffffffffffffff'; then
        printf '{"message":"Head branch was modified. Review and try the merge again."}\\n'
        exit 1
      fi
      printf '{"sha":"9999999999999999999999999999999999999999","merged":true}\\n'
    elif printf '%s' "$args" | grep -q 'issues/77/comments'; then
      cat "${replyResponse}"
    elif printf '%s' "$args" | grep -q 'number=82'; then
      cat "${root}/long-review-history.json"
    elif printf '%s' "$args" | grep -q 'number=78'; then
      cat <<'JSON'
{"data":{"viewer":{"login":"dev"},"repository":{"isPrivate":true,"squashMergeAllowed":true,"mergeCommitAllowed":false,"rebaseMergeAllowed":true,"pullRequest":{"number":78,"title":"Author PR with re-review","author":{"login":"alice"},"url":"https://github.com/acme/widget/pull/78","state":"OPEN","isDraft":false,"headRefName":"feat/re-review","headRefOid":"2222222222222222222222222222222222222222","baseRefName":"main","reviewDecision":"CHANGES_REQUESTED","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","viewerLatestReviewRequest":{"id":"PRR_req_2","asCodeOwner":false,"requestedReviewer":{"__typename":"User","login":"dev"}},"viewerLatestReview":{"id":"PRR_mine","state":"CHANGES_REQUESTED","submittedAt":"2026-12-08T10:00:00Z","commit":{"oid":"1111111111111111111111111111111111111111"}},"reviewRequests":{"nodes":[{"id":"PRR_req_2","asCodeOwner":false,"requestedReviewer":{"__typename":"User","login":"dev"}}]},"timelineItems":{"nodes":[{"__typename":"ReviewRequestedEvent","id":"RRE_old","createdAt":"2026-12-08T09:00:00Z","actor":{"__typename":"User","login":"alice"},"requestedReviewer":{"__typename":"User","login":"dev"}},{"__typename":"ReviewRequestedEvent","id":"RRE_new","createdAt":"2026-12-08T10:30:00Z","actor":{"__typename":"User","login":"alice"},"requestedReviewer":{"__typename":"User","login":"dev"}}]},"commits":{"nodes":[{"commit":{"statusCheckRollup":{"state":"SUCCESS"}}}]},"reviews":{"nodes":[]},"comments":{"nodes":[]},"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}
JSON
    elif printf '%s' "$args" | grep -q 'number=79'; then
      cat <<'JSON'
{"data":{"viewer":{"login":"dev"},"repository":{"isPrivate":true,"squashMergeAllowed":true,"mergeCommitAllowed":false,"rebaseMergeAllowed":true,"pullRequest":{"number":79,"title":"Team review request","author":{"login":"alice"},"url":"https://github.com/acme/widget/pull/79","state":"OPEN","isDraft":false,"headRefName":"feat/team","headRefOid":"3333333333333333333333333333333333333333","baseRefName":"main","reviewDecision":"REVIEW_REQUIRED","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","viewerLatestReviewRequest":{"id":"PRR_team_1","asCodeOwner":true,"requestedReviewer":{"__typename":"Team","slug":"core-eng"}},"viewerLatestReview":null,"reviewRequests":{"nodes":[{"id":"PRR_team_1","asCodeOwner":true,"requestedReviewer":{"__typename":"Team","slug":"core-eng"}}]},"timelineItems":{"nodes":[{"__typename":"ReviewRequestedEvent","id":"RRE_team_1","createdAt":"2026-12-08T11:00:00Z","actor":{"__typename":"User","login":"bob"},"requestedReviewer":{"__typename":"Team","slug":"core-eng"}}]},"commits":{"nodes":[{"commit":{"statusCheckRollup":{"state":"SUCCESS"}}}]},"reviews":{"nodes":[]},"comments":{"nodes":[]},"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}
JSON
    elif printf '%s' "$args" | grep -q 'number=80'; then
      cat <<'JSON'
{"data":{"viewer":{"login":"dev"},"repository":{"isPrivate":true,"squashMergeAllowed":true,"mergeCommitAllowed":false,"rebaseMergeAllowed":true,"pullRequest":{"number":80,"title":"Opaque team review request","author":{"login":"alice"},"url":"https://github.com/acme/widget/pull/80","state":"OPEN","isDraft":false,"headRefName":"feat/opaque","headRefOid":"4444444444444444444444444444444444444444","baseRefName":"main","reviewDecision":"REVIEW_REQUIRED","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","viewerLatestReviewRequest":{"id":"PRR_opaque_1","asCodeOwner":false,"requestedReviewer":null},"viewerLatestReview":null,"reviewRequests":{"nodes":[]},"timelineItems":{"nodes":[]},"commits":{"nodes":[{"commit":{"statusCheckRollup":{"state":"SUCCESS"}}}]},"reviews":{"nodes":[]},"comments":{"nodes":[]},"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}
JSON
    elif printf '%s' "$args" | grep -q 'number=81'; then
      cat <<'JSON'
{"data":{"viewer":{"login":"dev"},"repository":{"isPrivate":true,"squashMergeAllowed":true,"mergeCommitAllowed":false,"rebaseMergeAllowed":true,"pullRequest":{"number":81,"title":"Already satisfied historical request","author":{"login":"alice"},"url":"https://github.com/acme/widget/pull/81","state":"OPEN","isDraft":false,"headRefName":"feat/done","headRefOid":"5555555555555555555555555555555555555555","baseRefName":"main","reviewDecision":"APPROVED","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","viewerLatestReviewRequest":null,"viewerLatestReview":{"id":"PRR_ok","state":"APPROVED","submittedAt":"2026-12-08T12:00:00Z","commit":{"oid":"5555555555555555555555555555555555555555"}},"reviewRequests":{"nodes":[]},"timelineItems":{"nodes":[{"__typename":"ReviewRequestedEvent","id":"RRE_hist","createdAt":"2026-12-08T09:00:00Z","actor":{"__typename":"User","login":"alice"},"requestedReviewer":{"__typename":"User","login":"dev"}}]},"commits":{"nodes":[{"commit":{"statusCheckRollup":{"state":"SUCCESS"}}}]},"reviews":{"nodes":[]},"comments":{"nodes":[]},"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}
JSON
    elif printf '%s' "$args" | grep -q 'cursor=PAGE2'; then
      cat <<'JSON'
{"data":{"viewer":{"login":"dev"},"repository":{"isPrivate":true,"squashMergeAllowed":true,"mergeCommitAllowed":false,"rebaseMergeAllowed":true,"pullRequest":{"number":77,"title":"Fix widget","author":{"login":"dev"},"url":"https://github.com/acme/widget/pull/77","state":"OPEN","isDraft":false,"headRefName":"feat/fix","headRefOid":"1111111111111111111111111111111111111111","baseRefName":"main","reviewDecision":"APPROVED","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","commits":{"nodes":[{"commit":{"statusCheckRollup":{"state":"SUCCESS"}}}]},"reviews":{"nodes":[]},"comments":{"nodes":[]},"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"id":"PRRT_2","isResolved":false,"isOutdated":true,"path":"b.ts","line":null,"originalLine":9,"diffSide":"RIGHT","comments":{"totalCount":31,"nodes":[{"id":"PRRC_2","databaseId":2,"body":"Second page note","createdAt":"2026-12-08T10:05:00Z","updatedAt":"2026-12-08T10:05:00Z","authorAssociation":"NONE","author":{"__typename":"Bot","login":"copilot-pull-request-reviewer"}}]}}]}}}}}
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
assert.equal(snap.threads[1].totalComments, 31, "the fetched comment page is not the whole thread");
assert.equal(snap.threads[1].comments[0].authorIsBot, true);
assert.equal(snap.reviews.length, 1);
assert.equal(snap.conversationComments.length, 1);

// The viewer's old URL must not imply ownership after a transfer to acme.
const oldTarget = await parsePrSelector("pr://dev/widget/77", work);
const transferred = await fetchPrSnapshot(oldTarget, work);
assert.equal(transferred.target.owner, "acme");
assert.equal(transferred.target.name, "acme/widget");

// 2b. Review & re-review request GraphQL parsing (direct user, team, opaque null requestedReviewer, and cleared historical request).
const reReviewSnap = await fetchPrSnapshot({ ...autoTarget, number: 78 }, work);
assert.deepEqual(reReviewSnap.viewerReviewRequest, {
  id: "RRE_new",
  requestId: "PRR_req_2",
  requestedBy: "alice",
  requestedAt: "2026-12-08T10:30:00Z",
});
assert.deepEqual(reReviewSnap.viewerLatestReview, {
  id: "PRR_mine",
  state: "CHANGES_REQUESTED",
  submittedAt: "2026-12-08T10:00:00Z",
  commitOid: "1111111111111111111111111111111111111111",
});

const teamReqSnap = await fetchPrSnapshot({ ...autoTarget, number: 79 }, work);
assert.deepEqual(teamReqSnap.viewerReviewRequest, {
  id: "RRE_team_1",
  requestId: "PRR_team_1",
  requestedBy: "bob",
  requestedAt: "2026-12-08T11:00:00Z",
  teamSlug: "core-eng",
  asCodeOwner: true,
});
assert.equal(teamReqSnap.viewerLatestReview, null);

const opaqueReqSnap = await fetchPrSnapshot({ ...autoTarget, number: 80 }, work);
assert.deepEqual(opaqueReqSnap.viewerReviewRequest, {
  id: "PRR_opaque_1",
  requestId: "PRR_opaque_1",
  requestedBy: "alice",
});

const clearedReqSnap = await fetchPrSnapshot({ ...autoTarget, number: 81 }, work);
assert.equal(clearedReqSnap.viewerReviewRequest, null, "historical timeline event without pending ReviewRequest must return null");
assert.equal(clearedReqSnap.viewerLatestReview?.state, "APPROVED");

const lastPage = Array.from({ length: 50 }, (_, i) => ({ id: `review-${i}`, state: "COMMENTED", author: { login: "alice" } }));
await writeFile(join(root, "long-review-history.json"), JSON.stringify({
  data: { viewer: { login: "dev" }, repository: { pullRequest: {
    number: 82, state: "OPEN", reviews: { totalCount: 51, nodes: lastPage },
  } } },
}));
const partial = await fetchPrSnapshot(await parsePrSelector("pr://acme/widget/82", work), work);
assert.equal(partial.totalReviews, 51);
assert.equal(partial.reviews.length, 50);

// 3. Mutations call expected GraphQL/REST endpoints (including atomic head-OID PR merge).
await writeFile(replyResponse, JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: null } } }));
await assert.rejects(() => replyToReviewThread(autoTarget, "PRRT_1", "Fixed in abc1234", work), /did not confirm creation/);
await writeFile(replyResponse, JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { id: "reply-1" } } } }));
await replyToReviewThread(autoTarget, "PRRT_1", "Fixed in abc1234", work);
const resolutionReceipt = { thread: { id: "PRRT_1", isResolved: true } };
await writeFile(resolveResponse, JSON.stringify({ data: { resolveReviewThread: resolutionReceipt } }));
await resolveReviewThread(autoTarget, "PRRT_1", work);
for (const [label, data] of [
  ["missing mutation payload", {}],
  ["missing thread", { resolveReviewThread: { thread: null } }],
  ["missing thread ID", { resolveReviewThread: { thread: { isResolved: true } } }],
  ["wrong thread", { resolveReviewThread: { thread: { id: "PRRT_2", isResolved: true } } }],
  ["unresolved thread", { resolveReviewThread: { thread: { id: "PRRT_1", isResolved: false } } }],
  ["non-boolean resolution", { resolveReviewThread: { thread: { id: "PRRT_1", isResolved: "true" } } }],
]) {
  await writeFile(resolveResponse, JSON.stringify({ data }));
  await assert.rejects(() => resolveReviewThread(autoTarget, "PRRT_1", work), Error, label);
}
await writeFile(resolveResponse, JSON.stringify({
  data: { resolveReviewThread: resolutionReceipt },
  errors: [{ message: "Mutation failed" }],
}));
await assert.rejects(() => resolveReviewThread(autoTarget, "PRRT_1", work), /Mutation failed/);
await writeFile(replyResponse, "{}");
await assert.rejects(() => replyToPrConversation(autoTarget, "Answered!", work), /did not confirm creation/);
await writeFile(replyResponse, '{"id":999}');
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

// Only an APPROVED receipt for the reviewed SHA from the authenticated reviewer confirms the write.
const client = ghMod.createGitHubClient();
const reviewed = reReviewSnap.headRefOid;
const publishReview = () => client.approvePullRequest(reReviewSnap.target, reviewed, "dev", work);
const receipt = { id: 71, state: "APPROVED", user: { login: "dev" }, commit_id: reviewed };
await writeFile(replyResponse, JSON.stringify(receipt));
await publishReview();
const reviewCalls = (await readFile(logFile, "utf8")).slice(logged.length).trim();
assert.equal(reviewCalls, `api --hostname github.com --method POST repos/acme/widget/pulls/78/reviews -f event=APPROVE -f commit_id=${reviewed}`);
for (const change of [{ state: "COMMENTED" }, { id: null }, { user: { login: "someone-else" } }, { commit_id: "f".repeat(40) }]) {
  await writeFile(replyResponse, JSON.stringify({ ...receipt, ...change }));
  await assert.rejects(publishReview(), /did not confirm/);
}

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

// 5. A watch started in a subdirectory of main can publish a verified ovnfs tip.
// Only the CLI inventory is simulated; selection, branch/HEAD checks and pushes use real Git.
const { WatchController, DEFAULT_WATCH_CONFIG } = await import(pathToFileURL(join(repoRoot, "modules/omp/skills/review-triage/engine.ts")).href);
const source = await realpath(ghWork);
const cwd = join(source, "src");
await mkdir(cwd);
const commit = (dir, message) => {
  git(dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", message, "--allow-empty");
  return git(dir, "rev-parse", "HEAD");
};
const mainHead = commit(source, "session on main");
git(source, "remote", "set-url", "--push", "origin", remote);
const prHead = () => git(remote, "rev-parse", "refs/heads/feat/fix");
const inventory = join(root, "checkouts.json");
const other = join(await realpath(root), "other checkout");
const pr = { source, git: true, path: await realpath(work), dirty: true };
const list = (...checkouts) => writeFile(inventory, JSON.stringify({ checkouts }));
await writeFile(join(bin, "ovnfs"), `#!/bin/sh
set -eu
case "$(pwd -P)" in
  "${source}"|"${other}") ;;
  *) exit 1 ;;
esac
cat "${inventory}"
`, { mode: 0o700 });

const watch = (cwd) => new WatchController({
  cwd,
  github: { ...ghMod.createGitHubClient(cwd), async fetchSnapshot() { return { ...snap, headRefOid: prHead() }; } },
  timers: { setTimeout, setInterval, clearTimer: clearTimeout },
  now: () => Date.parse("2026-12-09T00:00:00Z"),
  isIdle: () => true, wakeAgent() {}, onStateChange() {}, onWaveComplete() {},
});
let controller = watch(cwd);
const record = (localCommit) => controller.recordWave({
  summary: "Verified in PR checkout", push: true, localCommit,
  verdicts: [{ itemId: "PRRC_1", verdict: "valid-simple", summary: "Guarded", fixedCommit: localCommit }],
});
try {
  const verified = commit(work, "fix: verified in checkout");
  await controller.start("#77", DEFAULT_WATCH_CONFIG);
  await assert.rejects(() => record(undefined), /localCommit/, "never infer a push from another branch");
  await record(verified);
  assert.equal(prHead(), newHead, "ask mode waits for approval");

  await list({ ...pr, source: join(root, "other") });
  await assert.rejects(() => controller.approvePending(), /expected PR branch/, "ignore other repositories");
  await mkdir(other);
  git(other, "init", "-q", "-b", "main");
  git(other, "fetch", "-q", work, "feat/fix");
  git(other, "switch", "-q", "-c", "feat/fix", "FETCH_HEAD");
  await list(pr, { ...pr, path: other });
  await assert.rejects(() => controller.approvePending(), /multiple ovnfs checkouts/);
  git(other, "switch", "-q", "-c", "different-branch");
  await writeFile(join(work, "scratch.txt"), "unfinished\n");
  await assert.rejects(() => controller.approvePending(), /uncommitted changes/);
  await rm(join(work, "scratch.txt"));
  git(work, "remote", "set-url", "--push", "origin", other);
  await assert.rejects(() => controller.approvePending(), /push destination differs/);
  await assert.rejects(() => ghMod.createGitHubClient(cwd).pushBranch(work, "feat/fix", verified, newHead, autoTarget),
    /push destination differs/, "moving directly into the checkout must not bless its changed remote");
  git(work, "remote", "set-url", "--push", "origin", remote);
  assert.equal(prHead(), newHead);
  await writeFile(join(cwd, "scratch.txt"), "keep local work\n");
  assert.equal((await controller.approvePending()).pushedOid, verified);
  assert.equal(prHead(), verified);

  // A second checkout on the same branch at the old tip must not shadow the new fix.
  git(other, "switch", "-q", "feat/fix");
  await list({ ...pr, path: other }, pr);
  const next = commit(work, "fix: second review");
  await controller.start("#77", { ...DEFAULT_WATCH_CONFIG, mode: "auto" });
  assert.equal((await record(next)).pushedOid, next);
  assert.equal(prHead(), next);
  assert.equal(git(source, "branch", "--show-current"), "main");
  assert.equal(git(source, "rev-parse", "HEAD"), mainHead);
  assert.equal(await readFile(join(cwd, "scratch.txt"), "utf8"), "keep local work\n");
  controller.stop();

  // 6. The invoking checkout may appear after its sibling in the same canonical inventory.
  git(other, "switch", "-q", "different-branch");
  git(other, "remote", "add", "origin", "git@github.com:acme/widget.git");
  git(other, "remote", "set-url", "--push", "origin", remote);
  const siblingCwd = join(other, "src");
  await mkdir(siblingCwd);
  const session = { ...pr, path: other };
  controller = watch(siblingCwd);
  const fix = commit(work, "fix: from sibling");
  await controller.start("#77", DEFAULT_WATCH_CONFIG);
  await record(fix);
  await list({ ...pr, source: join(root, "unrelated") }, session);
  await assert.rejects(() => controller.approvePending(), /expected PR branch/);
  await list(pr, session);
  await assert.rejects(() => pushPrBranch(siblingCwd, "feat/fix", fix.slice(0, 7), next, autoTarget), /full local/);
  await assert.rejects(() => pushPrBranch(siblingCwd, "feat/fix", verified, next, autoTarget), /expected PR branch/);
  await assert.rejects(() => pushPrBranch(siblingCwd, "other-branch", fix, next, autoTarget), /expected PR branch/);
  assert.equal(prHead(), next);
  assert.equal((await controller.approvePending()).pushedOid, fix);
  assert.equal(prHead(), fix);

  const automatic = commit(work, "fix: automatic sibling push");
  await controller.start("#77", { ...DEFAULT_WATCH_CONFIG, mode: "auto" });
  assert.equal((await record(automatic)).pushedOid, automatic);
  assert.equal(prHead(), automatic);

  // Even a fast-forwardable advance can invalidate the wave before the next poll.
  const advanced = commit(work, "external advance");
  const pending = commit(work, "fix: evaluated against older head");
  await controller.start("#77", DEFAULT_WATCH_CONFIG);
  await record(pending);
  git(work, "push", "-q", "origin", `${advanced}:refs/heads/feat/fix`);
  await assert.rejects(() => controller.approvePending(), /remote PR head moved/i);
  assert.equal(prHead(), advanced);
  await controller.pollNow();
  await assert.rejects(() => controller.approvePending(), /remote PR head moved/i);
  assert.equal(prHead(), advanced);
  assert.equal(git(other, "branch", "--show-current"), "different-branch");
  assert.equal(git(other, "rev-parse", "HEAD"), verified);
} finally {
  controller.stop();
}

console.log("pr-watch github tests passed");
TS
