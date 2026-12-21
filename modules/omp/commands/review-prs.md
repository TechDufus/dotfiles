---
description: Triage open PRs in parallel - worthy/slop/superseded, rebase, fix only merge blockers; never pushes or merges
argument-hint: "[#N ... | search qualifiers] [3d|2w|12h]"
---

# Review PRs

Decide whether each PR is worth merging. For worthy ones, prepare a rebased branch with its merge blockers fixed. The user merges.

`$ARGUMENTS`: PR numbers or URLs; else GitHub search qualifiers and/or a time window. No arguments: open PRs opened in the last 3 days.

## 1. Resolve and confirm

- Explicit numbers: use them. Otherwise `github` `op: search_prs`, `query: "is:open <qualifiers>"`, `since` from the window.
- Print the set before fanning out.
- Load the bar from whichever exist: `.omp/robo/pr_review_rubric.md`, `.omp/robo/philosophy.md`, `AGENTS.md`, `CONTRIBUTING.md`, the PR template.

## 2. One `task` subagent per PR, in one batch

### Read and decide
1. Read `pr://<N>` (with comments) and `pr://<N>/diff`. Use `pr://<N>/diff/all` for the full patch.
2. Check whether `main` already landed an equivalent: `git log origin/<default>`, plus a search of PRs and commits.
3. Decide:
   - `slop`: AI-generated noise, broken, off-spec, net-negative, or scope the maintainer never agreed to. Give a 1–2 line reason; no checkout.
   - `superseded`: already fixed on main or in a newer PR. Point to it; no checkout.
   - `worthy`: proceed. When in doubt, choose `worthy`; the human decides on a real branch.

### Checkout and rebase
- `ovnfs new --name pr-<N> --rev origin/<default>` (prints the checkout path), then run `gh pr checkout <N>` inside it. The PR branch tracks its head, so the user can push from that checkout later. NEVER check a PR out in the main tree.
- `git fetch origin <default> && git rebase origin/<default>`. Resolve mechanical conflicts (formatting, imports, adjacent lines). On a semantic conflict, abort and report it.
- Untrusted PR that changes dependencies, lockfiles, or build scripts: review those changes statically first, then install with scripts disabled.

### Review, then fix merge blockers only
- Review for correctness, security, regressions, breaking changes, and test coverage of the new paths. Hold the PR to the repo's rubric and philosophy: a violation is a finding even when the change works.
- Fix only build or test failures, clear bugs the PR introduced, and edge cases the PR's own goal requires. NEVER rewrite to your taste, refactor beyond the PR, or expand its scope.
- Run only the tests of the changed area, then the formatter on the edited files.
- One conventional commit on top: `fix(<scope>): <what and why>`, body `Addresses review feedback on #<N>.` NEVER amend or force-push the author's commits.

### Report
```
PR #<N>  <title>
Decision: worthy | slop | superseded
Checkout: <path>   (or: not checked out)
Rebase:   clean | conflicts (resolved | aborted: <reason>)
Findings: <severity: blocking/should-fix/nit> file:line - <issue>
Fixes:    <sha> <subject>   (or: none needed)
Blockers: <what the human must decide>
```

## 3. Aggregate

`| PR | title | decision | rebase | fixes | blockers |`, then the checkout paths grouped by decision.

MUST NOT: push, merge, approve, request changes, or post reviews or comments. Drafting replies for the user to approve is fine.
