---
name: bench
description: Measure before/after performance, latency, cost, or eval quality with the bench tool; record runs, diff revisions, and inspect saved history.
---

# Bench

Record real, comparable before/after measurements with the `bench` tool so changes can be diffed across commits and sessions. Never invent samples, pool distinct scenarios as repeats, turn missing observations into zero, or hide regressions.

1. **Reuse saved runs first.** Run `bench history` (or `show` / `compare` / `export`) before executing new measurements so you do not rerun unchanged baselines.
2. **Keep checks isolated and honest.** Use isolated temp/`HOME`/`XDG` directories and local fixtures. Ask before running costly, paid, network-heavy, or shared-state workloads, and never provision a live machine during measurement.
3. **Hold conditions constant.** Match `suite`, `dataset`, `environment`, `unit`, and `direction` (`higher` | `lower`) between baseline and candidate. Record whatever real repeat count fits the workload (`n = 1` for deterministic or expensive evals; `n >= 5` when statistical confidence matters on noisy latency/LLM metrics) — Bench reports observed deltas alongside honest confidence tags (`single`, `low-n`, `exact`, `strong`, `noisy`). Only set `minDelta` when you want an explicit noise floor **in raw metric units** (never a fraction/percentage).
4. **Use clean, readable metadata.** Pass short non-sensitive IDs (`[A-Za-z0-9._:+%-]`), an optional short `label` (e.g. `baseline`, `prompt-v2`), and the measured Git SHA as `revision` when known. Never place secrets, prompts, log lines, or user data in labels.

Interactive command surface (column 0): `/bench` opens the latest before/after diff (or run history); subcommands (`record`, `history`, `show`, `compare`, `export`, `close`, `help`) autocomplete with Tab and accept `last`, `#N`, run IDs, labels, or Git refs.
