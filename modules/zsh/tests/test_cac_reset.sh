#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
zsh_bin="${ZSH_BIN:-zsh}"

if ! command -v "$zsh_bin" >/dev/null; then
  echo "SKIP: zsh not installed"
  exit 0
fi
zsh_bin="$(command -v "$zsh_bin")"

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT
tmp_dir="$(cd -- "$tmp_dir" && pwd -P)" || exit 1

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

make_case() {
  local name="$1"
  local dir="$tmp_dir/$name"
  mkdir -p "$dir/bin" "$dir/tmp" "$dir/home"
  : > "$dir/calls.log"
  : > "$dir/sec_count"
  : > "$dir/pgrep_count"

  cat > "$dir/bin/clang" <<'STUB'
#!/usr/bin/env sh
printf 'clang %s\n' "$*" >> "$TEST_CALLS"
out=""
prev=""
for arg do
  if [ "$prev" = "-o" ]; then
    out="$arg"
    break
  fi
  prev="$arg"
done
cat >/dev/null
if [ "${FAKE_CLANG_RC:-0}" != "0" ]; then
  exit "$FAKE_CLANG_RC"
fi
printf '#!/usr/bin/env sh\nexit 0\n' > "$out"
chmod +x "$out"
STUB

  cat > "$dir/bin/sudo" <<'STUB'
#!/usr/bin/env sh
printf 'sudo %s\n' "$*" >> "$TEST_CALLS"
[ "${1:-}" = "--" ] && shift
bin="${1:-}"
[ -x "$bin" ] || { echo "sudo stub: binary not executable: $bin" >&2; exit 99; }
exit "${FAKE_SUDO_RC:-0}"
STUB

  cat > "$dir/bin/security" <<'STUB'
#!/usr/bin/env sh
printf 'security %s\n' "$*" >> "$TEST_CALLS"
n="$(cat "$TEST_SEC_COUNT" 2>/dev/null || true)"
n=$(( ${n:-0} + 1 ))
printf '%s\n' "$n" > "$TEST_SEC_COUNT"
if [ -n "${FAKE_SECURITY_RC:-}" ] && [ "$FAKE_SECURITY_RC" != "0" ]; then
  echo "security: simulated failure" >&2
  exit "$FAKE_SECURITY_RC"
fi
if [ "$n" -ge "${FAKE_SMARTCARD_AT:-1}" ]; then
  printf 'com.apple.pivtoken:TESTTOKEN1234\n'
else
  printf 'No smartcards found.\n'
fi
STUB

  cat > "$dir/bin/pgrep" <<'STUB'
#!/usr/bin/env sh
printf 'pgrep %s\n' "$*" >> "$TEST_CALLS"
n="$(cat "$TEST_PGREP_COUNT" 2>/dev/null || true)"
n=$(( ${n:-0} + 1 ))
printf '%s\n' "$n" > "$TEST_PGREP_COUNT"
if [ "${FAKE_BRAVE_RUNNING:-0}" != "1" ]; then
  exit 1
fi
if [ "${FAKE_BRAVE_STUCK:-0}" = "1" ]; then
  printf '12345\n'
  exit 0
fi
if [ "$n" -le "${FAKE_BRAVE_EXIT_AFTER:-1}" ]; then
  printf '12345\n'
  exit 0
fi
exit 1
STUB

  cat > "$dir/bin/osascript" <<'STUB'
#!/usr/bin/env sh
printf 'osascript %s\n' "$*" >> "$TEST_CALLS"
exit "${FAKE_OSASCRIPT_RC:-0}"
STUB

  cat > "$dir/bin/open" <<'STUB'
#!/usr/bin/env sh
printf 'open %s\n' "$*" >> "$TEST_CALLS"
exit 0
STUB

  cat > "$dir/bin/sleep" <<'STUB'
#!/usr/bin/env sh
exit 0
STUB

  chmod +x "$dir/bin/"*
  printf '%s\n' "$dir"
}

run_cac_reset() {
  local dir="$1"
  shift
  local path_val="$dir/bin:/usr/bin:/bin"
  env -i \
    HOME="$dir/home" \
    TMPDIR="$dir/tmp" \
    PATH="$path_val" \
    TEST_CALLS="$dir/calls.log" \
    TEST_SEC_COUNT="$dir/sec_count" \
    TEST_PGREP_COUNT="$dir/pgrep_count" \
    FAKE_CLANG_RC="${FAKE_CLANG_RC:-0}" \
    FAKE_SUDO_RC="${FAKE_SUDO_RC:-0}" \
    FAKE_SECURITY_RC="${FAKE_SECURITY_RC:-0}" \
    FAKE_SMARTCARD_AT="${FAKE_SMARTCARD_AT:-1}" \
    FAKE_BRAVE_RUNNING="${FAKE_BRAVE_RUNNING:-0}" \
    FAKE_BRAVE_STUCK="${FAKE_BRAVE_STUCK:-0}" \
    FAKE_BRAVE_EXIT_AFTER="${FAKE_BRAVE_EXIT_AFTER:-1}" \
    FAKE_OSASCRIPT_RC="${FAKE_OSASCRIPT_RC:-0}" \
    "$zsh_bin" -f -c 'source "$1"; shift; cac-reset "$@"' _ \
    "$repo_root/modules/zsh/os/macos/os_functions.zsh" "$@"
}

assert_no_leftover_tmp() {
  local dir="$1"
  local leftovers
  leftovers="$(find "$dir/tmp" -mindepth 1)"
  [[ -z "$leftovers" ]] || fail "temp directory leaked: $leftovers"
}

