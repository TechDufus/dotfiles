---
name: work-models
description: Read whenever considering delegation, even for routine features or fixes. Choose a model for each subagent or ACP assignment before dispatch. Covers Gemini via agy and Cursor spending limits.
---

# Work models

Keep small tasks inline. When delegation helps, choose the best included worker for each assignment without waiting for a swarm or council request. Honor explicit model choices. Mix native subagents and ACP workers when their strengths fit different parts of the job.

For native `task`, `agent()` or `workpool()` calls, omit `model` when the agent already defaults to the chosen model. Otherwise pass the exact selector below.

| Need | Use | Cost |
|---|---|---|
| Cross-component implementation, integration | `openai-codex/gpt-6.3-astra:xhigh` | included |
| Root cause, invariants, competing designs | `openai-codex/gpt-6.2-sol:max` | included |
| Mechanical edits, lookups | `openai-codex/gpt-6-luna:low` | included |
| UI, visual design, a non-OpenAI opinion | Gemini via `agy acp`, not a native `model` | included |
| Interaction design, alternative implementation | `cursor/muse-wonder-1.0:high` | billed |
| Grok, adversarial cases | `cursor/grok-4.7:high` | billed |

- Cursor consumes plan usage and may incur charges. Use it for one bounded assignment only when requested or when the included models failed or cannot do it. Tell the user which model ran and why.
- NEVER fan out on billed models or use them for exploration, summaries, or retries.
- Missing login or refused call? Report it. Choose another included worker unless the user required that specific model.
- Before ACP dispatch, follow `skill://swarm` for roster, permissions and isolation. `agy` can auto-approve edits and commands. Require authorization for both and a separate checkout, even for investigation. NEVER use it for enforced read-only work.
- The `cursor` council is billed. Use it only when the user names it.
