---
description: Reproduce then fix open issues in parallel, one isolated checkout and commit per issue; never pushes
argument-hint: "[#N ... | search qualifiers] [3d|2w|12h]"
---

# Fix Issues

Diagnose, reproduce, then fix reproducible issues in parallel. Each issue gets its own checkout and branch. The user reviews and pushes.

`$ARGUMENTS`: issue numbers or URLs; else GitHub search qualifiers and/or a time window. No arguments: open issues created in the last 3 days.

## 1. Resolve and confirm

- Explicit numbers: use them. Otherwise `github` `op: search_issues`, `query: "is:open <qualifiers>"`, `since` from the window.
- Print the resolved set before fanning out.
- Read the repo's commands from `AGENTS.md`, the justfile, Makefile, or `package.json`, mise tasks, or `.omp/robo/build.toml`: install, format, test one file, check.

## 2. One `task` subagent per issue, in one batch

Give each subagent the issue number, title, a body summary, the repo commands, and this workflow.

### a. Read
- `issue://<N>` with comments.
- Search PRs and commits for the issue number and symptom. If a reasonable PR exists, stop and report `existing-pr #M`. NEVER build a competing fix.

### b. Reproduce on the default branch, before any checkout
Follow `skill://repro` steps 1–4 (observation, environment, discriminator, cause). Then:
1. Write one focused failing test: `repro-issue-<N>-<slug>` in the repo's test layout.
2. Run only that test and confirm it fails the way the issue describes.

- Can't reproduce → delete the test. Report `unreproduced`: the hypothesis, the evidence, and exactly what is missing (version, OS, config, a repro snippet).
- Not a bug (intended behavior, user setup, upstream) → report `not-a-bug` with an explanation ready to post on the issue.

### c. Isolate
```bash
ovnfs new --name fix-issue-<N> --rev origin/<default-branch>   # prints the checkout path
git -C <path> switch -c fix/issue-<N>
```
Without ovnfs: `git worktree add -b fix/issue-<N> ../fix-issue-<N> origin/<default-branch>`. Move the repro test into the checkout and remove it from the main tree.

### d. Fix
- Confirm the test fails in the checkout, then fix the root cause.
- Follow `AGENTS.md`. NEVER add stubs, product-code mocks, or `TODO`s.
- Re-run the repro until it passes, then the tests of the changed area. NEVER run the whole suite.
- Run the repo's formatter on the edited files only.
- Fix only the reported bug, not nearby smells.

### e. Commit (never push)
One commit per `skill://commit`, in the repo's message convention, with the root cause and fix in the body and `Fixes #<N>` as the last line.

### f. Report
```
Issue #<N>  <title>
Status:   fixed | unreproduced | not-a-bug | existing-pr (#M)
Checkout: <path> (branch fix/issue-<N>)
Commits:  <sha> <subject>
Notes:    <root cause in one sentence, or what is missing>
```

## 3. Aggregate

One table, `| # | title | status | checkout / notes |`, with `fixed` first. Then list the checkout paths so the user can `cd` and push.

MUST NOT: push, open PRs, comment on issues, or leave a repro test in the main tree after a failed repro.
