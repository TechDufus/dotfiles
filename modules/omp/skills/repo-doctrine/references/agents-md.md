# AGENTS.md template

Delete any section the repo has nothing for. Replace every `<…>` with evidence from the repo or the maintainer's answer.

```markdown
# Repository Guidelines

## Default context

<One paragraph: what this repo is and which package or directory is the primary focus.>
<Terminology agents confuse, e.g. "When the user says 'agent' they mean the product in packages/agent, not you.">

## Commands

Run everything through `<task runner>` (`<just --list | mise tasks | make help>`).

| Need | Command |
|---|---|
| Install | `<cmd>` |
| Format (edited files) | `<cmd>` |
| Lint + typecheck | `<cmd>` |
| Test one file | `<cmd> <path>` |
| Test all | `<cmd>` (CI runs this; avoid locally unless asked) |
| Build | `<cmd>` |
| Regenerate artifacts | `<cmd>` |

- <Build-cache facts, e.g. "never set a custom CARGO_TARGET_DIR; it forces a full rebuild".>
- <Fresh-checkout facts, e.g. "run `<install>` in a new ovnfs checkout before trusting lint failures".>

## Where policy lives

- <Kind of rule> lives in `<path>`, compiled by `<cmd>`. NEVER special-case it in code.
- Generated: `<file>` from `<source>` via `<cmd>`. NEVER hand-edit; commit with the input change.

## Code rules

- Banned → replacement (enforced by `<linter config>`): `<api>` → `<replacement>`.
- <Language rules the linter can't check, each with its reason.>

## Testing

- Runner: `<runner>`. Retries: 0. A flaky test is broken code.
- Test observable contracts: outputs, state transitions, wire formats, error mapping, regressions. NEVER source-grep tests, tautologies, or mock-mirroring tests.
- <Golden/snapshot policy: where goldens live, how to refresh, and that a refresh needs a named behavior change.>
- <Gated suites: env flags, what they need.>

## Verifying changes agents can't see

- <UI/TUI/service drive surface: command, socket, what to inspect.>

## Changelog

<Location, sections, audience, attribution, immutability of released sections.>

## Releasing

<One command, what it does, what to do when CI fails after tagging.>

## GitHub

- Show the target and the text, and get confirmation, before posting comments, reviews, or issues.

## Rejected, with reasons

- <Alternative> — <measured or observed reason>. Don't re-propose without new evidence.
```
