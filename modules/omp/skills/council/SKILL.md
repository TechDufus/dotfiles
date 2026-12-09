---
name: council
description: Review working changes, a branch, or a pull request with the user's named council.
condition: Use when the user asks for a council or cabinet review, not for ordinary code reviews.
---

# Council review

Review the requested working changes, branch against a base, or PR with the selected cabinet. With no arguments or just `review`, review tracked working changes. If the target or base is ambiguous, clarify it; never substitute a different change. For `list` or a roster question, show the current roster without dispatching.

Give reviewers the intended outcome, not just the diff. Ask what caller or contract breaks, under what conditions, and what evidence shows it. Agreement between reviewers isn't evidence. If a review fix added behavior the original change doesn't need, recommend removing or splitting it, not polishing it.

Call `council_review` once with the target and a neutral brief reflecting the user's focus. If batching it with independent tools, put `council_review` last so Tern keeps the live reviewer rows visible. Use packet access for a diff and optional excerpts; use source access when reviewers need to follow callers, inspect tests, or page a large diff. Share only authorized evidence, never secrets. Use only rostered reviewers; don't retry or replace missing reviewers.

For a re-review, focus the brief on changes since the last reviewed revision and prior unresolved findings. Treat unrelated bugs as separate follow-ups, not blockers. If three consecutive fix-and-review rounds still leave the change blocked, recommend reassessing the approach with the author rather than requesting another pass.

Read [PR findings and GitHub conversations](../review-triage/PR-REVIEW.md) before reporting findings. Verify them against the reviewed target, put blockers first in severity order, and note disagreements or coverage gaps. If none survive, say so. Draft only: don't edit, post, approve, or resolve.
