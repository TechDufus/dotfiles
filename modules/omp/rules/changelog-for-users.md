---
description: Changelog entries are written for users, in the same commit as the change
condition:
  - '[\s\S]'
scope: "tool:edit(CHANGELOG.md), tool:write(CHANGELOG.md)"
interruptMode: never
repeatMode: once
---

Follow this repository's existing changelog format first. Where it is silent:

- Put new entries only under the unreleased section. Released sections are immutable.
- One line per user-visible change. Lead with what the user sees or can now do, using names from the UI, CLI, or config.
- `Fixed` entries describe the symptom the user saw, not the cause or the code path.
- Leave out internals (file paths, types, modules, refactors, test or CI changes, dependency bumps) unless the repo's convention includes them.
- If you are fixing a feature that hasn't shipped yet, edit its existing unreleased entry rather than adding a `Fixed` line.
- Land the entry in the same commit as the change.
