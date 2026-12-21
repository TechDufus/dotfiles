---
description: Never bypass git hooks, CI, or another person's remote history
condition:
  - '\bgit\b[^\n]*\s--no-verify\b'
  - '\bgit\s+commit\b[^\n]*\s-[a-zA-Z]*n[a-zA-Z]*\b'
  - '\bgit\s+push\b[^\n]*\s(?:--force(?!-with-lease)\b|-f\b)'
  - '(?i)\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]'
  - '\bHUSKY=0\b'
  - '\bSKIP=\S+[^\n]*\bgit\s+commit\b'
scope: "tool:bash"
interruptMode: tool-only
---

This command skips a check or rewrites remote history.

- **Hooks:** a failing hook is a finding. Fix what it reports. NEVER use `--no-verify` or `-n`, `HUSKY=0`, or `SKIP=` to commit past it.
- **CI:** NEVER add `[skip ci]` or similar markers to dodge a failing or slow pipeline.
- **Force push:** only `--force-with-lease`, only on a branch you own, and only after the user approves the push.

If a hook or check is actually wrong, say so and propose the fix to the hook itself.
