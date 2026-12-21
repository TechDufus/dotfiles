---
description: Flaky or failing tests are broken code; never add retries, skips, or reruns to get green
condition:
  - '@?pytest\.mark\.(?:flaky|skip|skipif|xfail)\b'
  - '--reruns\b'
  - '\bjest\.retryTimes\('
  - '\bthis\.retries\('
  - '\b(?:it|test|describe)\.(?:skip|todo)\('
  - '\b(?:xit|xtest|xdescribe)\('
  - '\bt\.Skip(?:Now|f)?\('
  - '#\[ignore\b'
  - '(?m)^\s*retries\s*[=:]\s*[1-9]'
scope: "tool:edit, tool:write"
interruptMode: never
---

You just added a test retry, rerun, or skip. A flaky test is broken code: the test, the code under test, or the environment is wrong. If you added this because the test fails or flakes, revert it and fix the cause.

Allowed only when:

- the skip names a real capability gap and its reason sits on the same line (`t.Skip("needs /dev/kvm")`, `@pytest.mark.skipif(sys.platform == "win32", reason="...")`, `#[ignore = "needs network"]`), or
- the repository already documents this retry policy.

NEVER weaken, skip, or retry a test to make your change pass.
