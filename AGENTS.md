# AGENTS.md

Do not provision live machines during development or verification. Use isolated HOME/XDG/mise directories and preserve unrelated work.

## Ownership

- Link repo-owned files; merge app-owned configs at owned keys or blocks. Publish the new owner before removing the old one. Copy only when a link cannot work; record why. Remove old directory links before changing deployment modes.
- Use standard app paths and Omarchy extension points, not a second deployer. Leave Omarchy's system tree, Hyprland entry point, desktop and gaming stack, and installer-managed tools to Omarchy. Edit only repo-owned keys in configs it ships.
- Give apps with config or steps their own module; put pure installs and dev runtimes in `packages` and `devtools`. Use the most specific applicable environment, not a second purpose policy engine. Profiles describe OS/session, not hardware.
- Retire declarations and document manual cleanup. Use `mode = "absent"` only for intentional, approved removal.
- Keep secrets out of tracked and linked files. Do not hand-edit wrapper-generated files.

## Bootstrap and validation

- Make `bootstrap:<module>` tasks idempotent. Optional failures warn and skip; privilege-policy and compositor validation failures must stop.
- Use the [mise bootstrap](https://mise.jdx.dev/bootstrap.html) and [dotfiles](https://mise.jdx.dev/dotfiles.html) references for syntax, manifests for managed inventory, and [README](README.md) and [docs](docs/) for operator behavior.
- Test shipped code next to its owner, not by matching config text. Fix fixtures, not safety guards.
- Run README preview and validation commands from isolated HOME. Dry-run and macOS checks do not prove native Omarchy behavior; verify on the affected OS.
- Re-render README captures with `.github/assets/render/render.py` after wrapper UI changes.
- Apply live only when authorized, then require clean status and a no-change repeat.
