---
description: Refresh snapshots or goldens only for an intentional behavior change you can name, never to get green
condition:
  - '--update-snapshots?\b'
  - '\b(?:jest|vitest|bun\s+test)\b[^\n]*\s(?:-u|--update(?:Snapshots?)?)\b'
  - '\bcargo\s+insta\s+(?:accept|review)\b'
  - '\bINSTA_UPDATE=(?:always|1)\b'
  - '\bgo\s+test\b[^\n]*\s-+update\b'
  - '(?i)\bUPDATE_(?:GOLDENS?|SNAPSHOTS?|EXPECT|FIXTURES)=1\b'
  - '--snapshot-update\b'
  - '--force-regen\b'
scope: "tool:bash"
interruptMode: tool-only
---

You are about to overwrite snapshots or goldens. That turns every current failure into the new expected output, real regressions included.

Before you run it:

1. Read the failing diff. Name the user-visible behavior that changed and why.
2. Confirm the change is intentional and comes from this task, not from a regression.
3. Narrow the refresh to the tests that cover that behavior, not the whole suite.

After you run it, review the regenerated files the way you review code, and state in your reply which behavior changed. NEVER refresh goldens to make an unexplained failure pass.
