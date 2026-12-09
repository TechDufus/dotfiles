---
name: simplify
description: Find needless complexity in existing code, or rethink a proposed fix before adding another flag, retry, or layer. Use for simplification reviews and concrete design decisions.
---

# Simplify

Ask what requirement made the complexity necessary. If it still applies, preserve it. Prefer subtraction, standard primitives, and control flow a caller can follow.

- **Hunt** — Bare invocation or broad area: stay read-only. Inspect callers and recent history so you don't propose undoing a deliberate fix. Rank up to three candidates by payoff; if none earns a change, say so. Wait for a pick.
- **Rethink** — Specific bug or feature: trace the behavior from caller to the code that owns it. Compare the requested patch with fixing the cause there. Proceed when the simpler option clearly meets the goal. Ask before redirecting the work, changing a contract, or choosing between meaningful tradeoffs.

For each proposal, cite `file:symbol`, name what replaces it, and say what disappears: a round trip, an invalid state, two paths that must agree. Identify affected callers and the guarantees they rely on. Fewer lines alone aren't a payoff.

For PR feedback, read [PR findings and GitHub conversations](../review-triage/PR-REVIEW.md). A simpler design is a suggestion unless the current one breaks a requirement. Hand the finding or verified fix to triage; simplification is not permission to post or resolve a thread.

On cutover, migrate affected callers. Remove obsolete paths, switches, and tests of retired internals; retain coverage for the behavior they protected. Follow project rules and verify the result at the boundary callers use, including any failure case that justified the old complexity.
