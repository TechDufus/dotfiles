---
description: Delegate one assignment to a named ACP worker, e.g. /acp agy say ping
argument-hint: "<worker> <assignment>"
---

Use exactly one `acpx exec`. No swarm, council, native substitute, or answering for the worker.

1. Match the worker exactly against the active profile's `cabinets.yml` across all cabinets. Missing argument or unknown worker? Show `/acp <worker> <assignment>` and the available names, then stop. Naming a worker selects only that worker, not extra permissions.
2. Read `skill://swarm` for ACP dispatch, isolation and cleanup only. Use the trusted `agy acp` or `omp-*` launcher for that name. Pass the assignment as literal stdin with `exec --file -`, never as shell code or flags.
3. No project access needed? Use an empty temporary directory with tools and MCP disabled. For `agy`, use a `tools: []` custom agent with default customizations off. For project work, follow the checkout and authorization rules in `swarm`.
4. Wait for the result. Report failures without retrying another worker. Return the worker's answer verbatim for reply-only requests. For edits, inspect the diff, integrate only requested changes, and verify them.

Worker: $1
Assignment: $@[2]
