#!/usr/bin/env bash
set -uo pipefail

os=$(uname -s)

# The installer replaces existing builds. Tern owns updates, and on macOS
# the CLI link may not exist until the app's first launch.
install_tern() {
  local installer launcher
  command -v tern >/dev/null 2>&1 && return 0
  if [ "$os" = Darwin ]; then
    [ -d "${TERN_INSTALL_DIR:-/Applications}/Tern.app" ] && return 0
    [ -d "$HOME/Applications/Tern.app" ] && return 0
  else
    launcher="${TERN_BIN_DIR:-$HOME/.local/bin}/tern"
    [ -x "${TERN_INSTALL_DIR:-$HOME/.local/share/tern/build}/tern" ] && return 0
    [ -x "$launcher" ] && return 0
    # Stencil relinks even a dangling symlink. Don't take over a user's path.
    if [ -e "$launcher" ] || [ -L "$launcher" ]; then
      echo "tern: preserving existing launcher at $launcher, install skipped" >&2
      return 0
    fi
  fi
  # Don't execute a partial script if the transfer fails.
  if ! installer=$(curl --proto '=https' -fsSL --max-time 60 https://stencil.so/tern.sh); then
    echo "tern: installer download failed, skipped" >&2
  elif ! sh <<<"$installer"; then
    echo "tern: install failed, skipped" >&2
  fi
}
install_tern

# Tern drops settings that equal its defaults when saving. Remove the explicit
# opacity override from the same standard roots as the native mise merges.
if [ "$os" = Darwin ]; then
  settings="$HOME/Library/Application Support/Tern/settings.json"
else
  settings="$HOME/.config/tern/settings.json"
fi

[ -f "$settings" ] || exit 0
command -v jq >/dev/null 2>&1 || { echo "tern: jq not found, skipped"; exit 0; }

if jq -e 'has("opacity")' "$settings" >/dev/null 2>&1; then
  tmp="$(mktemp "$settings.XXXXXX")" || { echo "tern: cannot create temp file, skipped"; exit 0; }
  if jq --indent 2 'del(.opacity)' "$settings" > "$tmp" \
    && chmod 0644 "$tmp" && mv "$tmp" "$settings"; then
    echo 'tern: run "Reload settings" in Tern (Ctrl+Shift+F5)'
  else
    rm -f "$tmp"
    echo "tern: settings cleanup failed, skipped"
  fi
fi

exit 0
