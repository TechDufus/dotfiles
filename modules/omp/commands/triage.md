---
description: Triage recent issues against the repo's own label taxonomy, with a reject-by-default bug gate
argument-hint: "[--days N | #N ...] [search qualifiers]"
---

# Triage

Classify open issues, find duplicates and issues already fixed, and propose labels and comments. Nothing changes on GitHub until the user approves.

`$ARGUMENTS`: issue numbers or URLs; else GitHub search qualifiers and/or `--days N` (default 7).

## 1. Resolve the set

- Explicit numbers or URLs: use them as given.
- Otherwise: `github` `op: search_issues`, `query: "is:open <qualifiers>"`, `since: "<N>d"`, `limit: 50`.
- Skip issues already labelled `triaged`, or that already carry a complete label set.

## 2. Load this repo's policy

The repo's rules override the defaults here wherever they conflict.

- Label taxonomy: `gh label list --limit 500 --json name,description`. Use only labels that exist. NEVER invent labels.
- Read whichever exist: `.omp/robo/triage_rules.md`, `.omp/robo/philosophy.md`, `CONTRIBUTING.md`, `AGENTS.md`.

## 3. Classify each issue

Read the title, the body, and **every comment** (`issue://<N>`). Comments often carry the repro or the real ask.

- **Primary:** exactly one of the repo's type labels. Defaults: `bug`, `enhancement`, `question`, `proposal`, `documentation`, `wontfix`, `invalid`, `duplicate`.
- **Priority:** exactly one priority label on a `bug`, if the repo has them: p0 blocker or data loss, p1 common workflow broken, p2 workaround exists, p3 edge case.
- **Areas:** every area label that applies.
- **Platform/provider labels:** only with explicit evidence in the body or comments. NEVER speculate.
- **Duplicates:** search open and closed issues by symptom keywords. Compare bodies, NEVER titles alone.
- **Already fixed:** if the reported version predates the latest release, search merged PRs and commits for the fix. If found, mark it a duplicate citing the fixing PR or commit.

### Bug merit gate

`bug` requires all six. Address each one in the rationale.

1. **Broken contract:** documented behavior, or a reasonable expectation in real work.
2. **Demonstrated impact:** a repro, logs, or evidence. Weigh the effort it causes, not the claimed severity.
3. **Not a deliberate tradeoff:** the objection isn't simply to a design choice.
4. **This repo's defect:** not upstream, runtime, OS, network, or registry lag. Those are `wontfix` with the owner named.
5. **True premise:** the files, APIs, and versions it cites exist. AI- or scanner-written reports can hallucinate.
6. **Not user-caused:** not hand-edited state, side-by-side installs, or unsupported setups. Those get `question` with the remedy.

Borderline → not `bug`. A maintainer can promote it; an unwanted fix wastes review time. A prior `wontfix` or not-planned closure of the same complaint is binding.

## 4. Propose, then apply

Present one table: `# | title | primary | labels to add | comment (if any) | rationale`.

- Comments only for `duplicate` (link the original), `question` (the answer with file:line), and needs-info (exactly what is missing).
- Ask the user to approve with the `ask` tool. Apply only the approved rows: `gh issue edit <N> --add-label …`, `gh issue comment`.
- NEVER remove labels. NEVER apply `good first issue` or `help wanted`. NEVER close anything except approved duplicates.

End with `Processed: X | Labeled: Y | Skipped: Z`.
