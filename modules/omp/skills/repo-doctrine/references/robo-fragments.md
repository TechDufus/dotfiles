# robomp `.omp/robo/` fragment templates

robomp reads these from the default branch only. It refuses PRs that touch `.omp/robo/`. A repo fragment replaces the operator's default fragment of the same name; operator manifest `fragments` still win.

Keep each file short and concrete. Name exact identifiers, paths, and commands, so a model can check a diff against them.

## philosophy.md (injected into both the fixer and the reviewer)

```markdown
<Project> design philosophy (see `AGENTS.md`). Applies to every fix you write and every PR you review; a violation is a finding even when the change otherwise works.

<critical>
- **<Maintainer-owned surface>:** NEVER edit <prompts / public API / schema / UI tokens>. Root cause there → comment and stop; in review, flag as blocking.
</critical>

- **<Policy home>:** NEVER <special-case X in code>; it belongs in `<path>`.
- **Correctness over compatibility:** clean cutovers; delete the old API, shims and aliases in the same change.
- **Hygiene (avoid):** <banned APIs and patterns, by exact name>.
- **Scope & provenance:** one logical change per PR; the author explains what and why in their own words, and reports real end-to-end verification. "<check command> passes" alone is not verification.
- **Refuse to become:** <list>.
```

## triage_rules.md

```markdown
Design philosophy and things to avoid are listed above; the rules below are triage-specific.

## Already-fixed check
If the reported version predates the latest release section of `<CHANGELOG path>`: search merged PRs and commits for the fix and reproduce on the default branch. Reporter's version fails but the default branch passes → duplicate citing the fix and the release that carries it.

## `bug` merit gate: <project> specifics
- **Not a deliberate tradeoff:** <design decisions people report as bugs>.
- **This repo's defect:** NOT <upstream components, providers, runtimes>. Upstream → `wontfix`, naming the owner.
- **Not user-caused:** <unsupported setups>. → `question` if the remedy is known, else `invalid`.

## These ARE bugs
- <crash classes, data loss, performance floors this project guarantees>

## Labels
- `<dimension>:<value>` only with explicit evidence in the issue. NEVER speculate.
```

## pr_review_rubric.md

```markdown
<Project> conventions (see `AGENTS.md`). Adherence is a first-class ranking signal; flag violations:

- <Changelog rule>.
- <Banned APIs, mirrored from the linter config, so the reviewer catches what CI doesn't yet>.
- <Architecture boundaries>.
- Tests: observable contracts, no retries, full-suite safe.
- No default-behavior changes without explicit maintainer sign-off: cap at P2.
```

## release_notes.md (release sentinel)

```markdown
- Local checks: `<check>` and targeted `<test one file>`; dependencies are pre-installed.
- CI-only jobs (cannot run locally; diagnose from logs): <list>. NEVER skip, retry-loop, or disable them.
```

## build.toml (commands only; the operator sets timeouts and stages)

```toml
# Robomp build recipes. The deployment selects when to run them and sets limits.

[recipes.install]
command = ["<pm>", "install", "--frozen-lockfile", "--ignore-scripts"]
when_files = ["<manifest>"]

[recipes.fix]
command = ["<task-runner>", "fmt"]

[recipes.check]
command = ["<task-runner>", "check"]

[recipes.test]
command = ["<task-runner>", "test"]
```
