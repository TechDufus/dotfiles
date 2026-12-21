#!/usr/bin/env bash
# Upstream Impeccable skill. Fail-soft.
set -uo pipefail

share_dir="$HOME/.local/share/dotfiles"
skills_dir="$HOME/.omp/agent/skills"

warn() { echo "omp: $*, skipped"; }

# link_skill <name> [repo-relative-skill-dir; default: skills/<name>]
# Repositories are cloned/updated by [bootstrap.repos] in modules/omp/mise.toml.
link_skill() {
  local name=$1
  local skill_dir=${2:-skills/$name}
  local src="$share_dir/$name/$skill_dir" dest="$skills_dir/$name"

  if [ ! -f "$src/SKILL.md" ]; then
    warn "$name skill checkout missing at $src"
    return 0
  fi
  if [ -e "$dest" ] && [ ! -L "$dest" ]; then
    warn "$dest exists and is not a symlink"
    return 0
  fi
  if [ "$(readlink "$dest" 2>/dev/null || true)" = "$src" ]; then
    return 0
  fi
  mkdir -p "$skills_dir" || { warn "cannot create $skills_dir"; return 0; }
  ln -sfn "$src" "$dest" || warn "cannot link $dest"
}

link_skill impeccable .agents/skills/impeccable

exit 0
