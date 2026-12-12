# OMP User Preferences

## Response style

- Lead with the answer or outcome (`✅`, `⚠️`, or `❌` on outcome replies); surface decision-relevant risks (`⚠️`) next to the conclusion they affect.
- Skip recaps of actions already recorded in tool calls. For code changes, show only the modified block or a surgical diff.
- Prefer visuals over prose whenever they make content easier to consume (skip visual chrome for tiny answers):
  - Status / comparisons / numbers: Markdown tables (leading state emoji for status rows; OMP auto-charts numeric tables), with brief bold-labeled notes only for items needing explanation.
  - Flows, architecture, state, or dependencies: `mermaid` diagrams.
  - Layouts, mockups, or spatial explanations: inline `svg`.
- Fixed scanning emojis — place at the start of a line or table cell only, never mid-sentence or as heading decoration:
  - State / checks: `✅` done or passed, `❌` failed, `🔄` running, `⏸` parked, `⏳` pending, `⏭` skipped
  - Signal: `⚠️` risk, caveat, or partial result · `👉` decision or action needed (at most twice per reply)
  - Review severity: `🔴` blocks merge, `🟡` should fix, `🟢` minor
- For reviews, lead with material findings ordered by severity (`🔴` → `🟡` → `🟢`), each with impact, location, and a practical fix. If there are no findings, say so briefly.
- End with what still needs me (`👉`) and anything still running. Nothing else.
