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
| P3 | Board gateway (profiles, channels, schemas) | done | `src/board/gateway.ts`: channels, `agentd-run@2` (FU34), one-time boot record (`id: agentd-boot`), follow `<agent>/chat` and `<agent>/events` (was `<agent>/`, FU22), narrowed tool handle |
| P4 | Inbox loop: wake, batch with debounce, acknowledge, settle | done | `src/ingest`: list unread then `inbox.wait`; `arrived`/`woke` only; debounce; list is the truth, events are wake-ups; `typing` as the acknowledgement |
| P5 | ACP `HarnessDriver` for Claude Code: new and resume | done | `src/harness`: generic `AcpDriver` (resume → load → new, system prompt append, allow-all, env stripping, kill on close) + `claude-code` driver. Real adapter exercised up to `initialize` only (by hand); everything else against the mock |
| P6 | Mock ACP agent for tests | done | `test/mock-agent.ts`: modes reply, silent, hang, reply-then-hang, impersonate, spam, slow, dash, refusal, max_tokens, no-mcp, no-tool, crash; `--fail auth\|quota\|<errorKind>\|crash` with a switch file; modes and `set_mode` (`--no-bypass`); `auth/status` (`--auth`); tool_call / plan / usage / mode updates and an ExitPlanMode-style option list on every prompt; calls the `board` tool over MCP; JSON-lines log for assertions |
| P7 | `board` tool over MCP on a narrowed handle | done | `src/toolkit`: Streamable HTTP on 127.0.0.1, per-run path + bearer token; rejects `--as` and other identity flags; refuses blocking/admin commands; `sendsPerRun`; idempotency keys |
| P8 | Run records in `<agent>/runs` | done | `src/runs/records.ts`: root per run key (`id: run-<key>`), labels for thread/key/status/session, settle reply with the final block. See `docs/architecture.md` |
| P9 | End-to-end tests for the three "done when" criteria | done | A and C in `test/e2e.test.ts` (in-process); B and C-after-restart in `test/restart.test.ts` (daemon child process, SIGKILL) |
| P10 | Independent verification pass | done | A, B and C hold for the paths the tests cover; found message-loss windows around crashes, concurrent sends, run-record tampering, loop death on board errors, a hanging `initialize`. FU20 to FU25; known-bug tests are `it.fails` |
| P11 | Code review against claude-agent-acp 0.117 and a macOS host, before the owner's first real run | done | Outages (auth / limit / harness) leave messages unread, back off to 15 min and post one notice; `board` tool `{ args, text? }`; permission mode `bypassPermissions` set after open with fallback; per-harness `env` and `settingSources`; harness stderr log; first-run defaults (bundled adapter, `~/`); macOS in CI; README first-run guide. FU29 to FU33 |

## Follow-ups

Found during the build. Add a row; do not fix out of scope.

