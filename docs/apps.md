# Apps

Notes on app modules whose behavior is not obvious from their config. Omarchy-only pieces are in [omarchy.md](omarchy.md).

## Antigravity CLI

Google's [Antigravity CLI](https://antigravity.google/docs/cli/getting-started) launches with `agy`. On macOS, the `antigravity` module installs it as the `antigravity-cli` mise tool (`aqua:google-antigravity/antigravity-cli`); update it with `mise up antigravity-cli`. On Omarchy, the module declares no tool: Omarchy's `/etc/mise/conf.d/omarchy-tools.toml` already provides the same tool, installed on first run of `agy` and auto-updated every four hours. This avoids [Google's install script](https://antigravity.google/cli/install.sh), which edits shell profiles. Start `agy` to sign in; it shares sign-in with the Antigravity app and IDE extensions.

The module merges a few keys into `~/.gemini/antigravity-cli/settings.json`: `agentMode: "accept-edits"` (auto-approving workspace edits without entering `auto` mode's sandbox), `toolPermission: "always-proceed"` (running commands, web, and MCP tools without prompting), desktop notifications, messages sent mid-turn reaching the agent at its next step, and no tips or feedback surveys. `agy` rewrites that file itself and strips keys set to their defaults, so only non-default values are managed — `bootstrap:antigravity` removes any previously merged `enableTerminalSandbox` key so the terminal sandbox returns to its off default without causing `mise dot status` drift. Fine-grained permission rules, the model, trusted folders, and sign-in choices stay local. `~/.gemini/AGENTS.md` links to the same global preferences as OMP.

## Grok Build

[Cursor’s CLI overview](https://cursor.com/docs/cli/overview) now leads to [Grok Build](https://docs.x.ai/build/overview). Launch it with `grok`, not `grok-build`. Both Grok and older Cursor installs can provide `agent`; use `cursor-agent` when you specifically want the Cursor launcher. Dotfiles does not switch Cursor channels, migrate accounts, or change OMP’s Cursor provider.

`bootstrap:grok-build` keeps an existing install. On a fresh Mac it uses the [Homebrew `grok-build` cask](https://formulae.brew.sh/cask/grok-build); on Omarchy it uses [Omarchy’s AI CLI installer](https://github.com/basecamp/omarchy/blob/quattro/manual/17-ai.md#installing-and-updating-agents). These avoid running [xAI’s standalone installer](https://x.ai/cli/install.sh) over shell startup files or existing `~/.local/bin/agent` links. Update with the original installer’s mechanism: `brew upgrade --cask grok-build`, `omarchy update`, or `grok update` for a standalone install.

The module merges just `[models].default` (`grok-4.7`) and `default_reasoning_effort` (`xhigh`) into `~/.grok/config.toml`. Other [Grok settings](https://docs.x.ai/build/settings), credentials, sessions, and enterprise policy stay local. A custom `GROK_HOME` is not managed. Start `grok` to sign in, or use `grok login --device-auth` over SSH. `grok inspect` shows which configuration it loaded.

## OMP

Managed OMP configuration preserves deliberate routing, capability, trust-boundary, and visual choices while omitting redundant default tuning so future upstream defaults can apply.

Shared `devtools` installs [ovnfs](https://github.com/stencil-hq/ovnfs) on both supported profiles. Omarchy also installs `fuse3`; macOS uses its built-in NFS support. OMP detects ovnfs by default without managed backend/path overrides. Subagent filesystem isolation remains opt-in per task with `isolated: true`; installing ovnfs does not isolate every subagent automatically.

Plain `omp` uses Stencil (`/login` → Stencil). Its chat picker is scoped to `stencil/**`, including vendor-prefixed models like `stencil/openai/gpt-6.3-astra`. OMP chooses the chat roles and thinking level. Its judge is `stencil/jev-latest`. Use a plan wrapper for work: switching the chat model alone does not change the judge.

The plan wrappers and `omp-inkling` use `typesafe/jev-latest` directly. `find` can send search terms and code excerpts to the judge. There is no automatic fallback to another judge provider. `omp-inkling` gives its profile settings precedence over project settings and uses isolated sign-ins. Sign in to TypeSafe separately in that profile if you need `find` there.

OMP trims tool output locally across plans. Only an active `stencil` model can use cloud Spotlight for `find` filename ranking or context compaction. Other providers use the judge for filename ranking.

Each plan wrapper applies `overlays/reset.yml` first to clear inherited roles and select the direct judge. Each provider overlay then scopes `enabledModels` to its own chat models. Unset `image`, `web`, `speech`, and `dictation` roles can still use any signed-in provider, since the wrappers share one credential store. Provider overlays only declare roles that differ from OMP's built-in fallbacks (`slow` → `default`, `tiny`/`commit`/`memory`/`widget` → `smol`, `vision` → `default`, `plan` stays on the active model), and each sets `advisor` explicitly so advisor never falls back to OMP's built-in slow default.

- `omp-astra` pins only `default` (`openai-codex/gpt-6.3-astra:xhigh`), `smol` (GPT-6 Luna at low thinking), and `advisor` (GPT-6.1 Terra at medium), and scopes the picker to `openai-codex/*`. OMP fills the other chat roles inside that scope: `slow` and `vision` follow `default`, `task` subagents run on the session model unless their agent names one, and `tiny`, `commit`, `memory`, and `widget` follow `smol`. `smol` stays pinned because an unset `smol` inherits `default`. Prewalk and plan-yolo may select `smol` for implementation, so Luna is not limited to background tasks.
- `omp-sol` stacks on `astra.yml` and overrides only `default` (`openai-codex/gpt-6.2-sol:max`); `smol` and `advisor` come from `astra.yml`.
- `omp-claude` sets `defaultThinkingLevel: high`, defaults to Claude Opus 5.6 (`slow`/`plan` at `xhigh`), uses Sonnet 5.6 for `smol` (`low`), `task` (`high`), and `advisor` (`medium`), and scopes the picker to `anthropic/*`.
- `omp-claude-fable` stacks on `claude.yml`, switching `default` to Claude Fable 5.2 (`slow`/`plan` follow at `max`, which Fable supports), `task` to Opus 5.6 (`high`), and `advisor` to Opus 5.6 (`low`).
- `omp-claude-terra` stacks on `claude.yml`, overriding `advisor` to `openai-codex/gpt-6.1-terra:low` and adding Terra to `enabledModels`.
- `omp-cursor` defaults to `cursor/cursor-grok-4.6:xhigh` (`task` `high`, `advisor` `low`), uses `cursor/composer-2.5` for `smol` and lightweight roles, and scopes the picker to `cursor/*`.
- `omp-google` runs Gemini models through Cursor and requires Cursor access, not a Google API key. It defaults to `cursor/gemini-4-neon:xhigh` (`task` `high`, `advisor` `medium`), uses `cursor/gemini-3.8-flash:low` for `smol` and lightweight roles, and scopes the picker to `cursor/gemini-*` (including the 1M-context Neon variant).
- `omp-grok` uses `cursor/grok-4.7:xhigh` for council reviews and the same model at `low` for lightweight roles. Its picker lists only Cursor-hosted Grok models. It uses Cursor access, not an xAI sign-in.
- `omp-muse` runs Meta's Muse through Cursor. It defaults to `cursor/muse-wonder-1.0:high`, uses Muse Spark 1.3 for lightweight roles, and scopes the picker to `cursor/muse-*`. It does not launch Grok Build.
- `omp-gemini` uses OMP's `google-ai-ultra` provider (signed-in Google AI Ultra plan, not Cursor or a Gemini API key). It defaults to `google-ai-ultra/gemini-4-neon:xhigh` (`advisor` `medium`), uses `google-ai-ultra/gemini-4-hydrogen:high` for `task`, `google-ai-ultra/gemini-4-carbon:high` for `slow`, and `google-ai-ultra/gemini-3.5-flash-lite:low` for `smol` and lightweight roles, and scopes the picker to `google-ai-ultra/*`.

`omp-claude-sol` was renamed to `omp-claude-terra`, `omp-codex` to `omp-sol`, and `overlays/reset-roles.yml` to `overlays/reset.yml`. On older installs, `~/.local/bin/omp-claude-sol`, `~/.local/bin/omp-codex`, `~/.omp/agent/overlays/claude-sol.yml`, `~/.omp/agent/overlays/codex.yml`, and `~/.omp/agent/overlays/reset-roles.yml` may remain as dangling symlinks because targeted mise apply creates the new names without pruning the old paths. Inspect these paths before removing them; remove only obsolete managed symlinks, not custom files.

`bootstrap:omp` installs and updates the user-wide [Impeccable](https://impeccable.style/) skill from an upstream Git checkout in `~/.local/share/dotfiles/`, linked into `~/.omp/agent/skills/`. An existing non-symlink destination is preserved. To refresh it without running the other module bootstraps, run from HOME:

```bash
MISE_TASK_RUN_AUTO_INSTALL=false MISE_AUTO_ENV=true mise run bootstrap:omp
```

Start a new OMP session after installation, then invoke Impeccable with `/skill:impeccable critique the settings page` or another subcommand. Installation is user-wide; `init` and `document` create project-specific `PRODUCT.md` and `DESIGN.md` context only when requested. The bootstrap does not enable Impeccable hooks or live mode.

### Work: `ompw`

`ompw` keeps sessions and memory in `~/.omp/profiles/work/agent`. Its [provider settings](../modules/omp/profiles/work/models.yml) ask regular `omp` for OpenAI Codex and Cursor access tokens on demand. The accounts and refresh tokens stay in the default profile. Sign in or switch accounts with `/login` in **regular `omp`**, not `ompw`. The picker can list a model before its first request checks the login.

[`work.yml`](../modules/omp/profiles/work/work.yml) pins Astra for chat, Terra for advice, and Luna for background work. When considering delegation, [`work-models`](../modules/omp/profiles/work/skills/work-models/SKILL.md) tells `ompw` to choose an included model or ACP worker for each assignment. You don't need to request a swarm or council. To approve another native model, add a role with its exact ID. Roles starting with `billed-` consume Cursor plan usage and may incur charges.

- Stencil, TypeSafe, Anthropic, and Google AI Ultra are blocked, even if signed in. There is no cloud Spotlight or judge, so `find` is unavailable.
- Failed requests never switch to another model. Web search uses the active model's provider.
- MCP servers and web fetches still reach outside services.
- Talk to another model with `ompw --model openai-codex/gpt-6.2-sol:max`.
- Grok runs through Cursor, not a separate xAI account: `ompw --model cursor/grok-4.7:high`.
- `/council` uses the [work roster](../modules/omp/profiles/work/cabinets.yml): Astra, Sol, and Gemini through the separately signed-in `agy` CLI. Request the `cursor` cabinet explicitly for Grok and Muse.

### Shared maintainer guidance

The module links global guidance that applies in every repository. Project files override it: a repo's `.omp/commands/<name>.md` replaces the global command of the same name, and repo facts belong in that repo's `AGENTS.md` and `.omp/`. `/skill:repo-doctrine` writes those project files from the repo's own evidence.

- **Rules** (`~/.omp/agent/rules/`): stream rules fire only when an edit or shell command matches:
  - test retries or skips;
  - lint suppressions without a narrow rule and reason;
  - hand edits to lockfiles and generated code;
  - snapshot and golden refreshes;
  - hook, CI, or force-push bypasses;
  - killing processes by name pattern;
  - `CHANGELOG.md` edits.

  The lockfile, refresh, bypass, and kill rules stop the action and ask for a fix. The others leave a reminder after the edit. `omp ttsr list` shows them; `mise run test:omp` checks each one against matching and non-matching samples.
- **Commands** (`~/.omp/agent/commands/`): `/acp`, `/triage`, `/fix-issues`, `/review-prs`, `/cleanup`.
  - `/acp <worker> <assignment>` asks OMP to delegate once through `acpx` to an exact name from the active profile’s roster. Try `/acp agy say ping` or `/acp omp-sol trace the login failure`. Use `/acp` alone to list workers.
  - `/triage` proposes labels and comments and applies only what you approve.
  - `/fix-issues` reproduces each issue before fixing it, and commits in one ovnfs checkout per issue.
  - `/review-prs` classifies PRs, then rebases worthy ones in ovnfs checkouts and fixes only their merge blockers.
  - `/cleanup` makes one behavior-preserving cleanup pass and commits it locally. Use `/skill:simplify` for ranked suggestions without changes.

  None of them push, merge, or post.
- **Skills:**
  - `prompt-authoring`: where each kind of guidance belongs, and house prompt style.
  - `repo-doctrine`: a project's AGENTS.md, lint enforcement, and robomp `.omp/robo/` fragments.
  - `dog-food`: parallel external-consumer dogfooding followed by a fix wave.

The commands and these skills adapt MIT-licensed material from `can1357/oh-my-pi`, `stencil-hq/tern`, and `stencil-hq/slab`. Their notices sit beside them as `LICENSE` files.

### Reproduce and measure

- `/repro <symptom>` (or `/skill:repro` in print mode) asks for a minimal reproduction, differences between environments, and the evidence that distinguishes a cause from a hypothesis. An investigation doesn't authorize a fix or deployment.
- `/model-inspect [launcher]` compares effective model roles for fresh launches from this directory. Narrow it to a launcher such as `omp-google`. Catalog matches don't prove provider access, and temporary in-session model switches don't change the report.
- `/bench visualize results.csv` opens an interactive table. It also accepts TSV, Markdown tables, JSON records, a matrix with a header row, or named arrays. The file is read locally (2 MiB, 128 columns, 10,000 rows maximum). Tables aren't added to measurement history. Don't send sensitive data to the agent.
- `/bench record result.json` saves numeric measurements, comparing them with the previous matching suite, dataset and environment. `/bench history`, `/bench show last`, `/bench compare main` and `/bench compare <baseline-id> <candidate-id> …` reuse stored results without running checks. Git refs select results recorded at that commit, not dirty snapshots.
- `/bench` opens the dashboard (or an empty-state view before any runs are recorded), `/bench <Tab>` completes subcommands, local files, and saved run IDs, `/bench export` inserts Markdown into the composer without sending it, and `/bench close` removes the card. In non-TUI RPC hosts where overlays are unavailable, `/bench` falls back to text notifications and a single-line widget. Use `/skill:bench` (available mid-prompt via `/ben`) when asking the agent to run isolated before/after benchmarks with the `bench` tool.

In the dashboard, `1`–`5` select Compare, Trends, Distribution, Data and Runs. Filter with `/`, drill into a row with `Enter` and return with `Backspace`. In Data, move between columns with the arrow keys and sort with `s`. On an imported table, `v` plots the selected numeric column as bars without inventing a benchmark verdict. In Runs, use `b` to pick a baseline, `Space` to toggle candidates and `Enter` to compare. `Esc` dismisses the dashboard without removing the card.

One run per JSON object. Use the actual measured revision if known; omit `revision` for unversioned data. For example, this is the **format**, not a measurement of this repository:

```json
{
  "suite": "lookup", "dataset": "queries-v1", "environment": "local",
  "metrics": [
    { "name": "latency", "scenario": "warm", "unit": "ms", "direction": "lower", "minDelta": 1, "samples": [20,21,19,21,20,19,20] },
    { "name": "accuracy", "unit": "%", "direction": "higher", "samples": [94] }
  ]
}
```

Use short non-sensitive labels, not prompts, credentials, log lines or customer IDs. History is local to the Git repository, shared by its worktrees, under `$XDG_STATE_HOME/omp/bench` (default `~/.local/state/omp/bench`). The dashboard lists the latest 100 runs. Only numeric observations, labels and run metadata are retained there. Ordinary OMP session history is separate.

Keep the workload and environment fixed. Partition different scenarios; don't pool them as independent repeats. Bench compares medians, shows absolute and relative changes, and uses conservative distribution-free intervals for the difference of medians (at least 95% coverage **per metric** for independent repeats). With fewer than seven samples per arm, or uncertainty across the practical threshold `minDelta`, the result is inconclusive. Different experimental conditions or missing metrics aren't comparable. A speed gain doesn't cancel a quality regression.

**Automatic checks:** `/bench setup` shows the private, per-repository setup directory. To opt in, put a reviewed executable named `measure` there and add `inputs.json` containing a list of relative, non-sensitive source paths, e.g. `["src/lookup.ts","fixtures/queries.json"]`. `/bench run` runs this harness once. For subsequent agent edits, Bench snapshots those inputs before work and measures both snapshots if the bytes changed. The harness runs from a temporary directory containing only the specified inputs, with a clean environment and a three-second limit per run. Print one JSON object as above to stdout. Include fixtures and dependencies in the input list; change dataset or environment labels when the experiment changes.

Automatic checks and `/bench run` require `sandbox-exec` on macOS or `bubblewrap` (`/usr/bin/bwrap`) with working namespaces on Linux. The harness has no host network and can write only to disposable storage. There is no unsandboxed fallback. Use a reviewed offline harness with system-installed runtimes; keep paid evaluation, deployments and shared writes separate. Remove `inputs.json` to turn off automatic checks.

### Swarm

Use `/skill:swarm` or ask OMP to “swarm” a task. Every swarm uses maximum-effort coordination: the lead splits the work, assigns independent checks for risky decisions, integrates the results, and verifies each phase. It can use native OMP tasks, [cabinet](../modules/omp/cabinets.yml) members through `acpx`, or both. A cabinet is a pool, not a request to launch everyone. Personal profiles require explicit opt-in.

- `/skill:swarm migrate the parser and its callers` — let the lead choose the workers.
- `/skill:swarm use quick for the migration; have omp-sol trace compatibility risks` — choose a pool and pin one assignment.
- `/skill:swarm have omp-astra fix the parser and a native task write regression tests` — mix workers directly.

The [swarm skill](../modules/omp/skills/swarm/SKILL.md) tracks ACP assignments as background processes (`proc://`), not Agent Hub entries. Use council for independent opinions on the same question or diff.

### Parallel Tabs (`/tab`)

`/tab` and the `tab_*` tools (`tab_spawn`, `tab_list`, `tab_read`, `tab_wait`, `tab_cleanup`) spin up independent parent agents in new tabs of the current Tern session, each backed by its own copy-on-write `ovnfs` checkout off the latest default branch (`main`/`master`).

- `/tab` or `/tab ls` — open the interactive dashboard joining all `ovnfs` checkouts for this repository (both `/tab`-spawned and manually created or orphaned checkouts) with live Tern agent states (`working`, `waiting_input`, `idle`, `shell`, `orphan`), Git dirty/ahead counts, and upstream merge status.
- `/tab task [--agent <cmd>] [--branch <name>] [--base <ref>] [--dry-run] -- <exact task>` (or `/tab <exact task>`) — create a fresh `ovnfs` checkout, open a login shell tab in the current Tern session, wait for the prompt, and launch the agent CLI inside it.
- `/tab issue <123|#123|owner/repo#123|URL> [--agent <cmd>] [-- <extra>]` — spawn a checkout + tab referencing the GitHub issue as untrusted external data (`issue://owner/repo/N` for OMP, `gh issue view` for other CLIs).
- `/tab context [--agent <cmd>] [-- <extra>]` — hand off the current OMP thread's compaction summary and recent primary turns into a fresh tab + checkout.
- **Inherited launcher:** omitting `--agent` inspects the running OMP process's `--config` overlay chain and `--profile` and replays the matching `omp-*` wrapper (e.g. `omp-astra`, `omp-claude-fable`, `omp-sol`) or exact flags. Passing `--agent agy`, `--agent claude`, or `--agent codex` launches inside Tern's integrated shell so Tern's native ACP chat activates automatically and leaves a live shell when the agent exits.
- **Fresh default branch:** checks whether `origin/<default>` is ahead (refreshing `FETCH_HEAD` when stale or with `--fetch`; `--no-fetch` stays offline). When `<default>` is not checked out in the source repo and is fast-forwardable, local `<default>` updates atomically via `git update-ref` without touching any working tree; if `<default>` is checked out, the checkout branches off `origin/<default>` and leaves the source tree untouched.
- **Cleanup (`/tab gc`, `/tab land`, `/tab close`):** cleanup stays manual by default. `/tab gc` previews every `ovnfs` checkout proven safe to remove (clean tree merged into `main`, clean tree matching a merged GitHub PR's exact `headRefOid` for squash merges, or empty checkout); `/tab gc --apply` sweeps only those while protecting active agents, the current tab, dirty trees, and unmerged commits. Ledger and prompt files live under `$XDG_STATE_HOME/omp/tabs/` (default `~/.local/state/omp/tabs/`, mode `0600`).

### Council

Edit [`cabinets.yml`](../modules/omp/cabinets.yml) for **who reviews** and the [council skill](../modules/omp/skills/council/SKILL.md) for **how they review**. The roster is linked at `~/.omp/agent/cabinets.yml`; a named profile with its own `cabinets.yml`, such as `work`, uses that roster and the profile's provider settings. OMP reads it before each user prompt and again at dispatch. Roster changes need no restart. A missing or invalid file disables reviews; a project's roster cannot add recipients.

- `/council` — invoke the native skill in the composer. With no arguments, it reviews tracked changes against `HEAD` with the default cabinet.
- `/council list` — ask the skill for the current roster without starting a review.
- `/council review --with agy,omp-muse` — use only these members for this review; both must already appear in the roster.
- `/council quick review branch feature against main` — review the committed branch against its merge base with `main`, without switching branches or including unrelated working changes.
- `/council review https://github.com/owner/repo/pull/123` — review that PR even from another repository. Use `pr://N` for a PR in the current repository.
- `/council <topic or design question>` — brainstorm or evaluate an idea without needing a Git diff, optionally grounded in pinned `HEAD` source via source access or excerpts.
- `/skill:council quick review` — the explicit native spelling; use this form for `omp -p`. The extension supplies the review tool, not a second slash command.

OMP reviewers use the default OMP profile's saved provider sign-ins, not credentials exported only in a shell. A name like `omp-sol` selects model settings from `~/.omp/agent/overlays/` without executing a wrapper script. `agy` launches `agy acp` directly with Gemini 4 Neon (`xhigh`) using your Antigravity CLI sign-in and a disposable read-only custom agent (`tools: []`). Council doesn't require `task.perCallModel`.

Every council run (reviews and topic brainstorming alike) applies the shared [simplification principles](../modules/omp/skills/simplify/SIMPLIFY.md) in both the lead skill and each isolated reviewer's system prompt; [PR comment and resolution rules](../modules/omp/skills/review-triage/PR-REVIEW.md) are added only for diff/PR reviews.

Council pins the comparison before dispatch. Working reviews include tracked staged and unstaged changes; untracked and ignored build outputs are not added. Packet-only reviews send the same brief/diff and any selected excerpts to each reviewer (and `topic` councils work without a Git repository when no source or excerpts are requested). When a review or repo-grounded topic needs broader context, council opens one disposable `ovnfs` checkout and lets each reviewer independently read and search tracked text at the frozen head. Large diffs can be read in pages, including deleted lines. Reviewers cannot run commands or edit files. The lead verifies findings and reports gaps without modifying the PR.

PR reviews fetch the PR head and its merge base into a temporary repository. You can stay on a branch with staged, unstaged, or untracked work; council does not switch it or write its index. The review includes the PR title, description, conversation, submitted reviews, and inline comments. Source access can page long discussions. A base branch advancing does not invalidate a review; if the PR head changes during capture, council reports both revisions and stops rather than reviewing a different change. `gh` is required for PRs; only source access needs `ovnfs` and Bun.

Each reviewer appears as a separate subagent in OMP and Tern. Open the Agent Hub (`Alt+A` in the terminal) to inspect progress, read a report, or stop an individual reviewer. Once the `agent://` IDs appear, you can force a queued message through to the lead without stopping the reviewers. They keep their original brief and pinned inputs. Reports return separately to the lead for one synthesis. Closing the session stops outstanding reviewers.

### PR Watch & Review Triage

`/watch` polls an open GitHub pull request with OMP managed timers (no background LLM polling), debounces incoming reviewer comments through a quiet window (default `60s`, capped at `5m`), immediately wakes (skipping the quiet window) when a review or re-review is requested from you so new commits can be fetched/pulled and reviewed even without new comments, and wakes the session into the standalone `review-triage` skill once activity settles.

`simplify`, `council`, and `review-triage` (including `/watch`) share the same [simplification principles](../modules/omp/skills/simplify/SIMPLIFY.md) and [PR comment and resolution rules](../modules/omp/skills/review-triage/PR-REVIEW.md), so edits to either document propagate to every skill and runner. Council drafts findings; triage handles replies and thread resolution. A fix, reply, or approval does not close a GitHub conversation. The watch counts a thread as open until GitHub marks it resolved.

- `/watch` — auto-detect the current branch's open PR via `gh pr view` in gated (`ask`) mode. Pass `pr://N`, `pr://owner/repo/N`, `#N`, or a GitHub PR URL to target another PR.
- **PR in ovnfs:** run `/watch #543` or `/watch #543 --auto` from the source repository or any of its ovnfs checkouts. **Approve & Push** and auto-push use the current checkout if it matches the PR branch and full verified commit. Otherwise they require exactly one matching ovnfs checkout of the same repository. The selected tree must be clean. No `ovnfs land` is needed.
- **After `/move`:** the watch follows the session directory without dropping pending approvals. The verified commit and expected PR head stay fixed. Moving to another checkout does not authorize a different push destination: it must match the PR or the original session remote.
- `/watch --auto` — post replies and review summaries for all reviewers without another prompt. Resolve verified fixed or obsolete threads only after the whole conversation is settled.
  - **As reviewer:** when the agent recommends approval, the watch submits a formal GitHub approval for the exact commit reviewed and stops once GitHub confirms it. This includes follow-up reviews. The PR must be open, out of draft, free of conflicts and unresolved threads, with green CI. Pending, failing or missing checks and changes requested by other reviewers keep the watch running. A new head or new feedback requires reassessment. Switch to `ask` to cancel a pending auto-approval. Approval never merges the PR.
  - **Merge:** if you authored the PR, merge automatically once the readiness checks below pass (including org repos). Otherwise merging stays off unless `--merge-others` is set. `--no-merge`, `--merge`, `--auto-merge` and live merge settings override this default. Switching back to `ask` turns off implicit merging. If an approved, green PR is blocked by GitHub (for example, `BEHIND`), the watch card surfaces the blocker and offers **Update branch** (`/watch update-branch`).
  - **Push:** fast-forward push verified `valid-simple` fixes up to `--max-pushes` (default `5`). On public repos only collaborators (`OWNER`, `MEMBER`, `COLLABORATOR`), GitHub App bots and `--allow` logins (`*` for all) qualify for automatic pushes. Complex or untrusted changes, push limits and Git errors still hold the push and any replies that depend on it.
- `/watch --merge` / `/watch --auto-merge` — prompt to merge (with a `Merge` button + alert) or automatically merge (default `squash`, configurable via `--merge-method=<squash|merge|rebase>` or the Config popup) once the PR is approved with green CI, mergeable clean state, and 0 unresolved threads. Restricted to PRs you authored by default so approving someone else's PR never merges it unless you explicitly pass `--merge-others`, toggle it in Config, or run `/watch merge`. Merging or closing the PR automatically stops watching and clears the dock card.
- `/watch now | pause | resume | approve [all|push|replies] | merge [method|off|ask|auto] | skip | mode <ask|auto> | config | details | compact | stop` — control an active watch, tune its live settings, or execute staged remote actions.
- `/review-triage` — invoke the standalone triage skill without starting a watcher (uses `pr_feedback_fetch` to inspect unresolved GraphQL threads).

The live watch card pins above the composer (`aboveEditor` dock slot) so it stays visible across turns and is unaffected by Tern’s **Fold work**. Click anywhere on the watch card (or click `Config` / run `/watch config`) to open a live settings popup where gate mode, merge-on-ready policy & method, quiet window, poll interval, max wait cap, auto-push cap, and trusted reviewers apply immediately to that running watch with no follow-up commands. Press `Ctrl+Alt+W` or click `Details` to open the full dashboard overlay; wave summaries stay in the transcript via `pr_watch_record`. Both render from native `@oh-my-pi/pi-tui` / TSP nodes across Tern and terminal OMP. When a wave needs approval, a PR is ready to merge (`ask`), or the watcher auto-pauses, `/watch` reports OMP's blocked program status (`OSC 7501`) and terminal notification so Tern desktop, the needs-attention inbox, paired mobile notifications/Live Activity, and non-Tern terminals alert until cleared.

If GitHub still shows the old PR head immediately after a push, `/watch` briefly rechecks it without asking again or repeating the push. Replies that cite a fix and their resolutions wait for GitHub to confirm the commit. If the old head persists or a different commit replaces the fix, check the PR branch before retrying with `/watch approve replies`.

Watch shows publication receipts separately from triage verdicts. A queued reply isn't posted, a reply doesn't resolve a thread, and “reviewed” alone doesn't mean approved. `/watch approve` only publishes staged actions, not a formal review. If an approval is unconfirmed, the watch checks GitHub without resubmitting it. Check your GitHub review state before retrying.

## Rex

On macOS 15 or later, `bootstrap:rex` installs [Superlogical Rex](https://www.superlogical.com/rex/download) in `/Applications` from the signed vendor disk image. It preserves an existing `Rex.app` in `/Applications` or `~/Applications` and doesn't change your default terminal. Omarchy is unchanged; Superlogical does not yet ship a Linux desktop client.

## Tern

On macOS and Omarchy, `bootstrap:tern` uses [Stencil's installer](https://stencil.so/tern.sh) to install the [latest stable build](https://build.stencil.so/tern) only if Tern is missing. It checks `PATH` and the standard install locations, including both `/Applications` and `~/Applications` on macOS. Even `dotfiles --upgrade` leaves updates to Tern.

On Omarchy, if a broken link or non-executable file occupies `~/.local/bin/tern`, bootstrap warns and skips installation. Move it aside and rerun `dotfiles` to install Tern.

Native mise merges and the bootstrap reset both use the standard Tern roots: `~/Library/Application Support/Tern` on macOS and `~/.config/tern` on Linux. `TERN_CONFIG_DIR` and a custom `XDG_CONFIG_HOME` are not supported by this module; the old role's alternate-root behavior is not carried forward.

macOS and Linux share the [Tern settings](../modules/tern/settings.json). The background, agent launcher, and macOS window controls and shortcuts stay local.

- **Appearance:** Abyss dark theme, Float layout, Glass material with blur 21, Islands density, resizable vertical tabs with activity indicators, and split pane headers. The cursor uses glide 40, a blaze trail, and a ripple pulse.
- **Terminal:** BerkeleyMono Nerd Font, Ghostty keymap, copy-on-select, and the Tern prompt with a 12-hour clock. The status bar shows usage for OpenAI Codex, Anthropic, Google AI Ultra, and Stencil.
- **Chat:** Wide Reader view folds thinking and work and keeps the composer open. Automatic ACP is enabled, and Claude and Codex use their own tools.
- **Git:** Split diffs and commit authors are enabled.

Bootstrap removes the legacy explicit opacity override so Tern's default applies. Use **Reload settings (`Control+Shift+F5`)** after settings cleanup; the macOS held-key-repeat preference in [macOS migration](migration.md#macos-migration) instead requires a full quit and reopen.

macOS and Omarchy now share **CapsLock → t** for Tern and **CapsLock → Shift+T** for Ghostty. Linux-only pane keys are `Control+]` / `Control+[` for next/previous pane and `Control+Alt+]` / `Control+Alt+[` for next/previous tab across sessions.

## Tailscale

`bootstrap:tailscale` installs the client and nothing else, and warns instead of failing. On Omarchy it installs the `tailscale` package from the `extra` repo and runs `sudo systemctl enable --now tailscaled`; once the daemon is enabled and running, repeat runs change nothing and do not prompt for sudo. On macOS it installs the standalone app with the `tailscale-app` Homebrew cask, and leaves a hand-installed or App Store `/Applications/Tailscale.app` alone.

The module never joins a tailnet, holds no auth key and sets no routes. Joining is a one-time interactive step per device: `sudo tailscale up --accept-routes` on Linux (the browser sign-in URL is printed), or open the app and sign in on macOS. `--accept-routes` is what makes the home subnets reachable when away. At home, leave Tailscale down (`sudo tailscale down` on Linux, turn it off in the menu bar on macOS) so traffic stays on the LAN. Omarchy's own menu installer (`omarchy-install-service-tailscale`) installs the same package and daemon but also joins, sets the operator and adds a bar widget, so use either that or this module's step, not both.

## Moonlight

macOS installs [Moonlight](https://moonlight-stream.org/) (`brew-cask:moonlight`) to stream and control the Omarchy desktop. Sunshine, the host side, is not managed here: Omarchy's `omarchy-install-service-sunshine` sets it up, but in Omarchy 4.5 it stops at `systemctl --user enable --now sunshine`, an alias of the packaged `app-dev.lizardbyte.app.Sunshine.service` that systemd refuses to enable, before it opens the firewall ports. Pair each Mac once: add the desktop in Moonlight and enter the PIN it shows in Sunshine Admin's **PIN** tab.
