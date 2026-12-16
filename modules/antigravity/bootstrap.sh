#!/usr/bin/env bash
# agy strips keys set to their defaults whenever it saves, so enableTerminalSandbox cannot live in
# settings.json as false; remove any previously merged key here so the sandbox stays at its off
# default without causing mise dot status drift. Fail-soft.
set -uo pipefail

settings="$HOME/.gemini/antigravity-cli/settings.json"

[ -f "$settings" ] && [ ! -L "$settings" ] || exit 0
command -v jq >/dev/null 2>&1 || { echo "antigravity: jq not found, skipped" >&2; exit 0; }

if jq -e 'type == "object" and has("enableTerminalSandbox")' "$settings" >/dev/null 2>&1; then
  umask 077
  tmp="$(mktemp "$settings.XXXXXX")" || { echo "antigravity: cannot create temp file, skipped" >&2; exit 0; }
  if jq --indent 2 'del(.enableTerminalSandbox)' "$settings" >"$tmp" \
    && chmod 0600 "$tmp" && mv "$tmp" "$settings"; then
    echo "antigravity: removed enableTerminalSandbox from settings.json (restart agy to apply)"
  else
    rm -f "$tmp"
    echo "antigravity: settings cleanup failed, skipped" >&2
  fi
fi

exit 0
