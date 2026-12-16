#!/usr/bin/env bash
# Exercise the shipped reset only in a disposable HOME; never launch agy.
set -euo pipefail

MODULE=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
command -v jq >/dev/null 2>&1 || fail "jq is required to exercise Antigravity's settings reset"

settings="$T/home/.gemini/antigravity-cli/settings.json"
mkdir -p "$(dirname "$settings")"

reset_settings() {
  HOME="$T/home" bash "$MODULE/bootstrap.sh"
}

file_mode() {
  if stat -f '%Lp' "$1" >/dev/null 2>&1; then
    stat -f '%Lp' "$1"
  else
    stat -c '%a' "$1"
  fi
}

file_inode() {
  if stat -f '%i' "$1" >/dev/null 2>&1; then
    stat -f '%i' "$1"
  else
    stat -c '%i' "$1"
  fi
}

# Removes top-level enableTerminalSandbox while keeping managed keys, local state,
# nested keys of the same name, and 0600 permissions.
printf '%s\n' '{"enableTerminalSandbox":true,"agentMode":"accept-edits","toolPermission":"always-proceed","trustedFolders":["/tmp/demo"],"nested":{"enableTerminalSandbox":true}}' >"$settings"
chmod 0600 "$settings"
reset_settings >/dev/null
jq -e '. == {"agentMode":"accept-edits","toolPermission":"always-proceed","trustedFolders":["/tmp/demo"],"nested":{"enableTerminalSandbox":true}}' "$settings" >/dev/null \
  || fail "reset did not remove only top-level enableTerminalSandbox"
[ "$(file_mode "$settings")" = "600" ] || fail "reset did not preserve 0600 mode (got $(file_mode "$settings"))"

# Second run must be a no-op without rewriting the file.
inode_before="$(file_inode "$settings")"
cp "$settings" "$T/settings.before"
reset_settings >/dev/null
cmp -s "$settings" "$T/settings.before" || fail "second reset changed already-clean settings"
[ "$(file_inode "$settings")" = "$inode_before" ] || fail "second reset rewrote already-clean settings"

# Symlinked settings must never be written through or replaced.
outside="$T/outside.json"
printf '%s\n' '{"enableTerminalSandbox":true,"agentMode":"accept-edits"}' >"$outside"
cp "$outside" "$T/outside.before"
rm "$settings"
ln -s "$outside" "$settings"
reset_settings >/dev/null
[ -L "$settings" ] || fail "reset replaced symlinked settings"
cmp -s "$outside" "$T/outside.before" || fail "reset wrote through symlinked settings"
rm "$settings"

# Fail-soft on malformed JSON and missing files.
printf '%s\n' '{broken-json' >"$settings"
cp "$settings" "$T/malformed.before"
reset_settings >/dev/null
cmp -s "$settings" "$T/malformed.before" || fail "reset changed malformed settings"

rm "$settings"
reset_settings >/dev/null
[ ! -e "$settings" ] || fail "reset created missing settings"

echo "Antigravity settings reset tests passed"
