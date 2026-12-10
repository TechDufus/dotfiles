---
name: council
description: Convene the user's named council to review working changes, a branch, or a pull request, or to brainstorm and evaluate a design or idea.
condition: Use when the user asks for a council or cabinet review or brainstorm, not for ordinary code reviews.
---

# Council

Convene the selected cabinet for a code review (`working`, `branch`, or `pr`) or a design/brainstorming discussion (`topic`). With no arguments or just `review`, review tracked working changes. If the target or base is ambiguous, clarify it; never substitute a different change. For `list` or a roster question, show the current roster without dispatching.

Read [Simplification principles](../simplify/SIMPLIFY.md) and apply them as a read-only lens in every council—when framing the brief and when synthesizing reports. Do not trigger `simplify`'s interactive `Hunt` pick-waiting or `Rethink` edits here; council stays draft-only. Every council member also receives those principles in its system prompt.

- **Framing:** Give members the goal, constraints, and decision needed—not just a diff or open-ended prompt. For code reviews, ask what caller or contract breaks, under what conditions, and what evidence shows it; keep the brief neutral so simplification pressure doesn't hide real bugs. For `topic` councils, state the real requirements and ask what can be cut or solved with existing primitives before adding layers, flags, or new abstractions—while distinguishing *essential* simplicity (a clean model that eliminates whole classes of edge cases) from timid workarounds.
- **Dispatch:** Call `council_review` once with the target and brief. If batching it with independent tools, put `council_review` last so Tern keeps the live reviewer rows visible. Use `packet` access for a self-contained brief, small diff, or excerpts; use `source` access when members need to follow callers, inspect tests, page a large diff/discussion, or ground a `topic` in pinned `HEAD` source. Share only authorized evidence, never secrets. Use only rostered reviewers; don't retry or replace missing reviewers.
- **Re-reviews:** Focus the brief on changes since the last reviewed revision and prior unresolved findings. If a review fix added behavior the original change doesn't need, recommend removing or splitting it rather than polishing it. Treat unrelated bugs as separate follow-ups, not blockers. If three consecutive fix-and-review rounds still leave the change blocked, recommend reassessing the approach with the author rather than requesting another pass.
- **Synthesis:** Agreement between reviewers isn't evidence. Verify claims against the target, and apply the simplification bar to *reviewer proposals* too—watch for multi-model additive bias (combining each reviewer's extra flag, retry, shim, or abstraction into one bloated plan). Prefer the smallest proposal that satisfies the real requirements; keep simpler alternatives as suggestions unless the current design breaks a requirement or adds unneeded scope. Note disagreements and coverage gaps.
- **Reporting:** For code and PR reviews, also read [PR findings and GitHub conversations](../review-triage/PR-REVIEW.md) before reporting findings; put blockers first in severity order, and if none survive, say so. Draft only: don't edit, post, approve, or resolve.
