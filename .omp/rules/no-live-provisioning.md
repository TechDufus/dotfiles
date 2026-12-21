---
description: Dotfiles development never provisions this machine unless the user explicitly asked for a live apply
condition:
  - '(?m)^(?![^\n]*\bHOME=)(?:[^\n]*?(?:[;&|(]|\$\())?\s*(?:(?:sudo|exec|bash|zsh|sh)\s+|[A-Za-z_]\w*=\S*\s+)*(?:\S*/)?dotfiles(?=[\s;&|)]|$)(?![^\n]*\s--?(?:dry-run|purpose|help|h)\b)'
  - '(?m)^(?![^\n]*\bHOME=)(?:[^\n]*?(?:[;&|(]|\$\())?\s*(?:sudo\s+|exec\s+|[A-Za-z_]\w*=\S*\s+)*mise\b[^\n;&|]*?\s(?:bootstrap\b|dot(?:files)?\s+(?:apply|unapply)\b|run\s+bootstrap:)(?![^\n]*--dry-run\b)'
scope: "tool:bash"
interruptMode: tool-only
---

This command provisions the live machine from this repository. Development and verification here never touch live state.

- Preview: `dotfiles --dry-run`, `mise dot diff`, `mise dot status`.
- Experiment: point `HOME` and the XDG/mise directories at a scratch directory.
- Validate: the README gate (`mise run check` from HOME).

Run the live command only when the user explicitly asked for a live apply in this session. Afterwards, require a clean `mise dot status` and a no-change repeat.
