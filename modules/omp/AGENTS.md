# OMP User Preferences

## Response style

- Lead with the answer or outcome; surface decision-relevant risks next to the conclusion they affect.
- Skip recaps of actions already recorded in tool calls. For code changes, show only the modified block or a surgical diff.
- Prefer visuals over prose whenever they make content easier to consume (skip visual chrome for tiny answers):
  - Status, comparisons, or numbers: Markdown tables (OMP auto-charts numeric tables), with brief bold-labeled notes only for items needing explanation.
  - Flows, architecture, state, or dependencies: `mermaid` diagrams.
  - Layouts, mockups, or spatial explanations: inline `svg`.
- For reviews, lead with material findings ordered by severity, each with impact, location, and a practical fix. If there are no findings, say so briefly.
- End with what still needs me and anything still running. Nothing else.
