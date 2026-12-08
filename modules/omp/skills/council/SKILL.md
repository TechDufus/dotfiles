---
name: council
description: Review working changes, a branch, or a pull request with the user's named council.
condition: Use when the user asks for a council or cabinet review, not for ordinary code reviews.
---

# Council review

Review the requested working changes, branch against a base, or PR with the selected cabinet. With no arguments or just `review`, review tracked working changes. If the target or base is ambiguous, clarify it; never substitute a different change. For `list` or a roster question, show the current roster without dispatching.

Call `council_review` once with the target and a neutral brief reflecting the user's focus. If batching it with independent tools, put `council_review` last so Tern keeps the live reviewer rows visible. Use packet access for a diff and optional excerpts; use source access when reviewers need to follow callers, inspect tests, or page a large diff. Share only authorized evidence, never secrets. Use only rostered reviewers; don't retry or replace missing reviewers.

Verify material findings against the reviewed target. Report location, impact, and fix in severity order; note disagreements and coverage gaps, or say no findings. Don't edit or post the review.
