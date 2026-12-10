# Simplification principles

- **Justify complexity** — Ask what requirement makes each layer, branch, flag, retry, or state path necessary. Preserve what still earns its keep; cut what doesn't.
- **Prefer subtraction** — Favor standard primitives, direct control flow, and fewer moving parts over new indirection, config knobs, shims, or speculative generality for hypothetical callers.
- **Fix the owner** — Trace behavior to the component that owns the invariant instead of patching symptoms across callers or adding compensating logic around it.
- **Name the payoff** — State what replaces the current design, what disappears (a round trip, an invalid state, two paths that must agree, an extra layer), and which caller guarantees must still hold. Fewer lines alone aren't a payoff.
- **Calibrate severity** — A simpler design is a **Suggestion** (or design option), not a **Blocker**, unless the current complexity breaks a requirement, introduces a concrete failure mode, or adds unneeded scope.
