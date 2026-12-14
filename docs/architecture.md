# agentd architecture (as built, Phase 1)

What the prototype does today, and where it falls short. The design document is linked from
[`TRACKER.md`](TRACKER.md); this file describes the code.

## Pieces

```text
agentd start
  └─ Daemon (src/daemon.ts)
       ├─ board gateway (src/board)      one board handle; per agent: channels, schema, boot record, follow
       ├─ Toolkit (src/toolkit/server)    one MCP HTTP listener on 127.0.0.1, one random path + token per run
       └─ per agent:
            InboxLoop (src/ingest)        the agent profile's inbox is the queue; one worker, serial
              └─ Runner (src/runs)        one run = one thread's batch, one harness turn
                   ├─ RunRecords          `<agent>/runs`: the durable run state
                   ├─ BoardTool           `vb()` on the agent's narrowed handle, with guards
                   └─ HarnessDriver       ACP over stdio, one adapter process per run (src/harness)
```

Three rules hold throughout:

1. **The inbox is the event queue.** Unread means pending; `inbox.mark` means done.
2. **The model's own output reaches nobody.** It speaks only through the `board` tool.
3. **Sessions are disposable; the board is the durable state.** Run records and session IDs live on
   the board, not in the daemon's memory.

## Startup, per agent

1. Create `<agent>/chat`, `<agent>/events`, `<agent>/runs` (idempotent) and register the
   `agentd-run@1` schema.
