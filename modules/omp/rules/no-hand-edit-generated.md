---
description: Lockfiles and generated code are outputs; change their inputs and regenerate
condition:
  - '[\s\S]'
scope: "tool:edit(*.lock), tool:write(*.lock), tool:edit(package-lock.json), tool:write(package-lock.json), tool:edit(pnpm-lock.yaml), tool:write(pnpm-lock.yaml), tool:edit(go.sum), tool:write(go.sum), tool:edit(*.pb.go), tool:write(*.pb.go), tool:edit(*_pb2.py), tool:write(*_pb2.py), tool:edit(*.generated.*), tool:write(*.generated.*)"
interruptMode: tool-only
---

You are hand-editing a lockfile or generated file. The next regeneration will overwrite it, and the mismatch stays hidden until then.

Change the source instead and rerun the tool that produces this file:

- **Lockfiles:** change the manifest, then run the package manager (`bun install`, `cargo update -p <crate>`, `go mod tidy`, `uv lock`, `npm install`).
- **Generated code:** change the schema or `.proto` input, then run the generator the repo uses (check AGENTS.md, the justfile or Makefile, `go generate`, `buf generate`).
- **Merge conflicts:** take either side, then regenerate. NEVER resolve conflict markers by hand.

Commit the regenerated file together with the input that changed it.
