---
name: prompt-authoring
description: Write or edit anything a model reads (AGENTS.md, RULES.md, omp rules, skills, slash commands, agent definitions, tool descriptions, robomp fragments). Covers where guidance belongs, prompt style, tool-prompt anatomy, and evidence-based pruning.
---

# Prompt Authoring

Adapted from can1357/oh-my-pi `.omp/skills/system-prompts` and `tool-prompt-optimization` (MIT; see `LICENSE`). For density and token cuts, also read `skill://semantic-compression`.

## 1. Put guidance where it belongs

Choose the narrowest surface that reliably fires. Every global always-on line costs tokens in every session, in every repo.

| Guidance | Surface | Lives in |
|---|---|---|
| A preference or safety rule that must hold in every session | sticky rule | `~/.omp/agent/RULES.md` (global) or `<repo>/RULES.md` |
| Repo facts: commands, layout, where policy lives, banned APIs, test runner, changelog, release | context file | `<repo>/AGENTS.md` |
| A recurring mistake visible in output or tool arguments (regex or AST pattern) | TTSR rule with `condition`/`astCondition` + `scope` | `~/.omp/agent/rules/` or `<repo>/.omp/rules/` |
| Reference the agent should pull in for one kind of task | rulebook rule (`description` only) | same dirs |
| A multi-step workflow or deep domain doctrine | skill | `~/.omp/agent/skills/<name>/SKILL.md` or `<repo>/.omp/skills/` |
| A repeatable maintainer procedure started by a person | slash command | `~/.omp/agent/commands/` or `<repo>/.omp/commands/` (a repo command overrides a global one of the same name) |
| A role with its own model, tools, or output contract | agent definition | `~/.omp/agent/agents/` or `<repo>/.omp/agents/` |
| Bot policy for robomp | fragments | `<repo>/.omp/robo/{philosophy,triage_rules,pr_review_rubric,release_notes}.md` + `build.toml` |

Global = true in every repo you touch. If a rule needs a repo's command, path, or label name, it's project guidance: put a placeholder in a template, not a global file.

Before adding anything: `omp ttsr list` shows the built-in style rules; don't restate them. The default omp system prompt already covers clean cutovers, contract-only tests, verification, and no stubs; NEVER duplicate those either. The same goes for `WATCHDOG.md`: the default advisor prompt already watches for drift, premature "done", thin verification, and local workarounds.

**Skill frontmatter:** only `name` and `description` reach the model, and the description sits in every session's skill index. Put the when-to-use trigger in the description and keep it near 200 characters. omp ignores other keys such as `condition` for skills, so a trigger placed there is invisible.

## 2. Normative language

RFC 2119 keywords in all caps, no bold. The all-caps form is the marker.

| Keyword | Meaning | Replaces |
|---|---|---|
| MUST / REQUIRED | absolute requirement | "always", "make sure", "ensure" |
| NEVER (= MUST NOT) | absolute prohibition | "do not", "don't" |
| SHOULD / RECOMMENDED | strong preference; known tradeoff allowed | "prefer", "it's best to" |
| AVOID (= SHOULD NOT) | strong discouragement | "try not to" |
| MAY / OPTIONAL | truly optional | "can", "you could" |

- Use the keywords in prescriptive prose only. NEVER apply them to factual descriptions, code, examples, schemas, or template syntax.
- Pair a non-obvious prohibition with the positive alternative. `NEVER X` alone is fine when Y is obvious.

## 3. Structure and positioning

- Tags mean exactly their name: `<critical>`, `<stakes>`, `<communication>`, `<completeness>`, `<yielding>`, `<workflow>`. NEVER invent ornamental tags (`<north-star>`, `<directives>`).
- Models retain the start and end of a prompt best; the middle degrades. Put critical constraints at both edges and reference material in the middle.
- In prompts over ~150 lines, repeat the most important `<critical>` rule at the end.
- Name the verification path (test, lint, typecheck command). NEVER write "review your work".

## 4. Density

- One claim per bullet. Tactical bullets are 5–12 words; go longer only when every clause constrains behavior.
- `X? Y.` replaces "If X, then Y." Use `→`, `=`, `A..B`.
- Give reasoning only when it changes the decision.
- A bold lead names the rule; NEVER restate it in the body.

```
Bad:  - **Never fabricate anchors.** Anchors are content hashes, not arbitrary suffixes. If the anchor is not in your last read output, issue another read.
Good: - **NEVER fabricate anchors.** Missing? Re-read.
```

Keep in full: factual reference, worked examples, and the first use of a non-obvious term.

## 5. Voice

Direct, imperative, second person. No hedging, apology, politeness padding, bribes, closing summaries, or time estimates.

These don't work: "be efficient with tokens" (causes early abandonment); explicit chain of thought on reasoning models; few-shot examples on frontier models for clear tasks; self-critique without external feedback.

## 6. Tool, command, and rule anatomy

Teach *when and why* to use something and its input shape. NEVER explain internal machinery the agent can't act on.

1. A one-line purpose, in the agent's vocabulary.
2. The input grammar or arguments, with concrete syntax.
3. 3–8 worked examples. An example is the explanation; the model copies the last example's shape, so end on the canonical one.
4. Failure shapes the agent can fix itself (stale input, missing field). Leave out failures the tool recovers silently.
5. WRONG/RIGHT pairs only for mistakes that actually cost retries.
6. A `<critical>` recap of 3–6 lines for agents that skip the body.

Leave out: implementation file or function names, retry and fallback internals, telemetry, version history, deprecated parameters.

## 7. TTSR rules

```yaml
---
description: one line; shown in `omp ttsr list` and the rulebook
condition:                 # regex; a leading (?i)/(?m)/(?s) becomes a flag
  - 'pattern'
astCondition: 'ast-grep pattern'   # optional; matches finalized edit/write snapshots
scope: "tool:edit(*.go), tool:write(*.go)"   # or text, thinking, tool, tool:bash
interruptMode: tool-only   # always | prose-only | tool-only | never
repeatMode: after-gap      # once | after-gap | always
---
Body: what happened, why it matters, what to do instead, allowed exceptions.
```

- `interruptMode: tool-only` stops a bad bash command or edit before it lands. `never` delivers a passive reminder after the tool result; use it when legitimate uses are common.
- A `condition` written as a file glob turns into edit/write scope plus a catch-all; prefer an explicit `scope`.
- Test every rule: `omp ttsr test --rule <file> --source tool --tool <edit|bash> --path <file> '<snippet>'`. Run one positive and one negative sample, and check the `--json` result.
- Scan a repo for existing violations before enabling a rule there: `omp ttsr scan -r <file> <dir>`.

## 8. Prune with evidence

- Before deleting a line from any prompt, `git blame` it and read the commit or issue. Many lines are scar tissue from a real incident; keep those.
- A line a model can predict from the tool's name and schema is a prune *candidate*. Delete it only after blame shows no incident.
- Change one prompt at a time and measure on the same tasks before and after (`skill://bench`).

## Checklist

- The surface matches the table in §1; nothing duplicates built-in rules or the default system prompt.
- Skill descriptions carry the trigger; no `condition` key.
- RFC keywords in caps; no ornamental tags; critical rules at both ends.
- Bullets stay short; examples are runnable; the canonical example comes last.
- Rules are tested with `omp ttsr test` on a positive and a negative sample.
