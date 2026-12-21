#!/usr/bin/env bash
# Each global TTSR rule fires on what it targets and stays quiet on the legitimate form.
set -euo pipefail

module="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fixture="$(mktemp -d "${TMPDIR:-/tmp}/omp-rules.XXXXXX")"
trap 'rm -rf "$fixture"' EXIT

omp_bin="${OMP_BIN:-$(command -v omp || true)}"
if [ -z "$omp_bin" ]; then
  echo "rules: optional OMP host not installed; skipping"
  exit 0
fi

mkdir -p "$fixture/home" "$fixture/work"
cd "$fixture/work"
failures=0

# check <rule> <tool> <path> <expect: fire|quiet> <snippet>
check() {
  local rule="$1" tool="$2" path="$3" expect="$4" snippet="$5" fired
  fired="$(env -i PATH="$PATH" HOME="$fixture/home" XDG_CONFIG_HOME="$fixture/config" \
    XDG_CACHE_HOME="$fixture/cache" XDG_DATA_HOME="$fixture/data" XDG_STATE_HOME="$fixture/state" \
    "$omp_bin" ttsr test --rule "$module/rules/$rule.md" --source tool --tool "$tool" \
    ${path:+--path "$path"} --json -- "$snippet" | jq '.triggered | length')"
  if { [ "$expect" = fire ] && [ "$fired" -ne 1 ]; } || { [ "$expect" = quiet ] && [ "$fired" -ne 0 ]; }; then
    echo "FAIL $rule ($tool ${path:-no-path}) expected $expect: $snippet"
    failures=$((failures + 1))
  fi
}

check no-flaky-retries edit tests/test_api.py fire '@pytest.mark.flaky(reruns=3)'
check no-flaky-retries edit src/api.test.ts fire 'it.skip("times out on CI", async () => {})'
check no-flaky-retries edit .config/nextest.toml fire $'[profile.default]\nretries = 2'
check no-flaky-retries edit tests/test_api.py quiet 'def test_add():\n    assert add(1, 2) == 3'
check no-flaky-retries edit .config/nextest.toml quiet $'[profile.default]\nretries = 0'

check no-blind-suppression edit src/cli.ts fire '// eslint-disable-next-line no-console'
check no-blind-suppression edit src/cli.ts quiet '// eslint-disable-next-line no-console -- CLI prints to stdout'
check no-blind-suppression edit src/cli.ts fire '// @ts-ignore'
check no-blind-suppression edit app/models.py fire 'user = load()  # type: ignore'
check no-blind-suppression edit app/models.py quiet 'user = load()  # type: ignore[attr-defined]  # added at runtime'
check no-blind-suppression edit main.go fire 'f.Close() //nolint'
check no-blind-suppression edit main.go quiet 'f.Close() //nolint:errcheck // read-only file'
check no-blind-suppression edit src/lib.rs fire '#[allow(dead_code)]'
check no-blind-suppression edit src/lib.rs quiet '#[allow(dead_code, reason = "called from C")]'
check no-blind-suppression edit run.sh fire '# shellcheck disable=SC2086'
check no-blind-suppression edit run.sh quiet '# shellcheck disable=SC2086 # word splitting intended'

check no-hand-edit-generated edit bun.lock fire '"lockfileVersion": 1'
check no-hand-edit-generated edit go.sum fire 'github.com/x/y v1.0.0 h1:abc='
check no-hand-edit-generated write api/v1/api.pb.go fire 'package v1'
check no-hand-edit-generated edit main.go quiet 'package main'

check no-golden-refresh bash "" fire 'bunx vitest run -u'
check no-golden-refresh bash "" fire 'cargo insta accept'
check no-golden-refresh bash "" fire 'UPDATE_GOLDEN=1 go test ./...'
check no-golden-refresh bash "" fire 'go test ./render/... -update'
check no-golden-refresh bash "" quiet 'go test ./...'
check no-golden-refresh bash "" quiet 'bun test src/render.test.ts'

check no-hook-bypass bash "" fire 'git commit --no-verify -m "fix: thing"'
check no-hook-bypass bash "" fire 'git push --force origin main'
check no-hook-bypass bash "" fire 'git commit -m "chore: bump [skip ci]"'
check no-hook-bypass bash "" quiet 'git push --force-with-lease origin fix/issue-12'
check no-hook-bypass bash "" quiet 'git commit -am "fix(api): retried requests"'

check no-pattern-kill bash "" fire 'pkill -f vite'
check no-pattern-kill bash "" fire 'kill $(pgrep -f "node server")'
check no-pattern-kill bash "" quiet 'kill 41231'
check no-pattern-kill edit notes.md quiet 'pkill -f vite'

check changelog-for-users edit CHANGELOG.md fire '- Added `--json` output to `status`'
check changelog-for-users edit packages/cli/CHANGELOG.md fire '- Fixed crash on empty config'
check changelog-for-users edit README.md quiet '- Added `--json` output to `status`'

if [ "$failures" -ne 0 ]; then
  echo "rules: $failures check(s) failed"
  exit 1
fi
echo "rules: all checks passed"
