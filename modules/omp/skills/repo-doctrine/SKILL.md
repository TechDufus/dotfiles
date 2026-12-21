---
name: repo-doctrine
description: Bootstrap or audit a repository's agent guidance - evidence-based AGENTS.md, enforcement in linters and omp rules, agent-verifiable surfaces, and robomp .omp/robo fragments. Use when onboarding a repo to agent-heavy development, when a repo has no or thin AGENTS.md, or when preparing it for a triage/fix/review bot.
---

# Repo Doctrine

Turn a repository's real conventions into guidance agents follow and machines enforce. The global layer (`~/.omp/agent/RULES.md`, `rules/`, `commands/`, `skills/`) holds what is true everywhere. This skill writes the project layer: facts, policy homes, the taste only this repo has, and the checks that enforce it.

Templates: `references/agents-md.md`, `references/robo-fragments.md`, `references/enforcement.md`.

<critical>
- Every line MUST come from evidence in the repo or from the maintainer's own answer. NEVER invent commands, paths, labels, or policies.
- Enforce in this order: compiler or linter config > omp rule > AGENTS.md line. Prose is the last resort, for things a machine can't check.
- NEVER restate the global layer, built-in omp rules (`omp ttsr list`), or the default system prompt.
</critical>

## 1. Inventory (facts only)

Read before asking anything:

- **Manifests and toolchain pins:** `package.json`, `Cargo.toml`, `go.mod`, `pyproject.toml`, `mise.toml`, `rust-toolchain.toml`, `.tool-versions`.
- **Task runner:** `justfile`, `Makefile`, package scripts, mise tasks. Record the exact commands to install, format, lint, typecheck, test one file, test all, build, and release.
- **Checks already enforced:** linter configs (`clippy.toml`, `[lints]`, `.golangci.yml`, `biome.json`, `eslint.config.*`, `ruff`), formatters, pre-commit hooks.
- **CI:** `.github/workflows/*`: what runs on PRs vs `main`, and which runners.
- **Generated artifacts:** what generates them, and whether they are committed.
- **Changelog and release:** format, location, the release script, tag scheme.
- **Existing guidance:** `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `.omp/`, `.cursor/`, the PR template. Merge it in; never fork it.

## 2. Interview for taste

Use one `ask` form for what evidence can't answer:

- **Refuse to become:** features, dependencies, or architectures this repo rejects.
- **Banned APIs:** which ones, and each one's replacement.
- **Policy homes:** where conditional logic lives (config, rule tables, a single module). Name the "never special-case by name in code" boundaries.
- **Review bar:** what counts as a blocking finding even when the code works.
- **Rejected alternatives:** what was already tried and why it was rejected, so agents stop re-proposing it.

## 3. Write `AGENTS.md`

Use `references/agents-md.md`. Keep it to facts and decisions; link to docs instead of copying them. Every rule gets its reason when the reason isn't obvious. Record history ("History: #123 …") where a rule came from an incident.

## 4. Enforce

Follow `references/enforcement.md`:

- **Banned APIs:** the linter config (`clippy.toml` `disallowed-methods`, golangci `forbidigo`/`depguard`, eslint `no-restricted-imports`, ruff `banned-api`).
- **Recurring agent mistakes a linter can't see:** a TTSR rule in `.omp/rules/` (`skill://prompt-authoring` §7). Test each one, then `omp ttsr scan -r <rule> .` to find violations already in the tree.
- **Generated files:** a freshness check in CI (regenerate, then `git diff --exit-code`).
- **Flaky tests:** retries set to 0 in the runner config, where the runner supports it.

## 5. Make results observable to agents

For each surface an agent can't see (UI, TUI, daemon, service), plan the smallest drive surface: a headless mode, a JSON-lines control socket (`shot`, `dump`, `state`, `key`), virtual time, synthetic data, or a `--smoke-test` flag. Optionally add a project tool in `.omp/tools/` that wraps it. Record how to use it in `AGENTS.md`.

## 6. Bot policy (only if robomp manages the repo)

Write `.omp/robo/` from `references/robo-fragments.md`:

- `philosophy.md`: shared by the fixer and the reviewer.
- `triage_rules.md`
- `pr_review_rubric.md`
- `release_notes.md`
- `build.toml` recipes: commands only. The operator owns timeouts and stages.

The bot reads these from the default branch only. Protect that branch, and review changes to these files yourself.

## 7. Project commands

Add `.omp/commands/<name>.md` only where the repo needs a different procedure from the global `/triage`, `/fix-issues`, `/review-prs`, `/cleanup`. A repo command overrides the global one of the same name. A repo-specific `/release` that wraps the release script belongs here.

## 8. Verify

- Run every command you wrote into `AGENTS.md` once, or confirm it in CI logs.
- Each new rule fires on a positive sample and stays silent on a negative one (`omp ttsr test`).
- Linter changes pass on the current tree, or the report lists the violations you found.

## Report

The files written, each rule with its enforcement point, the open questions for the maintainer, and the verification results.
