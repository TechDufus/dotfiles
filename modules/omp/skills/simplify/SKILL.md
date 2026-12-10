---
name: simplify
description: Find needless complexity in existing code, or rethink a proposed fix before adding another flag, retry, or layer. Use for simplification reviews and concrete design decisions.
---

# Simplify

Read [Simplification principles](SIMPLIFY.md) first and apply them throughout.

- **Hunt** — Bare invocation or broad area: stay read-only. Inspect callers and recent history so you don't propose undoing a deliberate fix. Cite `file:symbol`, rank up to three candidates by payoff, and wait for a pick; if none earns a change, say so.
- **Rethink** — Specific bug or feature: trace the behavior from caller to the code that owns it, and compare the requested patch with fixing the cause there. Cite `file:symbol`. Proceed when the simpler option clearly meets the goal; ask before redirecting the work, changing a contract, or choosing between meaningful tradeoffs.

For PR feedback, read [PR findings and GitHub conversations](../review-triage/PR-REVIEW.md). Hand the finding or verified fix to triage; simplification is not permission to post or resolve a thread.

On cutover, migrate affected callers. Remove obsolete paths, switches, and tests of retired internals; retain coverage for the behavior they protected. Follow project rules and verify the result at the boundary callers use, including any failure case that justified the old complexity.
