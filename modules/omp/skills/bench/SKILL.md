---
name: bench
description: Measure and compare real before/after performance, latency, memory, or quality with the bench tool; inspect saved runs or visualize tabular results.
condition: Use when benchmarking changes, checking whether an edit improved or regressed performance or quality, comparing revisions, or visualizing result tables with Bench.
---

# Bench

Capture real, comparable measurements and retain them with the `bench` tool. Never invent samples, pool distinct scenarios as repeats, turn missing observations into zero, or hide quality regressions.

1. **Reuse existing evidence first.** Run `bench history` (or `show` / `compare` / `export`) before executing new measurements so you do not rerun unchanged baselines.
2. **Isolate and keep checks cheap.** Use isolated temp/`HOME`/`XDG` directories and local fixtures or micro-benchmarks. Ask before running costly, paid, network-heavy, or shared-state workloads, and never provision a live machine during measurement.
3. **Hold conditions constant.** Compare baseline and candidate under the same `suite`, `dataset`, `environment`, `unit`, `direction` (`higher` | `lower`), and pre-chosen `minDelta`. Warm up first, then interleave independent trials (`n >= 7` per arm so Bench's 95% median interval can reach a conclusive verdict). Pair speed or cost with correctness/quality checks where relevant.
4. **Record clean metadata.** Pass short non-sensitive IDs (`[A-Za-z0-9._:+%-]`) and the measured Git SHA as `revision` when known. Never place secrets, prompts, log lines, or user data in labels.
5. **Tables without history.** Use `bench visualize` for ad-hoc CSV, TSV, Markdown, or JSON tables that should not enter measurement history.

Interactive command surface (column 0): `/bench` opens the dashboard; subcommands (`visualize`, `record`, `run`, `history`, `show`, `compare`, `export`, `setup`, `close`, `help`) autocomplete with Tab and run locally without spending a turn.
