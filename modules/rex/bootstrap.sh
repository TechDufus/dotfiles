#!/usr/bin/env bash
set -uo pipefail

skip() { echo "rex: $*, skipped" >&2; exit 0; }
exists() { [ -e "$1" ] || [ -L "$1" ]; }

applications=/Applications
if exists "$applications/Rex.app" || exists "$HOME/Applications/Rex.app"; then
  exit 0
fi

version=$(sw_vers -productVersion) || skip "could not determine macOS version"
[ "${version%%.*}" -ge 15 ] || skip "requires macOS 15 or later"
[ -w "$applications" ] || skip "cannot write to $applications without elevation"

url=https://blob.superlogical.com/download/rex-app/stable/latest.dmg
# Superlogical's Apple Developer ID team and Rex's bundle identifier.
requirement='anchor apple generic and certificate leaf[subject.OU] = "AG92C3PT77" and identifier "com.superlogical.rex"'
work=$(mktemp -d "${TMPDIR:-/tmp}/rex.XXXXXX") || skip "could not create download directory"
mountpoint="$work/mount"
stage=
mounted=0
cleanup() {
  if [ -n "$stage" ]; then rm -rf "$stage"; fi
  if [ "$mounted" -eq 1 ] && ! hdiutil detach "$mountpoint" -quiet; then
    echo "rex: could not detach disk image; retained $work" >&2
    return
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'skip interrupted' HUP INT TERM

curl --proto '=https' -fsSL -o "$work/Rex.dmg" "$url" || skip "download failed"
mkdir "$mountpoint" || skip "could not create mount point"
hdiutil attach "$work/Rex.dmg" -readonly -nobrowse -mountpoint "$mountpoint" -quiet ||
  skip "could not mount disk image"
mounted=1

# Stage on the destination filesystem so publishing the validated app is a rename.
stage=$(mktemp -d "$applications/.rex.XXXXXX") || skip "could not create staging directory"
ditto "$mountpoint/Rex.app" "$stage/Rex.app" || skip "could not copy app bundle"
codesign --verify --deep --strict -R="$requirement" "$stage/Rex.app" ||
  skip "app bundle failed signature verification"
# Passing the parent directory keeps mv from nesting the bundle in an existing Rex.app.
if ! mv -n "$stage/Rex.app" "$applications/" || exists "$stage/Rex.app"; then
  skip "could not install without replacing an existing app"
fi
printf 'rex: installed %s/Rex.app\n' "$applications"
