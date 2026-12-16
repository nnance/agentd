# src/memory

Record-only memory (Phase 2, P2.7): Claude Code manages the agent's memory; agentd records it to
`<agent>/memory` on the board, one way. `path.ts` finds the folder, `scan.ts` reads it (bounded,
read-only, secret filter), `recorder.ts` upserts one message per file, `setup.ts` keeps the
channel private and reports to `doctor`. See README, "Memory", and docs/architecture.md.
