#!/usr/bin/env bash
# Upstream Impeccable skill. Fail-soft.
set -uo pipefail

share_dir="$HOME/.local/share/dotfiles"
skills_dirs=("$HOME/.omp/agent/skills" "$HOME/.omp/profiles/work/agent/skills")

warn() { echo "omp: $*, skipped"; }

# link_skill <name> [repo-relative-skill-dir; default: skills/<name>]
# Repositories are cloned/updated by [bootstrap.repos] in modules/omp/mise.toml.
link_skill() {
  local name=$1
  local skill_dir=${2:-skills/$name}
  local src="$share_dir/$name/$skill_dir" skills_dir dest

  if [ ! -f "$src/SKILL.md" ]; then
    warn "$name skill checkout missing at $src"
    return 0
  fi
  for skills_dir in "${skills_dirs[@]}"; do
    dest="$skills_dir/$name"
    if [ -e "$dest" ] && [ ! -L "$dest" ]; then
      warn "$dest exists and is not a symlink"
      continue
    fi
    if [ "$(readlink "$dest" 2>/dev/null || true)" = "$src" ]; then
      continue
    fi
    mkdir -p "$skills_dir" || { warn "cannot create $skills_dir"; continue; }
    ln -sfn "$src" "$dest" || warn "cannot link $dest"
  done
}

link_skill impeccable .agents/skills/impeccable

exit 0
