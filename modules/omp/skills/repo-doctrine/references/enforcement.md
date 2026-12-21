# Enforcement ladder

Put each rule at the highest level that can check it: compiler or linter > CI freshness check > omp TTSR rule > AGENTS.md prose.

## Banned APIs per ecosystem

Rust, `clippy.toml`:

```toml
disallowed-methods = [
  { path = "std::thread::spawn", reason = "use crate::thread::spawn (sets QoS)" },
]
disallowed-types = [
  { path = "std::sync::Mutex", reason = "use parking_lot::Mutex" },
]
```

The workspace `Cargo.toml` `[workspace.lints]` sets the levels; every crate opts in with `[lints] workspace = true`.

Go, `.golangci.yml` (v2):

```yaml
version: "2"
linters:
  enable: [forbidigo, depguard]
  settings:
    forbidigo:
      forbid:
        - pattern: ^fmt\.Print.*$
          msg: use the structured logger
    depguard:
      rules:
        main:
          deny:
            - pkg: io/ioutil
              desc: use io and os
```

TypeScript, ESLint (`no-restricted-imports`, `no-restricted-syntax`) or Biome (`noRestrictedImports`):

```js
rules: {
  "no-restricted-imports": ["error", { paths: [{ name: "node:child_process", message: "use Bun.spawn / $`cmd`" }] }],
}
```

Python, ruff:

```toml
[tool.ruff.lint.flake8-tidy-imports.banned-api]
"requests".msg = "use httpx (async, timeouts by default)"
```

## Freshness check for generated files (CI)

```bash
<regenerate command>
git diff --exit-code -- <generated paths>
```

## Zero retries

- nextest: `[profile.default] retries = 0`.
- vitest/jest/playwright: `retry: 0`, and no `retryTimes`.
- pytest: no `pytest-rerunfailures` flags in config.

## Project TTSR rules

Use `.omp/rules/<name>.md` for things a linter can't express: wrong command flags, banned UI patterns in CSS, agent workflow mistakes. Write each one per `skill://prompt-authoring` §7, test it with `omp ttsr test`, and run `omp ttsr scan -r <rule> .` before enabling it.