| ID | Found in | Item | Status |
| --- | --- | --- | --- |
| FU1 | Board API spike | `vb()` accepts `--as <profile>` on a narrowed handle and posts as that profile: the `board` tool must reject `--as`/`--as=` (and `--url`, `--scope`) before calling `vb()` | done: also `--avatar`, `--team`, `--name`, `--ensure` (no short forms in 0.81); tested |
| FU2 | Board API spike | `vb()` `refuse` matches only top-level commands (`'inbox'`, not `'inbox mark'`): refuse `tail`, `wait`, `inbox`, `schedule`, `grants`, `sync`, `sources` in the agent tool | done: also `tasks` (`tasks run` runs a program), `channels`, `hooks`, `download`, … (`src/toolkit/argv.ts`) |
| FU3 | S1 | Own `inbox.mark` wakes `inbox.wait` on `local()` (docs say it should not): ingest treats only `arrived`/`woke` as wake-ups; recheck on the hosted board | done locally; recheck on the hosted board (S2) |
| FU4 | S1 | At startup each profile must write once (boot record) and follow `<agent>/` before anything posts, or mentions and channel posts are lost | done |
| FU5 | S3 | `bypassPermissions` is refused when the daemon runs as root (no `IS_SANDBOX`): decide between a non-root service user and auto-answering `session/request_permission`; ask the owner (Q1) | done: the host runs as a normal user (Q1). `permissionMode` (default `bypassPermissions`) is set with `session/set_mode` after open; where the session doesn't offer it, a warning and the allow-all responder (which picks plan-mode exits by option ID) |
| FU6 | P1 | Add a linter and CI (GitHub Actions: typecheck, test) | doing: CI workflow (install, typecheck, test, build) on ubuntu-latest and macos-latest, not yet seen running; no linter |
| FU7 | S3 | Consider MCP-over-ACP (`type: 'acp'` MCP server, advertised by the adapter) for the `board` tool instead of an HTTP port; its SDK helper needs `@modelcontextprotocol/server` 2.x | todo |
| FU8 | Board API spike | `local()` scheduler timers and in-process waits do not hold the event loop open; tests that wait on schedules need a keep-alive | done: `agentd start` and the tests hold the loop open |
| FU9 | S3 | Verify on the host: logged-out error shape, resume across adapter restart, appended system prompt, HTTP MCP tool call, `settingSources` override via `_meta.claudeCode.options` | todo |
| FU10 | P4 | The agent's own post in a thread marks the thread read up to that post (found in Phase 1, `local()`), which swallows messages others wrote mid-run and makes a crashed run's thread look done. Handled: after settling, later messages by others are marked unread again; at startup, `running` records are re-marked unread. Recheck on the hosted board | doing |
| FU11 | P8 | Two daemons on one board would both run the same items: claim a run with a label CAS (`if: { 'agentd.status': null }`) on the run record | todo |
| FU12 | P7 | The tool's handle can only read/post in `<agent>/chat` and `<agent>/events`: the agent cannot answer an `@mention` in another channel | todo |
| FU13 | P4 | A batch reads the newest 200 replies of a thread; page further for longer threads | todo |
| FU14 | P5 | Call `checkLogin()` at startup / in `agentd doctor`; implement `agentd status` | doing: `checkLogin()` runs once per agent at startup and logs an error when the harness is not logged in. `doctor` / `status` are Phase 4 |
| FU15 | P8 | Exactly-once covers the n-th send of a repeated run only: if the repeated turn sends more or differently, those go out. Consider telling a repeated run what it already sent | todo |
| FU16 | P2 | No automated test for `board.url` (`vb serve`); checked by hand once. `url` reaches `board()` via `BOARD_URL` on the daemon's process | done: `test/restart.test.ts` starts `vb serve` (own `HOME` for the token) and a daemon child on it |
| FU17 | P5 | Without a sandbox (F2), the harness's own shell can open a `local()` board folder or `vb serve`'s token file and bypass the `board` tool's guards | todo |
| FU18 | P5 | Harness stderr is dropped (only byte counts are logged at debug): keep a per-run log file for debugging | done: per agent, `<home>/agents/<agent>/logs/harness.log`, rotated at 5 MB |
| FU19 | P4 | A session that fails to open leaves the record `running` and the item unread; the loop skips it until the item changes. No retry backoff and no alert to the owner | done: a failure to open is a `harness` outage: record `failed` (harness), item unread, backoff to 15 min, one notice in `<agent>/chat` |
| FU20 | P10 | Messages lost around a crash: a repeated run reuses the interrupted key, so a reply to a message that arrived mid-run or while the daemon was down dedupes against the first reply; a crash between the settle label and the re-mark-unread step leaves mid-run messages read | done: the run key is always the batch's (a grown batch gets a new key and supersedes the interrupted record); marks happen before the status label, the run's last write. Crash-point sweep test + restart test |
| FU21 | P10 | Concurrent `board` tool sends in one run get the same idempotency ordinal: the second returns the first message and is reported as sent | done: a run's tool calls are serialised |
| FU22 | P10 | The tool's handle can edit and delete the daemon's run records in `<agent>/runs`; a tampered `items` list stops the agent's loop at startup | done: the tool handle covers `<agent>/chat` and `<agent>/events` only; the profile follows only those; deleted records are ignored; a bad record no longer stops reconcile |
| FU23 | P10 | Any error outside a run (reconcile, `inbox.items`, `inbox.wait`, e.g. a `vb serve` restart) ends the agent's loop for good while the daemon keeps running | done: supervised workers restart with backoff; `board.url` handle re-opened; `agentd start` exits 1 if a worker dies |
| FU24 | P10 | `driver.open` has no timeout: a harness that never answers `initialize` wedges the agent, and SIGTERM then never completes | done: open bounded by `openTimeoutMs` (60 s) and the shutdown signal; the harness's process group is killed |
| FU25 | P10 | Relative harness `args` resolve against the agent home (the harness's cwd), not the config's folder; the README example used one | done: a command containing `/` and args starting with `./`/`../` resolve against the config's folder |
| FU26 | fix pass | A harness that dies mid-turn settles the run `failed` and marks its messages read: they get no answer (logged at `error`). Decide a retry/alert policy (e.g. tell the owner on the board) in Phase 2 | done: an outage (category `harness`), as are auth and usage-limit failures: messages stay unread, backoff, one notice per outage, answered on recovery (sends dedupe). Other turn errors still settle `failed` and mark read |
| FU27 | fix pass | The harness environment is a denylist: credentials other than the ones stripped (cloud keys, other API tokens in the daemon's env) pass through. Consider an allowlist | todo |
| FU28 | fix pass | A signal that arrives while `agentd start` is still loading its config ends the process by the default handler (exit 143) rather than a clean exit 0; nothing has started by then | todo |
| FU29 | code review | Outage backoff ignores the reset time a quota error carries (`data.resetsAt` from claude-agent-acp's -32003): retries up to every 15 min until then. Wait until `resetsAt` (capped) instead | todo |
| FU30 | code review | A turn that ends normally with zero requests to the `board` MCP server is taken for a harness outage. Assumes Claude Code connects to HTTP MCP servers at session start; recheck on the host (with S3/FU9) | todo |
| FU31 | code review | Not exercised against the real adapter (no prompts allowed in the build container): `session/set_mode` to `bypassPermissions`, `_meta.claudeCode.options.settingSources`, the error shapes for auth/limit, `auth/status` answers, `--cli auth status`. All from the 0.117 source; check on the first real run | todo |
| FU32 | code review | The model can pass `--file`/`--attach` to `post`/`reply`; `vb()` runs in the daemon and reads the file. No new access (the harness reads files itself, no sandbox) but file contents can reach the board | todo |
| FU33 | code review | An outage holds the agent's whole worker: other threads of the same agent wait too (by design: the harness is the shared resource); a long outage also delays timers once Phase 2 adds them | todo |
| FU34 | owner's first run | `agentd start` failed on a board the first build had used: `agentd-run@1 is registered with another definition` (the review fixes added `reason` to @1 in place). Fixed: @2 for the current definition, @1 kept as it was and still read; `src/board/schema-versions.test.ts` fingerprints every version so a definition can't change under its version again (architecture.md, "Schema versions") | done |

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
| Q1 | Host machine and OS | Mac Studio, macOS on Apple Silicon; agentd runs as a normal user (not root), later under launchd |
| Q2 | Claude plan and daily budget | Claude Max; budget to be set after the first run. S4 (Agent SDK credit) stays open |
| Q3 | Is the Vercel team shared with other people | Yes, with one other person: Phase 2 needs private channels or a separate board for the agents |
| Q4 | Which agent the prototype implements first | Not a build concern: agents are configuration. Note: a dispatcher agent depends on Phase 3 (work dispatch) |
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
| 2026-12-15 | The `board` tool takes `{ args, text? }`: message text goes after `--`, so markdown lists and "-5" are text |
| 2026-12-15 | Auth, usage-limit and harness failures are outages: messages stay unread, the agent backs off (30 s doubling to 15 min), one notice per outage in `<agent>/chat` from the daemon |
| 2026-12-15 | Full auto stays the default (`bypassPermissions`, the owner's Claude Code config); `env`, `settingSources` and `permissionMode` are there to narrow it. Documented as "anything your Claude Code can do, the agent can do, auto-approved" |
| 2026-12-14 | Cross-process tests share one `local()` folder between test and daemon (works; ~3 s wake latency) rather than `vb serve` |
