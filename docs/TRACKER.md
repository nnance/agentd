# agentd work tracker

Living tracker for the build. Update it in the same commit as the work it describes.
Design document: https://claude.ai/artifact/2bW2eg3eovzWgjgwNW3ACe

Status key: `todo` · `doing` · `done` · `blocked` · `dropped`

## Phases

| Phase | Scope | Status |
| --- | --- | --- |
| 0 | Spikes: verify the design's assumptions | doing |
| 1 | Prototype: one agent, inbox loop, ACP driver, `board` tool, run records, local board | doing |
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
| P1 | Project scaffold (TypeScript, tests, lint, CI) | done | TypeScript 7 strict ESM, vitest, `build`/`typecheck`/`test`; spikes in `spikes/`. CI workflow added in Phase 1 (unverified: can't run Actions from the build container); no linter yet (FU6) |
| P2 | Config loader (`agentd.config.ts`, `defineConfig`) | done | `src/config`: zod schema, path-named errors, `.ts` config loaded by Node type stripping; `board.dir` or `board.url` |
| P3 | Board gateway (profiles, channels, schemas) | done | `src/board/gateway.ts`: channels, `agentd-run@1`, one-time boot record (`id: agentd-boot`), follow `<agent>/chat` and `<agent>/events` (was `<agent>/`, FU22), narrowed tool handle |
| P4 | Inbox loop: wake, batch with debounce, acknowledge, settle | done | `src/ingest`: list unread then `inbox.wait`; `arrived`/`woke` only; debounce; list is the truth, events are wake-ups; `typing` as the acknowledgement |
| P5 | ACP `HarnessDriver` for Claude Code: new and resume | done | `src/harness`: generic `AcpDriver` (resume → load → new, system prompt append, allow-all, env stripping, kill on close) + `claude-code` driver. Real adapter exercised up to `initialize` only (by hand); everything else against the mock |
| P6 | Mock ACP agent for tests | done | `test/mock-agent.ts`: modes reply, silent, hang, reply-then-hang, impersonate, spam, slow; calls the `board` tool over MCP; JSON-lines log for assertions |
| P7 | `board` tool over MCP on a narrowed handle | done | `src/toolkit`: Streamable HTTP on 127.0.0.1, per-run path + bearer token; rejects `--as` and other identity flags; refuses blocking/admin commands; `sendsPerRun`; idempotency keys |
| P8 | Run records in `<agent>/runs` | done | `src/runs/records.ts`: root per run key (`id: run-<key>`), labels for thread/key/status/session, settle reply with the final block. See `docs/architecture.md` |
| P9 | End-to-end tests for the three "done when" criteria | done | A and C in `test/e2e.test.ts` (in-process); B and C-after-restart in `test/restart.test.ts` (daemon child process, SIGKILL) |
| P10 | Independent verification pass | done | A, B and C hold for the paths the tests cover; found message-loss windows around crashes, concurrent sends, run-record tampering, loop death on board errors, a hanging `initialize`. FU20 to FU25; known-bug tests are `it.fails` |

## Follow-ups

Found during the build. Add a row; do not fix out of scope.

| ID | Found in | Item | Status |
| --- | --- | --- | --- |
| FU1 | Board API spike | `vb()` accepts `--as <profile>` on a narrowed handle and posts as that profile: the `board` tool must reject `--as`/`--as=` (and `--url`, `--scope`) before calling `vb()` | done: also `--avatar`, `--team`, `--name`, `--ensure` (no short forms in 0.81); tested |
| FU2 | Board API spike | `vb()` `refuse` matches only top-level commands (`'inbox'`, not `'inbox mark'`): refuse `tail`, `wait`, `inbox`, `schedule`, `grants`, `sync`, `sources` in the agent tool | done: also `tasks` (`tasks run` runs a program), `channels`, `hooks`, `download`, … (`src/toolkit/argv.ts`) |
| FU3 | S1 | Own `inbox.mark` wakes `inbox.wait` on `local()` (docs say it should not): ingest treats only `arrived`/`woke` as wake-ups; recheck on the hosted board | done locally; recheck on the hosted board (S2) |
| FU4 | S1 | At startup each profile must write once (boot record) and follow `<agent>/` before anything posts, or mentions and channel posts are lost | done |
| FU5 | S3 | `bypassPermissions` is refused when the daemon runs as root (no `IS_SANDBOX`): decide between a non-root service user and auto-answering `session/request_permission`; ask the owner (Q1) | todo |
| FU6 | P1 | Add a linter and CI (GitHub Actions: typecheck, test) | doing: CI workflow added (install, typecheck, test, build), not yet seen running; no linter |
| FU7 | S3 | Consider MCP-over-ACP (`type: 'acp'` MCP server, advertised by the adapter) for the `board` tool instead of an HTTP port; its SDK helper needs `@modelcontextprotocol/server` 2.x | todo |
| FU8 | Board API spike | `local()` scheduler timers and in-process waits do not hold the event loop open; tests that wait on schedules need a keep-alive | done: `agentd start` and the tests hold the loop open |
| FU9 | S3 | Verify on the host: logged-out error shape, resume across adapter restart, appended system prompt, HTTP MCP tool call, `settingSources` override via `_meta.claudeCode.options` | todo |
| FU10 | P4 | The agent's own post in a thread marks the thread read up to that post (found in Phase 1, `local()`), which swallows messages others wrote mid-run and makes a crashed run's thread look done. Handled: after settling, later messages by others are marked unread again; at startup, `running` records are re-marked unread. Recheck on the hosted board | doing |
| FU11 | P8 | Two daemons on one board would both run the same items: claim a run with a label CAS (`if: { 'agentd.status': null }`) on the run record | todo |
| FU12 | P7 | The tool's handle can only read/post in `<agent>/chat` and `<agent>/events`: the agent cannot answer an `@mention` in another channel | todo |
| FU13 | P4 | A batch reads the newest 200 replies of a thread; page further for longer threads | todo |
| FU14 | P5 | Call `checkLogin()` at startup / in `agentd doctor`; implement `agentd status` | todo |
| FU15 | P8 | Exactly-once covers the n-th send of a repeated run only: if the repeated turn sends more or differently, those go out. Consider telling a repeated run what it already sent | todo |
| FU16 | P2 | No automated test for `board.url` (`vb serve`); checked by hand once. `url` reaches `board()` via `BOARD_URL` on the daemon's process | todo |
| FU17 | P5 | Without a sandbox (F2), the harness's own shell can open a `local()` board folder or `vb serve`'s token file and bypass the `board` tool's guards | todo |
| FU18 | P5 | Harness stderr is dropped (only byte counts are logged at debug): keep a per-run log file for debugging | todo |
| FU19 | P4 | A session that fails to open leaves the record `running` and the item unread; the loop skips it until the item changes. No retry backoff and no alert to the owner | todo |
| FU20 | P10 | Messages lost around a crash: a repeated run reuses the interrupted key, so a reply to a message that arrived mid-run or while the daemon was down dedupes against the first reply; a crash between the settle label and the re-mark-unread step leaves mid-run messages read | done: the run key is always the batch's (a grown batch gets a new key and supersedes the interrupted record); marks happen before the status label, the run's last write. Crash-point sweep test + restart test |
| FU21 | P10 | Concurrent `board` tool sends in one run get the same idempotency ordinal: the second returns the first message and is reported as sent | done: a run's tool calls are serialised |
| FU22 | P10 | The tool's handle can edit and delete the daemon's run records in `<agent>/runs`; a tampered `items` list stops the agent's loop at startup | done: the tool handle covers `<agent>/chat` and `<agent>/events` only; the profile follows only those; deleted records are ignored; a bad record no longer stops reconcile |
| FU23 | P10 | Any error outside a run (reconcile, `inbox.items`, `inbox.wait`, e.g. a `vb serve` restart) ends the agent's loop for good while the daemon keeps running | done: supervised workers restart with backoff; `board.url` handle re-opened; `agentd start` exits 1 if a worker dies |
| FU24 | P10 | `driver.open` has no timeout: a harness that never answers `initialize` wedges the agent, and SIGTERM then never completes | done: open bounded by `openTimeoutMs` (60 s) and the shutdown signal; the harness's process group is killed |
| FU25 | P10 | Relative harness `args` resolve against the agent home (the harness's cwd), not the config's folder; the README example used one | done: a command containing `/` and args starting with `./`/`../` resolve against the config's folder |
| FU26 | fix pass | A harness that dies mid-turn settles the run `failed` and marks its messages read: they get no answer (logged at `error`). Decide a retry/alert policy (e.g. tell the owner on the board) in Phase 2 | todo |
| FU27 | fix pass | The harness environment is a denylist: credentials other than the ones stripped (cloud keys, other API tokens in the daemon's env) pass through. Consider an allowlist | todo |
| FU28 | fix pass | A signal that arrives while `agentd start` is still loading its config ends the process by the default handler (exit 143) rather than a clean exit 0; nothing has started by then | todo |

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
| 2026-12-14 | Run key = hash(agent, thread, batch message IDs), reused from a `running` record; every send carries idempotency key `agentd-<key>-<n>`; interrupted runs repeat at startup (see `docs/architecture.md`) |
| 2026-12-14 | The `board` tool takes `{ args: string[] }` (vb argv), not a command string, to avoid shell quoting |
| 2026-12-14 | Cross-process tests share one `local()` folder between test and daemon (works; ~3 s wake latency) rather than `vb serve` |
