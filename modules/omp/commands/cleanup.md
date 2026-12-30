---
description: One behavior-preserving cleanup pass - pick the single highest-value target, finish the cutover, verify; never commits
argument-hint: "[path or package to focus]"
---

# Cleanup

Each run picks one target, finishes it completely, verifies it, commits it locally, and reports. The command is stateless: derive everything from the current tree and assume earlier runs left it consistent. Repeat it to keep cleaning. To see ranked candidates without any changes, use `skill://simplify` (Hunt) instead.

`$ARGUMENTS`: optional path, package, or module to focus on. Default: the repo's primary source tree.

<critical>
- Behavior-preserving only. The CLI, public API, wire formats, and rendered output NEVER change.
- Every run MUST deliver one quality win you can name. Prefer deletion; report the line-count delta.
- Finish the cutover in this run: migrate every copy and callsite, then delete the originals. NEVER leave shims, aliases, or re-exports.
- NEVER touch generated, vendored, or lockfile content. NEVER push.
- Nothing clears the bar → output exactly `CLEAN: no target above threshold` and stop.
</critical>

## 1. Discover

Treat what tools report as evidence, not a verdict. Read each candidate.

- **Dead weight:** exports with zero references (`lsp references`); unused parameters or options; unreachable branches; leftover compatibility shims; runtime checks that repeat what the type system guarantees; try/catch that swallows errors and limps on.
- **Duplication:** the same helper implemented in 2+ places; inline reimplementations of a central utility; copies that differ only by a literal or flag; parallel switch chains on one discriminant.
- **God objects:** a file that dwarfs its siblings *and* mixes responsibilities (state, I/O, rendering, parsing). Size alone is not a smell.
- **Hierarchy rot:** `utils`/`helpers`/`misc` junk drawers; `../../..` imports pointing at the wrong home; folders grouped by kind instead of domain; single-file directories.

Use the repo's own scanners if it has any (dead-code, clone, or complexity tools). Otherwise use `lsp references`, `ast_grep`, and targeted `grep`.

## 2. Select

Score each candidate as (win × confidence) / blast radius. Pick exactly one cluster, roughly 12 files or fewer. Break ties in this order: deletion > dedup > split > move, then larger line reduction.

The bar: you can name the win in one sentence. For example, a whole duplicate implementation gone, 100+ dead or duplicated lines removed, a junk drawer dissolved, or a multi-responsibility file split along an existing seam.

## 3. Execute

- **Delete** only after `lsp references` shows zero callers *and* the symbol isn't public surface (package exports, a public barrel, the CLI). External consumers you can't see still count.
- **Dedup** into the nearest common domain module. Keep the hardened copy (timeouts, caps, sanitization). Variants get one options object, NEVER boolean positional arguments.
- **Split** by moving code verbatim; only imports and visibility change. NEVER rewrite while moving. A split that introduces a new interface, base class, event bus, or DI layer is a failed split.
- **Move** with `lsp` rename or move so every import is rewritten.
- **Guards:** narrow once at the I/O boundary, then delete downstream `?.`, `?? fallback`, re-narrowing, and casts that paper over flow.
- NEVER add dependencies, config options, flags, wrappers, or one-implementation abstractions.

## 4. Verify

The repo's static check (typecheck, lint, build), then the tests of the touched area only. Once both are green, make one local commit containing only this cleanup.

## 5. Report

- **Target:** what you picked and which smell class.
- **Actions:** what was deleted, merged, split, or moved; the named win; the line delta.
- **Verification:** the exact commands and their results, plus the commit SHA.
- **Risk:** what a reviewer should check.
