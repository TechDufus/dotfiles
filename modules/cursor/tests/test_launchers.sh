#!/usr/bin/env bash
set -eu

module=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp/home" PATH="$tmp/bin:/usr/bin:/bin"
local_bin="$HOME/.local/bin"
mkdir -p "$local_bin" "$tmp/bin"
# Model the two paths the upstream installer replaces, without any network access.
cat > "$tmp/bin/curl" <<'SH'
#!/bin/sh
cat <<'INSTALL'
cp /usr/bin/true "$HOME/.local/bin/cursor-agent"
ln -sf cursor-agent "$HOME/.local/bin/agent"
INSTALL
SH
chmod +x "$tmp/bin/curl"
ln -s /usr/bin/true "$tmp/bin/agent" # Homebrew's Grok alias, outside Cursor's install dir

for name in agent cursor-agent; do
  ln -s missing "$local_bin/$name"
  bash "$module/bootstrap.sh"
  [ "$(readlink "$local_bin/$name")" = missing ]
  rm "$local_bin/$name"
done

bash "$module/bootstrap.sh"
[ -x "$local_bin/cursor-agent" ]
[ "$(readlink "$tmp/bin/agent")" = /usr/bin/true ]
