---
name: dog-food
description: Exhaustive parallel dogfooding of a library, CLI, SDK, runtime, or app - three independent builder agents use it as external consumers on different platforms, drive the real artifact, file friction reports, then 4-8 subsystem agents fix every finding and the parent validates end to end. Use when asked to dogfood, stress-test developer experience, or audit friction across web/TUI/native/CLI.
---

# Dog-food

Adapted from stencil-hq/slab `.omp/skills/dog-food` (MIT; see `LICENSE`).

Dogfood the product twice: first as an outside user discovering friction, then as its owner removing every concern found.

## Workflow

1. Define one ambitious app brief and up to three supported platforms or clients.
2. Launch the builder agents in one `task` batch.
3. Each builder runs its app and drives it through the real interface.
4. Collect structured reports, repros, recordings, and screenshots.
5. Merge every finding into one exhaustive coverage matrix.
6. Launch 4–8 fix agents in one batch, split by subsystem; assign every matrix row to one of them.
7. Integrate once, run the full validation, fix the failures.
8. Re-run the repros and the core app flows against the fixed product.
9. Deliver the matrix with evidence for every resolution.

<critical>
- Builders stay independent until every report is in. Corroboration from independent builders is evidence; sharing notes destroys it.
- Builders are outside consumers: they work outside the product repo (under `/tmp`), install the way a real user would (registry package, released binary, or documented git dependency), and record exact versions. They NEVER fix the product while testing it.
- Drive the running artifact, not just a test file.
- Every matrix row gets assigned. "External", "intentional", "minor", or "out of scope" never permits dropping a row.
- Fix agents skip formatters, builds, linters, and the full test suite while editing concurrently. The parent runs all of those once, after the wave settles.
- You're not done until the original repros and the platform flows pass against the fixed product.
</critical>

## Phase 1: Scope

- **One shared app** that stresses most of the surface. A TODO app works: CRUD, editing, lists with stable identity, filtering and search, keyboard and pointer input, focus and scrolling, overlays, themes, timers and reminders, large or unicode content, rapid input, packaging. Same core requirements for every builder, then "go beyond": bulk operations, history, shortcuts, edge cases.
- **Platforms:** pick clients that differ materially (web/browser, terminal/TUI, native/windowed, CLI/SDK). For each one, record the docs entry point, the install path, a canonical example, the drive tool (the browser tool, a PTY session, or the product's own control protocol), and the run command.
- **Paths:** `/tmp/dog-food-<epoch>-<platform>/`. Builders never share files.

## Phase 2: Builder wave

Every builder must:

1. Read the docs before reading source.
2. Scaffold a real external project in its own directory.
3. Build the core app, then deliberately attempt the ambitious and edge-case features.
4. Run the documented checker or compiler after edits.
5. Keep a live `NOTES.md` friction journal.
6. Run long-lived processes as managed background jobs.
7. Drive every major flow through the platform's drive tool. Save screenshots, recordings, transcripts, and minimal repros beside the app.
8. Write `REPORT.md` with these sections:
   - **What I built:** architecture and artifact paths.
   - **Timeline:** dead ends and time sinks.
   - **Friction log:** one numbered entry per concern, with: what I tried, what happened, what I expected, severity (blocker / major / minor / paper-cut), layer (language / runtime / client API / docs / packaging / tooling), workaround, and a suggested fix.
   - **What worked well.**
   - **Bugs with minimal repros:** exact files and commands.
   - **Top recommendations,** ranked by impact on new users.

A report that only summarizes success is incomplete. A missing drive surface is itself a major finding.

## Phase 3: Coverage matrix

Verify that every claimed artifact exists. Then list every report row; dedupe only by linking duplicates to one canonical concern, keeping all source rows.

`source row | concern | evidence/repro | class | owner | required resolution | status`

Classes: implementation bug · design limitation needing a decision · docs/example defect · version skew between release and source · packaging/tooling defect · external issue.

An external issue needs all three: a deterministic repro, an issue or patch ready to send upstream, and a local mitigation.

## Phase 4: Fix wave

Split by real subsystem boundaries. Give every fixer the matrix path, its row IDs, the repro paths, the files it owns, its non-goals, and the cross-task contracts. Name one owner for each shared representation; consumers coordinate through `write agent://<id>`. Each fixer implements, documents, adds focused regression tests, and lists every assigned row in its final report.

## Phase 5: Integrate and validate (parent only)

1. Regenerate generated artifacts.
2. Format, lint, and statically check.
3. Run the focused repros, then the full suite.
4. Run conformance and goldens: review semantic changes, NEVER refresh to hide drift.
5. Build and package.
6. Run the end-to-end smoke tests on every platform.
7. Re-run every original repro.
8. Rebuild or relink the dogfood apps and drive their core flows again.

## Phase 6: Deliver

Report:

- the app and report paths;
- the full matrix, with the resolution of every row;
- the API or spec decisions made;
- the regenerated artifacts;
- the exact validation commands that passed;
- the behavior deliberately preserved;
- anything that was truly unreachable, and what was tried.
