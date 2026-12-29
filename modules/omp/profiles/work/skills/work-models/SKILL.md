---
name: work-models
description: Pick the model or CLI for delegated work in the work profile. Read before spawning a `task` on another model, using Gemini through `agy`, or using a billed Cursor model.
---

# Work models

Omit `model` unless another model is clearly better for the assignment; the subagent then follows its agent's default. Otherwise pass one exact ID from this table as the task's `model`.

| Need | Use | Cost |
|---|---|---|
| Cross-component implementation | omit `model` | included |
| Root cause, invariants, competing designs | `openai-codex/gpt-6.2-sol:max` | included |
| Mechanical edits, lookups | `openai-codex/gpt-6-luna:low` | included |
| UI, visual design, a non-OpenAI opinion | Gemini via standalone `agy` (`skill://swarm` ACP worker), not an OMP model | included |
| Interaction design, alternative implementation | `cursor/muse-wonder-1.0:high` | billed |
| Grok, adversarial cases | `cursor/grok-4.7:high` | billed |

- Cursor consumes plan usage and may incur charges. Use it for one bounded assignment only when requested or when the included models failed or cannot do it. Tell the user which model ran and why.
- NEVER fan out on billed models or use them for exploration, summaries, or retries.
- A model call was refused or has no login? Use another included model and report it.
- `agy` can auto-approve its own edits and commands. Give it a separate checkout, as `skill://swarm` describes.
- The `cursor` council is billed. Use it only when the user names it.
