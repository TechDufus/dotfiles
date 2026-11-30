#!/usr/bin/env bash
# Run the shipped bootstrap with stubbed sudo, localectl and systemd-detect-virt and check
# the layout it converges to on bare metal and in a virtual machine. Requires a non-root
# account, because bootstrap refuses root; nothing privileged or live is called.
set -euo pipefail

MODULE=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
[ "$(/usr/bin/id -u)" -ne 0 ] || fail "run as a non-root account"
mkdir "$T/bin"

# sudo runs nothing: the sudoers step has its own test and udev must not be touched. It
# logs each localectl call with every argument bracketed, so an empty variant stays visible.
cat >"$T/bin/sudo" <<'EOF'
#!/usr/bin/env bash
[ "$1" = localectl ] || exit 0
shift
printf '[%s]' "$@" >>"$STUB_LOG"
echo >>"$STUB_LOG"
EOF
cat >"$T/bin/localectl" <<'EOF'
#!/usr/bin/env bash
cat "$STUB_STATUS"
EOF
cat >"$T/bin/systemd-detect-virt" <<'EOF'
#!/usr/bin/env bash
[ "$STUB_VM" = 1 ]
EOF
chmod +x "$T/bin"/*

# `localectl status` as systemd prints it: an unset X11 variant has no row.
cat >"$T/dvorak" <<'EOF'
System Locale: LANG=en_US.UTF-8
    VC Keymap: dvorak
   X11 Layout: us
    X11 Model: pc105
  X11 Variant: dvorak
  X11 Options: caps:none
EOF
cat >"$T/us" <<'EOF'
System Locale: LANG=en_US.UTF-8
    VC Keymap: us
   X11 Layout: us
    X11 Model: pc105
  X11 Options: caps:none
EOF

# $1 = 1 in a virtual machine, 0 on bare metal; $2 = the layout the machine has now;
# $3 = the localectl calls bootstrap must make, one per line.
check() {
  : >"$T/log"
  PATH="$T/bin:$PATH" STUB_VM="$1" STUB_STATUS="$T/$2" STUB_LOG="$T/log" \
    bash "$MODULE/bootstrap.sh" >"$T/out" 2>&1 || { cat "$T/out" >&2; fail "vm=$1 from $2: bootstrap failed"; }
  [ "$(cat "$T/log")" = "$3" ] || fail "vm=$1 from $2: localectl calls were: $(cat "$T/log")"
}

check 1 dvorak '[--no-convert][set-keymap][us]
[--no-convert][set-x11-keymap][us][pc105][][caps:none]'
check 1 us ''
check 0 us '[--no-convert][set-keymap][dvorak]
[--no-convert][set-x11-keymap][us][pc105][dvorak][caps:none]'
check 0 dvorak ''

echo "system keymap tests passed"
