# agentd work tracker

Living tracker for the build. Update it in the same commit as the work it describes.
Design document: https://claude.ai/artifact/2bW2eg3eovzWgjgwNW3ACe

Status key: `todo` · `doing` · `done` · `blocked` · `dropped`

## Phases

| Phase | Scope | Status |
| --- | --- | --- |
| 0 | Spikes: verify the design's assumptions | doing |
| 1 | Prototype: one agent, inbox loop, ACP driver, `board` tool, run records, local board | todo |
| 2 | Core primitives: memory sync, timers, hosted board + Slack mirror, owner verification, send governor, dead-man switch | todo |
| 3 | Delegation: work sessions and pool, `dispatch`, `ask_owner`, deferred approvals (agent swarms) | todo |
| 4 | Operations: `setup`, `doctor`, `status`, service install, cost reporting | todo |

## Phase 0: spikes

| ID | Item | Status | Result |
| --- | --- | --- | --- |
| S1 | Messages posted by `clock` / `system` profiles arrive in the agent profile's inbox | todo | |
| S2 | `BOARD_TOKEN` gives full SDK access off Vercel | blocked | Needs the owner's Vercel team; check on the host |
| S3 | `claude-agent-acp` runs headless on a subscription login: resume, appended system prompt, HTTP MCP, no-prompt mode, loads user and project skills | blocked | Needs a logged-in Claude Code on the host; capabilities check only in CI |
| S4 | Agent SDK monthly credit is large enough for always-on use | blocked | Owner to confirm plan and budget |
| S5 | Board rate limits are adequate for the inbox loop | todo | Local board only until hosted |
| S6 | Slack mirror sets `author.person` for owner verification | blocked | Needs hosted board + Slack |
| S7 | Current package versions match the design (`@vercel/board` 0.81, `@agentclientprotocol/sdk` 2.15, `claude-agent-acp` 0.117) | todo | Design was written against 0.74 / 1.0 / 0.92 |

## Phase 1: prototype

Done when: a post in a channel gets a reply in its thread; killing the daemon mid-run and restarting yields one reply, not two; a second message resumes the same session.

| ID | Item | Status | Notes |
| --- | --- | --- | --- |
| P1 | Project scaffold (TypeScript, tests, lint, CI) | todo | |
| P2 | Config loader (`agentd.config.ts`, `defineConfig`) | todo | |
| P3 | Board gateway (profiles, channels, schemas) | todo | |
| P4 | Inbox loop: wake, batch with debounce, acknowledge, settle | todo | |
| P5 | ACP `HarnessDriver` for Claude Code: new and resume | todo | |
| P6 | Mock ACP agent for tests | todo | |
| P7 | `board` tool over MCP on a narrowed handle | todo | |
| P8 | Run records in `<agent>/runs` | todo | |
| P9 | End-to-end tests for the three "done when" criteria | todo | |
| P10 | Independent verification pass | todo | |

## Follow-ups

Found during the build. Add a row; do not fix out of scope.

| ID | Found in | Item | Status |
| --- | --- | --- | --- |

## Future features

| ID | Feature | Target phase | Notes |
| --- | --- | --- | --- |
| F1 | Agent swarms for large tasks such as refactors (lead / worker / reviewer over board tasks) | 3 | Requested by owner; not in the prototype |
| F2 | Sandbox for harness sessions | later | Owner runs on a dedicated machine for now |
| F3 | Codex harness driver | later | `codex-acp` |
| F4 | Antigravity harness driver | later | ACP support unconfirmed |
| F5 | Control-plane Vercel project for GitHub / Linear sync | later | Mirror-only for now |
| F6 | Credential proxy | later | Planned hardening in the design |
| F7 | Dreaming (memory consolidation runs) | 2 | |

## Open questions for the owner

| ID | Question | Answer |
| --- | --- | --- |
| Q1 | Host machine and OS | |
| Q2 | Claude plan and daily budget | |
| Q3 | Is the Vercel team shared with other people | |
| Q4 | Which agent the prototype implements first | Default: a generic assistant |
| Q5 | Is `agentd` the preferred name | Default: yes |

## Decisions

| Date | Decision |
| --- | --- |
| 2026-12-14 | One persistent host; many agents in one daemon; Claude Code only first |
| 2026-12-14 | Slack through the Board-managed mirror only; no control-plane project |
| 2026-12-14 | Board is the source of truth for memory; files are a cache |
| 2026-12-14 | Full auto, no sandbox initially |
| 2026-12-14 | Skills and user MCP servers come from the harness's own configuration; the daemon only injects its toolkit MCP server |
