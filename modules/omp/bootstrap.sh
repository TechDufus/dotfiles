#!/usr/bin/env bash
# Upstream Impeccable skill and marketplace plugins. Fail-soft.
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

# install_plugin <name@marketplace> <marketplace-source>
# Installs once; upgrades stay manual (`omp plugin upgrade`). A linked checkout of the same
# package (`omp plugin link`) shares its node_modules entry, so it counts as installed.
install_plugin() {
  local id=$1 source=$2 name=${1%@*} market=${1#*@} plugins
  command -v omp >/dev/null 2>&1 || { warn "$id: omp not found"; return 0; }
  command -v jq >/dev/null 2>&1 || { warn "$id: jq not found"; return 0; }
  plugins=$(omp plugin list --json 2>/dev/null) || { warn "$id: omp plugin list failed"; return 0; }
  jq -e --arg id "$id" --arg name "$name" \
    'any(.marketplace[]; .id == $id) or any(.npm[]; .name == $name)' <<<"$plugins" >/dev/null && return 0
  # With its marketplace unconfigured, `omp plugin install name@marketplace` is an npm spec.
  if ! omp plugin marketplace list 2>/dev/null | awk -v m="$market" '$1 == m { found = 1 } END { exit !found }'; then
    omp plugin marketplace add "$source" || { warn "$market marketplace add failed"; return 0; }
  fi
  omp plugin install "$id" || warn "$id install failed"
}

install_plugin omp-cloud@omp-cloud TechDufus/omp-cloud

exit 0
