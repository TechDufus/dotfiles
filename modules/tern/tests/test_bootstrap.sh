#!/usr/bin/env bash
# Exercise the shipped bootstrap in a disposable HOME without downloading or launching Tern.
set -euo pipefail

MODULE=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
command -v jq >/dev/null 2>&1 || fail "jq is required to exercise Tern's settings reset"

host=$(uname -s)
case "$host" in
  Darwin) standard="$T/home/Library/Application Support/Tern/settings.json" ;;
  *) standard="$T/home/.config/tern/settings.json" ;;
esac
alternate="$T/alternate/settings.json"
xdg="$T/xdg/tern/settings.json"
mkdir -p "$(dirname "$standard")" "$(dirname "$alternate")" "$(dirname "$xdg")"

# Exclude the host's tern and curl. Model the vendor installer with a local
# script, including the case where curl returns bytes but the transfer fails.
unset TERN_INSTALL_DIR TERN_BIN_DIR
mkdir -p "$T/bin"
for tool in cat chmod jq mkdir mktemp mv rm sh; do
  ln -s "$(command -v "$tool")" "$T/bin/$tool"
done
cat >"$T/bin/uname" <<'SH'
#!/bin/sh
echo "$TEST_OS"
SH
cat >"$T/bin/curl" <<'SH'
#!/bin/sh
: >"$HOME/fetched"
cat "$HOME/installer"
exit "${CURL_STATUS:-0}"
SH
chmod +x "$T/bin/uname" "$T/bin/curl"

bootstrap() {
  HOME="$T/home" PATH="$T/bin" TEST_OS="${1:-$host}" \
    TERN_CONFIG_DIR="$T/alternate" XDG_CONFIG_HOME="$T/xdg" "$BASH" "$MODULE/bootstrap.sh"
}

# A macOS bundle is sufficient before the CLI is linked at first launch.
printf '%s\n' 'mkdir -p "$TERN_INSTALL_DIR/Tern.app"' >"$T/home/installer"
TERN_INSTALL_DIR="$T/Applications" bootstrap Darwin
[ -d "$T/Applications/Tern.app" ] || fail "missing Mac app was not installed"
rm "$T/home/fetched"
DOTFILES_UPDATE=1 TERN_INSTALL_DIR="$T/Applications" bootstrap Darwin
[ ! -e "$T/home/fetched" ] || fail "update fetched an installer for an existing Mac app"
mv "$T/Applications" "$T/home/Applications"
TERN_INSTALL_DIR="$T/Applications" bootstrap Darwin
[ ! -e "$T/home/fetched" ] || fail "ignored the user Applications folder"

# The upstream installer would replace even a dangling launcher symlink.
launcher="$T/home/.local/bin/tern"
mkdir -p "$T/home/.local/bin"
ln -s missing "$launcher"
printf '%s\n' 'exit 1' >"$T/home/installer"
bootstrap Linux 2>"$T/warning"
[ "$(readlink "$launcher")" = missing ] || fail "replaced the dangling launcher"
[ ! -e "$T/home/fetched" ] && [ -s "$T/warning" ] || fail "launcher conflict did not warn and skip"
rm "$launcher"

# An install failure must not block settings cleanup.
mkdir -p "$T/home/.config/tern"
printf '%s\n' '{"opacity":10}' >"$T/home/.config/tern/settings.json"
bootstrap Linux 2>"$T/warning"
[ -s "$T/warning" ] || fail "failed install was not reported"
jq -e '. == {}' "$T/home/.config/tern/settings.json" >/dev/null || fail "failed install blocked settings cleanup"

# Neither the Linux build nor its launcher needs to be on bootstrap's PATH.
cat >"$T/home/installer" <<'SH'
dir="$HOME/.local/share/tern/build"
mkdir -p "$dir"
printf '#!/bin/sh\n: >"$HOME/launched"\n' >"$dir/tern"
chmod +x "$dir/tern"
SH
build="$T/home/.local/share/tern/build/tern"
CURL_STATUS=18 bootstrap Linux 2>"$T/warning"
[ -s "$T/warning" ] && [ ! -e "$build" ] || fail "partial download was executed or not reported"
bootstrap Linux
[ -x "$build" ] || fail "missing Linux build was not installed"
rm "$T/home/fetched"
DOTFILES_UPDATE=1 bootstrap Linux
[ ! -e "$T/home/fetched" ] || fail "update fetched an installer for an existing Linux build"
mv "$build" "$launcher"
bootstrap Linux
[ ! -e "$T/home/fetched" ] || fail "ignored the local launcher"
mv "$launcher" "$T/bin/tern"
bootstrap Linux
[ ! -e "$T/home/fetched" ] && [ ! -e "$T/home/launched" ] || fail "reinstalled or ran Tern from PATH"

# Native deployment owns only the standard root. Its cleanup must not redirect
# to an unrelated app configuration just because alternate-root vars are set.
printf '%s\n' '{"opacity":60,"surface_chat":"Console","theme":"custom","user":{"opacity":42},"unmanaged":[1,2]}' >"$standard"
printf '%s\n' '{"opacity":17,"private":"alternate"}' >"$alternate"
printf '%s\n' '{"opacity":19,"private":"xdg"}' >"$xdg"
cp "$alternate" "$T/alternate.before"
cp "$xdg" "$T/xdg.before"
bootstrap
jq -e '. == {"surface_chat":"Console","theme":"custom","user":{"opacity":42},"unmanaged":[1,2]}' "$standard" >/dev/null \
  || fail "reset did not remove only top-level opacity (the managed surface_chat must survive)"
cmp -s "$alternate" "$T/alternate.before" || fail "reset changed the unsupported TERN_CONFIG_DIR root"
cmp -s "$xdg" "$T/xdg.before" || fail "reset changed the unsupported XDG_CONFIG_HOME root"

cp "$standard" "$T/standard.before"
bootstrap
cmp -s "$standard" "$T/standard.before" || fail "second reset changed already-clean settings"

# The bootstrap task is fail-soft and must never replace an unreadable JSON
# document with partial output, nor create a config when the app has none yet.
printf '%s\n' '{broken-json' >"$standard"
cp "$standard" "$T/malformed.before"
bootstrap
cmp -s "$standard" "$T/malformed.before" || fail "reset changed malformed settings"
rm "$standard"
bootstrap
[ ! -e "$standard" ] || fail "reset created missing settings"
cmp -s "$alternate" "$T/alternate.before" || fail "missing standard root redirected reset to alternate settings"
cmp -s "$xdg" "$T/xdg.before" || fail "missing standard root redirected reset to XDG settings"

echo "Tern installation and settings reset tests passed"
