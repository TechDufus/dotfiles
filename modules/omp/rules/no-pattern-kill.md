---
description: Kill only processes you started, by their handle; never by name pattern
condition:
  - '\bpkill\b'
  - '\bkillall\b'
  - '\bkill\b[^\n]*\$\(\s*(?:pgrep|pidof)\b'
  - '\b(?:pgrep|pidof)\b[^\n]*\|\s*xargs\s+kill\b'
scope: "tool:bash"
interruptMode: tool-only
---

Killing by name pattern also hits processes that other agents, sessions, editors, or the user are running on this machine. That includes builds holding a lock that other work is waiting on.

- Stop only what you started, through the handle you were given (`proc://<id>/kill`, the job ID, or a PID you recorded when you started it).
- A build waiting on a lock is queued, not stuck. Wait for it.
- Ask before touching any process you did not start.
