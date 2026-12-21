---
name: verification
description: Prove the effective state and idempotence of configuration-management changes (mise dotfiles and bootstrap tasks, Ansible roles and playbooks, other declarative config) before reporting them done.
---

# Managed-configuration verification

Demonstrate effective state with the evidence that is safe and applicable:

- Apply the change to an isolated target (scratch HOME/XDG/mise directories, a container, or a VM), then confirm a second run changes nothing. Apply to a live machine only when the user authorizes it.
- Inspect the exact managed configuration value or the resulting runtime behavior.
- For a bug fix, a reproduction showing that the original failure is gone may provide the needed proof.

If a dependency needed for this scoped verification is unavailable, report that limitation honestly.

## Not enough by itself

- A syntax check.
- An unrelated broad test suite.
- A successful file write or formatter run.
- YAML that merely looks valid.
