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
| S1 | Messages posted by `clock` / `system` profiles arrive in the agent profile's inbox | done | Yes on `local()` and `vb serve`, once the agent profile follows the channel (`inbox.follow({ channel: '<agent>/' })`); only posts after the follow arrive. Mentions resolve only after the profile's first write. Own posts never arrive. Marks and cursors survive a restart. Own `mark` wakes `inbox.wait` (`change: 'read'`), against the docs. See `docs/spikes.md#s1` |
| S2 | `BOARD_TOKEN` gives full SDK access off Vercel | blocked | Needs the owner's Vercel team; check on the host |
| S3 | `claude-agent-acp` runs headless on a subscription login: resume, appended system prompt, HTTP MCP, no-prompt mode, loads user and project skills | blocked | Partial done: `initialize` advertises `loadSession`, `resume`, `close`, `systemPrompt` (append + override), MCP http/sse/acp, terminal auth methods. Default mode `auto`; `bypassPermissions` unavailable as root without `IS_SANDBOX`; `settingSources: user, project, local` by default. Logged-out error shape not observed: this container supplies a credential to the CLI. Rest needs the host. See `docs/spikes.md#s3` |
| S4 | Agent SDK monthly credit is large enough for always-on use | blocked | Owner to confirm plan and budget |
| S5 | Board rate limits are adequate for the inbox loop | doing | Local done: post to `inbox.wait` wake p50 7 ms in-process, 36 ms over `vb serve`; 500 concurrent posts, no errors. Hosted limits still unknown (needs S2) |
| S6 | Slack mirror sets `author.person` for owner verification | blocked | Needs hosted board + Slack |
| S7 | Current package versions match the design (`@vercel/board` 0.81, `@agentclientprotocol/sdk` 2.15, `claude-agent-acp` 0.117) | done | Board API matches except where noted; ACP SDK's connection classes are gone (app API: `client()`/`agent()`, `onRequest`, `connectWith`), default protocol still v1, resume and `systemPrompt` now stable v1. Mock agent + client round-trip and resume run. See `docs/spikes.md#api-differences-from-the-design` |

## Phase 1: prototype

Done when: a post in a channel gets a reply in its thread; killing the daemon mid-run and restarting yields one reply, not two; a second message resumes the same session.

| ID | Item | Status | Notes |
| --- | --- | --- | --- |
| P1 | Project scaffold (TypeScript, tests, lint, CI) | done | TypeScript 7 strict ESM, vitest, `build`/`typecheck`/`test`; spikes in `spikes/`. No linter and no CI yet (FU6) |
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
| FU1 | Board API spike | `vb()` accepts `--as <profile>` on a narrowed handle and posts as that profile: the `board` tool must reject `--as`/`--as=` (and `--url`, `--scope`) before calling `vb()` | todo |
| FU2 | Board API spike | `vb()` `refuse` matches only top-level commands (`'inbox'`, not `'inbox mark'`): refuse `tail`, `wait`, `inbox`, `schedule`, `grants`, `sync`, `sources` in the agent tool | todo |
| FU3 | S1 | Own `inbox.mark` wakes `inbox.wait` on `local()` (docs say it should not): ingest treats only `arrived`/`woke` as wake-ups; recheck on the hosted board | todo |
| FU4 | S1 | At startup each profile must write once (boot record) and follow `<agent>/` before anything posts, or mentions and channel posts are lost | todo |
| FU5 | S3 | `bypassPermissions` is refused when the daemon runs as root (no `IS_SANDBOX`): decide between a non-root service user and auto-answering `session/request_permission`; ask the owner (Q1) | todo |
| FU6 | P1 | Add a linter and CI (GitHub Actions: typecheck, test) | todo |
| FU7 | S3 | Consider MCP-over-ACP (`type: 'acp'` MCP server, advertised by the adapter) for the `board` tool instead of an HTTP port; its SDK helper needs `@modelcontextprotocol/server` 2.x | todo |
| FU8 | Board API spike | `local()` scheduler timers and in-process waits do not hold the event loop open; tests that wait on schedules need a keep-alive | todo |
| FU9 | S3 | Verify on the host: logged-out error shape, resume across adapter restart, appended system prompt, HTTP MCP tool call, `settingSources` override via `_meta.claudeCode.options` | todo |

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