# 1. Default happy path: mounts on 3rd poll, quits Brave on 2nd poll, relaunches Brave.
c="$(make_case happy)"
out="$(FAKE_SMARTCARD_AT=3 FAKE_BRAVE_RUNNING=1 FAKE_BRAVE_EXIT_AFTER=2 run_cac_reset "$c")"
[[ "$out" == *"com.apple.pivtoken:TESTTOKEN1234"* ]] || fail "expected token in output, got: $out"
[[ "$(cat "$c/sec_count")" == "3" ]] || fail "expected 3 security polls, got $(cat "$c/sec_count")"
grep -qx 'osascript -e tell application "Brave Browser" to quit' "$c/calls.log" || fail "missing Brave quit call"
grep -qx 'open -a Brave Browser' "$c/calls.log" || fail "missing Brave relaunch call"
assert_no_leftover_tmp "$c"

# 2. --no-brave skips restarting Brave even when running.
c="$(make_case no-brave)"
FAKE_SMARTCARD_AT=1 FAKE_BRAVE_RUNNING=1 run_cac_reset "$c" --no-brave >/dev/null
if grep -qE '^(osascript|open) ' "$c/calls.log"; then
  fail "--no-brave should not quit or launch Brave: $(cat "$c/calls.log")"
fi
assert_no_leftover_tmp "$c"

# 3. Brave not running skips quit and relaunch cleanly.
c="$(make_case brave-stopped)"
out="$(FAKE_SMARTCARD_AT=1 FAKE_BRAVE_RUNNING=0 run_cac_reset "$c")"
[[ "$out" == *"not running"* ]] || fail "expected not-running message, got: $out"
if grep -qE '^(osascript|open) ' "$c/calls.log"; then
  fail "stopped Brave should not be quit or launched: $(cat "$c/calls.log")"
fi
assert_no_leftover_tmp "$c"

# 4. Brave stuck open (e.g. unsaved form modal) fails without calling open -a.
c="$(make_case brave-stuck)"
rc=0
err="$(FAKE_SMARTCARD_AT=1 FAKE_BRAVE_RUNNING=1 FAKE_BRAVE_STUCK=1 run_cac_reset "$c" 2>&1 >/dev/null)" || rc=$?
[[ "$rc" -ne 0 ]] || fail "expected non-zero exit when Brave does not quit"
[[ "$err" == *"did not quit"* ]] || fail "expected did-not-quit warning, got: $err"
if grep -q '^open ' "$c/calls.log"; then
  fail "should not call open when old Brave process is still running"
fi

# 5. Smartcard never mounts -> fails and leaves Brave alone.
c="$(make_case card-mute)"
rc=0
err="$(FAKE_SMARTCARD_AT=99 FAKE_BRAVE_RUNNING=1 run_cac_reset "$c" 2>&1 >/dev/null)" || rc=$?
[[ "$rc" -ne 0 ]] || fail "expected failure when no smartcard mounts"
[[ "$err" == *"reseat the CAC"* ]] || fail "expected reseat guidance, got: $err"
if grep -qE '^(osascript|open) ' "$c/calls.log"; then
  fail "should not restart Brave when no smartcard mounted"
fi

# 6. security command erroring must not be mistaken for a mounted smartcard.
c="$(make_case security-err)"
rc=0
FAKE_SECURITY_RC=1 FAKE_BRAVE_RUNNING=1 run_cac_reset "$c" >/dev/null 2>&1 || rc=$?
[[ "$rc" -ne 0 ]] || fail "security errors must not count as a mounted smartcard"

# 7. USB reset binary returning exit 2 (no CCID reader) propagates exit 2 and cleans temp dir.
c="$(make_case no-reader)"
rc=0
FAKE_SUDO_RC=2 FAKE_BRAVE_RUNNING=1 run_cac_reset "$c" >/dev/null 2>&1 || rc=$?
[[ "$rc" -eq 2 ]] || fail "expected exit 2 from no-reader reset, got $rc"
if grep -qE '^(security|osascript|open) ' "$c/calls.log"; then
  fail "should stop immediately when USB reset fails: $(cat "$c/calls.log")"
fi
assert_no_leftover_tmp "$c"

# 8. Help and unknown option handling.
c="$(make_case args)"
out="$(run_cac_reset "$c" --help)"
[[ "$out" == *"Usage: cac-reset"* ]] || fail "expected usage from --help"
[[ ! -s "$c/calls.log" ]] || fail "--help must not invoke external tools"
rc=0
run_cac_reset "$c" --bogus >/dev/null 2>&1 || rc=$?
[[ "$rc" -eq 2 ]] || fail "expected exit 2 for unknown option, got $rc"
[[ ! -s "$c/calls.log" ]] || fail "invalid option must not invoke external tools"

# 9. On macOS, compile the real embedded IOKit C helper with real clang (stubbed sudo, no live USB touch).
if [[ "$(uname -s)" == Darwin ]] && command -v clang >/dev/null 2>&1; then
  c="$(make_case real-clang)"
  rm -f "$c/bin/clang"
  FAKE_SMARTCARD_AT=1 FAKE_BRAVE_RUNNING=0 run_cac_reset "$c" --no-brave >/dev/null
  grep -q '^sudo -- .*/ccid-reset$' "$c/calls.log" || fail "real clang build did not pass compiled helper to sudo"
  assert_no_leftover_tmp "$c"
fi

echo "ok cac-reset macOS zsh function tests"
