---
description: Lint and type-check suppressions need a root-cause fix first, then a narrow rule and an inline reason
condition:
  - 'eslint-disable(?:-next-line|-line)?\b(?![^\n]*--\s*\S)'
  - '@ts-ignore\b'
  - '(?m)@ts-expect-error\s*(?:\*/)?\s*$'
  - '#\s*type:\s*ignore(?!\[)'
  - '#\s*noqa(?!:)'
  - '//\s*nolint(?!:)'
  - '//\s*nolint:[\w,-]+(?![^\n]*//)'
  - '#!?\[allow\((?![^)\]]*reason\s*=)'
  - '(?m)#\s*shellcheck\s+disable=[^\n#]*$'
  - '#\s*pylint:\s*disable=(?![^\n]*#)'
scope: "tool:edit, tool:write"
interruptMode: never
---

You just added a lint or type-check suppression. First fix what the checker reported. Keep a suppression only when the checker is wrong here. Scope it to the exact rule on the exact line, and say why on that line:

- `// eslint-disable-next-line no-await-in-loop -- sequential by design: rate-limited API`
- `// @ts-expect-error: upstream types omit the v2 overload`
- `# type: ignore[attr-defined]  # pydantic adds this at runtime`
- `# noqa: S603  # argv is a fixed list`
- `//nolint:errcheck // Close error is irrelevant on a read-only file`
- `#[allow(clippy::too_many_arguments, reason = "mirrors the C ABI")]`
- `# shellcheck disable=SC2086 # word splitting is intended here`

NEVER suppress a whole file or a whole rule family to make a check pass.
