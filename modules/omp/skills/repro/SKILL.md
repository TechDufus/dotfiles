---
name: repro
description: Reproduce and diagnose bugs, regressions, performance changes, or behavior that differs across environments. Establish a failing baseline and verify the same scenario after a fix.
condition: Use for reproduction requests, unexplained failures, or investigations where local results differ from what a user or another environment observes.
---

# Reproduce and diagnose

Honor the requested scope. An investigation is read-only unless the user requests a fix. Never deploy, modify shared data, trigger paid workloads, or use live credentials as a side effect of reproducing a bug. Follow the repository's own safety and verification rules.

1. **Define the observation.** Name the affected caller, minimal input and ordering, expected outcome, and observed failure. Treat the user's report as evidence. Reuse existing traces or a failing test rather than rerunning a slow or destructive case just to confirm it.
2. **Check what actually ran.** Compare the reported and available environments only on relevant dimensions: source revision vs serving artifact, effective flags, versions, dataset, identity or permissions, load and timing. Distinguish a local process from a deployed service. Keep credentials, request bodies and identifying data out of evidence.
3. **Isolate a discriminator.** Choose the smallest safe probe that separates competing explanations. Use disposable state and sanitized fixtures. Hold other variables fixed. For intermittent failures record attempts, failures and timings; a single passing retry is not a fix. When a controlled reproduction isn't possible, state what is missing, the best-supported hypotheses, and one next observation that would distinguish them. Don't patch guesses.
4. **Trace the cause.** Follow the failing input through the actual caller to the violated contract. State what evidence rules out the nearest alternative. Separate confirmed cause, contributing conditions, and unknowns. If only diagnosis was requested, stop here.
5. **Fix and verify.** Correct the owning behavior with the smallest justified change. Replay the same input, environment and oracle against the changed code and check the relevant caller and failure path. Identify what changed between runs. If only local behavior was verified, say which serving target remains unverified.

For measurable changes, preserve comparable baseline and candidate evidence. With the `bench` tool, record actual independent samples per scenario with stable suite, dataset, environment, units, direction and a practical threshold chosen before comparison. Pair speed or cost with output quality and errors where relevant. Compare by run IDs; reuse existing evidence for summaries rather than regenerating it. Never pool different scenarios as repeated trials or turn missing evidence into a zero.

Lead with the finding and its confidence. Include the shortest safe reproducer, before/after observations, relevant revision or environment, and any remaining uncertainty. Don't create a report file unless requested.