2. `inbox.follow` `<agent>/chat` and `<agent>/events` (and unfollow `<agent>/`, which Phase 1
   builds followed, so posts in `<agent>/runs` don't wake the agent). A follow only catches posts
   made after it (spike S1), so this happens before anything else.
3. Post the boot record in `<agent>/runs` with the fixed idempotency id `agentd-boot`: the profile
   has then written once, so `@agent` mentions resolve, and restarts add no noise.
4. Write `<home>/agents/<agent>/home/CLAUDE.md` from the configured instructions (the harness
   session's working directory).
5. **Reconcile:** every run record still labelled `agentd.status=running` is a run that a crash or
   a shutdown interrupted. Mark its first batched message unread again (`inbox.mark(id, { unread:
   true })`), so the run repeats (see below). A record that can't be repeated is closed as
   `interrupted`; it never stops the agent.
6. List unread items (all pages), then `inbox.wait` from that page's cursor. A new process's
   `wait` without a cursor starts from "now", so the list must come first.

## The loop

- Wait (`inbox.wait`, 60 s long-polls, renewed). Only `change: 'arrived' | 'woke'` is a wake-up:
  the agent's own `mark` also wakes `wait` on `local()` (`change: 'read'`).
- Debounce: keep reading events until none has come for `debounceMs` (default 3 s; tests use 0).
- Re-list unread items. **The list is the truth; events are only wake-ups.** Items are threads, so
  pending work is already grouped by thread: one run per thread, oldest activity first, one at a
  time per agent.
- After the runs, re-list. A run that throws before it settles leaves its item unread; the loop
  skips that item until its `version` changes (something new arrives), so a broken harness cannot
  spin.

## A run

```text
read thread → batch → run key → (already settled? mark only) → running record → typing
  → register tool → open session (resume / load / new) → label session → prompt (pointer)
  → supervise (turn | runMinutes timeout | shutdown) → mark → re-unread mid-run arrivals
  → outcome block → status label (last)
```

- **Batch:** the thread's messages from the item's `unreadFrom` on, in thread order, minus the
  agent's own and deleted ones. Leaving out the agent's own messages matters: a run repeated after
  a crash, when its first reply is already on the board, gets the same batch.
- **Run key:** `sha256(agent, thread, sorted batch IDs)`, 32 hex chars, always. A repeat of the
  same batch gets the same key; a batch that has grown (a message arrived mid-run or while the
  daemon was down) gets a new one, and the older `running` record of the thread is closed as
  `interrupted` ("superseded").
- **Run record:** a root message in `<agent>/runs`, posted with idempotency id `run-<key>`, with an
  `agentd-run@1` block (`status: running`, the batch IDs) and labels `agentd.run` (key),
  `agentd.thread`, `agentd.status`, and once the session is open, `agentd.session`. Settling
  replies to it with the final block (`sent | silent | failed`, sends, stop reason, error), then
  sets the status label. Deleted or unlabelled records are ignored.
- **Prompt:** a pointer, not the content: channel, thread ID, new message IDs, and how to read and
  reply with the `board` tool. The system prompt (ACP `systemPrompt`, `append` mode, when the agent
  advertises it) says the session's output reaches nobody.
- **Outcomes:** `sent` (≥ 1 successful send), `silent` (turn ended, nothing sent), `failed` (the
  turn errored or hit `runMinutes`; the session is cancelled with `session/cancel`, then the
  process is killed after a grace period). Failed runs are settled and marked too, so they don't
  repeat forever; a harness that dies mid-turn is logged at `error` level, and its messages get no
  answer (FU26). A failure to *open* the session (including the open timeout, 60 s by default) is
  not settled: the record stays `running` and the items unread.
- **Mark, before the status label:** `inbox.mark(<newest batch message>)`. Then, because the
  agent's own reply marks the thread read up to the reply (board behaviour found in Phase 1),
  anything others wrote after the batch is marked unread again, so it gets its own run. Only then
  the outcome block and, last, the status label: until the label changes, the record is `running`
  and startup repeats the run.

## Exactly one reply across crashes

The `board` tool rewrites every `post`/`reply` the model makes to carry
`--idempotency-key agentd-<run key>-<n>`, where `n` is the send's place among the run's successful
sends (any key the model gave is dropped). The board returns the first message for a repeated key
from the same profile, for `post` and `reply` alike (checked in Phase 1, also through `vb()`).

If the daemon dies at any point of a run:

1. The record is still `running` (the status label is the run's last write). The thread may read as
   read (the agent's reply marked it), or not.
2. At startup, reconcile marks the record's first batched message unread again. A record that
   can't be repeated (no items, a message that no longer exists) is closed as `interrupted` and
   logged; it never stops the agent.
3. The thread's batch is read again from that message. **Same batch:** same key, so the repeated
   run's sends dedupe against the first run's and the session resumes: no second reply.
   **Grown batch** (something arrived mid-run or while the daemon was down): a new key, the old
   record is superseded, and the run answers the whole batch: the new messages get an answer, and
   the old ones may get a second one. A duplicate is preferred to a lost message.
4. The run settles and marks the items read.

Tests: `test/restart.test.ts` (real daemon child, `SIGKILL` mid-run, with and without a message
arriving while it is down) and the crash-point sweep in `test/e2e.test.ts`, which freezes a run at
each point after the turn (`turn-ended`, `marked`, `remarked`, `outcome-written`), stops that daemon,
starts another on the same board, and checks that a message from before the run, one from mid-run
and one from while it was down are all covered by settled runs. Putting the status label before the
marks makes the sweep fail at `marked`.

**Residual races (known gaps):**

- A repeated run whose model sends *differently* (more messages, or a message the first run did not
  send) posts those: only the n-th send dedupes against the n-th (FU15).
- A grown batch after a crash re-answers the old messages too (by design: duplicate over loss).
- Board writes are not atomic with each other. The sweep covers the points between the run's own
  writes; a kill *inside* one `vb()`/SDK call is the board's to make atomic.
- Two daemons on one board would both run the same items (FU11).

## Session continuity

One harness session per (agent, thread). The session ID is a label on the thread's run records,
written as soon as the session opens, so it survives a crash or restart. The next run in the
thread takes the session of its most recently active record and opens it with `session/resume`
(when advertised), falling back to `session/load` (history replay is not forwarded), then to
`session/new`. A new adapter process is started for every run; the adapter keeps transcripts on
disk, which is what makes resume across processes work (verified with the mock agent only).

## The `board` tool

An MCP server (Streamable HTTP, stateless, JSON responses) on 127.0.0.1 with a random port. Each
run registers a random path and a random bearer token, passed to the session as an `http` MCP
server with an `Authorization` header; the registration is dropped when the run ends. The single
tool, `board`, takes `{ args: string[] }` and runs `vb(handle, args)` on the agent's narrowed
handle: `as(agent, { can: { '<agent>/chat': [...], '<agent>/events': [...] } })` with read, post
and react: not `<agent>/runs`, so the model cannot edit or delete the daemon's run records.
The profile follows only `<agent>/chat` and `<agent>/events` (the old `<agent>/` follow is removed
at startup), and an item in `<agent>/runs` (a mention there) is marked read without a run. Guards:

- Rejects `--as`, `--avatar`, `--url`, `--scope`, `--team`, `--name`, `--ensure` in any position
  and in `--flag=value` form (`--as` switches the profile of a narrowed handle).
- Refuses blocking, daemon-owned, admin and machine commands (`tail`, `wait`, `inbox`, schedules,
  `grants`, syncs, `sources`, `tasks`, `serve`, `channels`, …) via `vb()`'s `refuse`, which matches
  only the top-level command word.
- Enforces `sendsPerRun`, counting posts and replies and also edits and deletes; caps reactions at
  20 per run; counts successful sends for the outcome; injects the idempotency key.
- Calls of one run are serialised, so parallel tool calls can't share an idempotency ordinal. Each
  `vb()` call has a 30 s timeout (`vb()` runs one call at a time per process anyway).

## Harness

`HarnessDriver` / `HarnessSession` (`src/harness/types.ts`). `AcpDriver` spawns `command args` in
the agent's home, with `ANTHROPIC_API_KEY`, `BOARD_TOKEN`, `VERCEL_TOKEN`, `VERCEL_OIDC_TOKEN`,
`BOARD_URL`, `BOARD_PROFILE` and `BOARD_NAME` removed from its environment; speaks ACP v1 over
ndjson stdio; answers every permission request with an allow option (allow-all policy). The
process runs in its own process group. Starting it, `initialize` and opening the session are
bounded by `openTimeoutMs` (60 s) and by the daemon's shutdown signal. On close it sends
`session/close` (when advertised), ends stdin, kills the process if it has not exited after 2 s,
then kills its process group, so nothing it started is left behind. The environment is a denylist:
other credentials in the daemon's environment do pass through (FU27). Relative paths in the
harness command line (a command containing `/`, args starting with `./` or `../`) resolve against
the config file's folder, since the harness runs in the agent's home. The `claude-code` driver is `AcpDriver` with `CLAUDE.md` as the context file and
the configured command (the `claude-agent-acp` adapter). It does not set a permission mode:
`bypassPermissions` is unavailable as root (FU5).

## Supervision

Each agent's worker is supervised. Any error outside a run (the board unreachable, `inbox.wait` or
`inbox.items` failing, preparing the agent) restarts the worker after a backoff (1 s doubling to
60 s, reset once the inbox lists again): profile set-up, reconcile and the loop run again. With
`board.url`, the board handle is re-opened first, so a restarted `vb serve` with a new token is
picked up (checked by hand: the daemon logged `invalid token`, restarted its loop and answered the
next post). If a worker ever ends other than by `stop()`, `Daemon.fatal` rejects and `agentd start`
exits 1. A signal during startup waits for the start in progress, then stops cleanly.

## Known gaps

- Only `<agent>/…` channels: the narrowed handle cannot reply where the agent was `@mentioned`
  in another channel.
- No sandbox: Claude Code's own tools (shell, files) run as the daemon's user. A shell can open a
  `local()` board's folder, or read `vb serve`'s token under `~/.config/board/local/`, and reach
  the board directly, bypassing the `board` tool's guards. The env stripping only removes
  credentials from the environment.
- Threads longer than 200 replies: only the newest 200 are read when building a batch.
- `checkLogin()` is implemented (via `auth/status`) but not called by `agentd start` yet.
- `agentd status` is not implemented.
- The cross-process tests share one `local()` folder between the test and the daemon; a post from
  the test reaches the daemon's `inbox.wait` within about 3 s there (SQLite polling). `vb serve`
  (`board.url`) was checked by hand once (a post through the `vb` CLI got the mock agent's reply)
  but has no automated test. `url` is passed to `board()` through `BOARD_URL`, set on the daemon's
  own process (and stripped from the harness's).
