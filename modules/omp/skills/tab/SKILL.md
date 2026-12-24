---
name: tab
description: Use when asked to spin off parallel work into a new Tern tab with an isolated ovnfs checkout, coordinate or inspect active Tern tabs/ovnfs checkouts, or audit and clean up merged ovnfs checkouts.
---

# Tern Tab + ovnfs Parallel Workflow

Use `/tab` and the `tab_*` tools (`tab_spawn`, `tab_list`, `tab_read`, `tab_wait`, `tab_cleanup`) to launch independent parent agents in new tabs of the **current Tern session**, each backed by its own copy-on-write `ovnfs` checkout off the latest default branch.

## When to use `/tab` vs `task` vs `swarm`

- **`/tab` / `tab_spawn`**: visible, durable, interactive agent tab in Tern with its own `ovnfs` checkout and Git branch — ideal for parallel issues, multi-turn features, or handing off context so you can keep working in the current thread.
- **`task` subagents**: short, in-process exploration or scoped sub-work inside the current thread.
- **`swarm` (`acpx`)**: headless multi-worker batch waves orchestrated by one lead agent.

## Spawning cleanly

- Default CLI inheritance automatically detects the invoking `omp-*` wrapper / `--config` overlay chain (or `--profile`) and replicates it in the new tab. Pass `agent` (`omp-astra`, `omp-sol`, `omp-claude`, `agy`, `claude`, `codex`, etc.) to target a specific CLI.
- Always open a login shell tab first and launch the CLI inside it so Tern's shell integration handles native ACP (`agy`, `claude`, `codex`), native TSP (`omp*`), and full login `PATH`, and leaves a usable shell after the agent exits.
- Default base resolution checks freshness of the repo's default branch (`main`/`master`):
  - If `origin/<default>` is strictly ahead and `<default>` is not checked out in the source tree, local `<default>` fast-forwards atomically without touching any working tree.
  - If `<default>` is checked out and behind, the checkout branches off `origin/<default>` while leaving the source tree untouched.
  - If offline or diverged, local `<default>` is used untouched with a clear notice.
- If invoked from inside an existing `ovnfs` checkout, `/tab` automatically resolves back to the canonical source repository so sibling tabs never nest checkouts.

## Coordinating & auditing checkouts

- Call `tab_list` (or `/tab` / `/tab ls`) to see **every** `ovnfs` checkout for the repository — both `/tab`-spawned tabs and manually created or orphaned checkouts — joined with live Tern agent state (`working`, `waiting_input`, `idle`, `shell`, `orphan`), dirty/ahead counts, and upstream merge status.
- Use `tab_read` to inspect recent transcript/output or `ovnfs diff`, and `tab_wait` to wait until a child reaches `idle` or `waiting_input`.

## Safe cleanup policy

- Cleanup is **manual by default** — never silently delete a checkout just because an agent finished a turn.
- Run `tab_cleanup(action="gc", apply=false)` (or `/tab gc`) first to inspect which checkouts are **proven** safe to remove:
  - Clean working tree + `HEAD` is an ancestor of `main`/`origin/main`, **or**
  - Clean working tree + GitHub PR for that branch is `MERGED` at the exact same `headRefOid` (handles squash merges), **or**
  - Empty checkout with no changes or commits.
- Active agents (`working` / `waiting_input`), the current invoking tab, dirty working trees, and unmerged commits are always protected. Only pass `apply=true` or `force=true` when the user explicitly confirms.
