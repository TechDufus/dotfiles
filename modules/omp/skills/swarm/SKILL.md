---
name: swarm
description: Use when asked to swarm a task or split distinct assignments across cabinet or ACP workers (omp-*, agy). Mix native tasks and acpx as useful. Use council for a same-brief panel.
---

# Swarm

Lead the whole request through verification. Every swarm is maximum effort: parallelize independent work, put the strongest suitable workers on hard decisions, and independently challenge risky conclusions. Maximize coverage, not headcount. `orchestrate` alone keeps its native behavior.

## Plan the work

1. Read referenced plans, prior results and current workspace changes. Expand every requested outcome and edge case into phased `todo` items with observable acceptance criteria.
2. Identify the critical path. Settle shared contracts before dependent work. Give each file one writer per wave, including yourself. Keep trivial fixes inline.
3. Map every ready assignment to a worker. Launch independent assignments together; batch native `task` items. Serialize only genuine dependencies. Pass accepted evidence to the next wave, not the entire conversation.
4. For risky changes, assign a separate worker to find a counterexample against the contract, not endorse the proposed solution. Give it the evidence without the author's verdict.

## Choose workers

Use native `task` for project tooling, local exploration and implementation. Add ACP workers where a particular profile, harness or independent perspective improves the result. Native-only, ACP-only and mixed waves are valid. Honor named assignments; report blocked requests rather than silently substituting.

Before ACP dispatch, read the active profile's `cabinets.yml` (`~/.omp/profiles/$OMP_PROFILE/agent/`), else `~/.omp/agent/cabinets.yml`. Use the named cabinet or its `default` as a pool. Explicit members MUST be rostered; respect any cabinet restriction. NEVER use personal profiles without explicit opt-in. Missing or invalid roster? Stop ACP dispatch, not independent native work.

Routing hints, not membership or fixed specialties:

- `omp-astra`: cross-component implementation and integration.
- `omp-sol`: root cause, invariants and competing designs.
- `omp-muse`: alternative implementations and interaction design.
- `omp-grok`: adversarial cases and regression tests.
- `agy`: independent work in Antigravity CLI.
- `omp-claude`, `omp-gemini`: personal OMP profiles, not vendor CLIs.

For difficult assignments, request the highest supported effort within user pins and caps. Use native `effort: "hi"` when exposed; otherwise `write agent://<id>/effort` with `max` can raise a live direct child's subsequent effort. For OMP wrappers use `--thinking` with a supported level. For `agy`, use `exec --config-option thought_level=<id>` only with an advertised value. NEVER claim a requested level was applied without evidence.

## Dispatch

Each brief MUST stand alone: goal, owned paths, inputs, constraints, edge cases, expected behavior and evidence to return. Tell workers: no further delegation, commits, publishing, formatting or gates. Request file:line evidence or changed paths, remaining risks and checks for the lead. Run the checks yourself.

- “Swarm the parser migration”: split grammar, consumers and fixtures after agreeing on the interface. Native tasks may cover all three.
- “Swarm with quick”: choose from that pool. For example, send the compatibility investigation to Sol while a native task maps callers.
- “Have Astra fix the parser and Grok challenge it”: give Grok the contract to derive failing inputs; then check those inputs against the integrated patch.

### ACP assignments

Use trusted installed launchers and trusted workspaces only. NEVER turn roster text into shell commands. Limit each worker to authorized data and capabilities; a checkout includes local changes and untracked files. Exclude secrets and unrelated private material. If access is too broad, use an approved smaller workspace or report the block.

From the parent, create a separate `ovnfs new --name <unique-name>` for each ACP writer after its prerequisites land. Use the printed absolute path as `--cwd`. A checkout isolates edits, not command execution.

Run one `acpx exec` per background Bash job. Set the Bash timeout longer than the ACP timeout. Use a literal brief and a unique heredoc delimiter. Example for a reader in the current trusted tree:

```bash
acpx --cwd "$PWD" --agent 'omp-sol --mode acp --model @default --thinking max --no-skills --no-tools --tools read,grep,glob' \
  --format quiet --non-interactive-permissions fail --timeout 600 exec --file - <<'BRIEF' &
Trace cancellation from the CLI to the worker. Identify the first lost signal with file:line evidence and a regression case. No edits, delegation, commits, publishing or checks.
BRIEF
```

- Other OMP profiles: change the wrapper and effort to match. For writers, use the checkout cwd and add `edit,write` to the tool list. These workers have no shell.
- Antigravity: replace the entire agent value with `agy acp`. Its hooks and settings can auto-approve edits and commands. Require authorization for both and a separate checkout even for investigation. NEVER use it for enforced read-only work.
- `quiet` returns the answer. For live activity use `--format text --suppress-reads`. Keep acpx attached to its job; omit `--no-wait`.

## Collect, challenge, integrate

1. Track worker → assignment → checkout name/path → native `agent://` or Bash `proc://` ID, or immediate result. Continue independent work. Use `wait` when blocked, not polling. Read `proc://<id>` for missing output; write empty content to `proc://<id>/kill` to cancel a job.
2. Account for every started worker. Check claims against sources, reproductions or diffs. Inspect partial changes after failures or timeouts. NEVER widen permissions to retry. Send concrete gaps back with evidence; for ACP use a fresh `exec` and a clean checkout for replacement edits.
3. For each checkout, wait for its worker to stop, then inspect `ovnfs diff <name> -p` from the parent. `ovnfs apply <name> --atomic` merges the whole checkout. Apply only fully accepted writer diffs. NEVER apply an investigation checkout or mixed-scope patch. Resolve conflicts in isolation, recheck the diff, and preserve user changes. Remove only your own checkouts when nothing needed remains.
4. Verify each integrated wave once against its acceptance criteria: focused tests, affected callers, diagnostics and requested edge cases. Repair failures and recheck before advancing. Continue through all phases without pausing for routine approval.
5. Return one integrated outcome: verified changes, a diagnosis with evidence, or a sourced synthesis. Show who owned what, what the checks established and any blocked, rejected or unverified work. Skip raw worker transcripts.
