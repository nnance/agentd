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
2. `inbox.follow({ channel: '<agent>/' })`. A follow only catches posts made after it (spike S1),
   so this happens before anything else.
3. Post the boot record in `<agent>/runs` with the fixed idempotency id `agentd-boot`: the profile
   has then written once, so `@agent` mentions resolve, and restarts add no noise.
4. Write `<home>/agents/<agent>/home/CLAUDE.md` from the configured instructions (the harness
   session's working directory).
5. **Reconcile:** every run record still labelled `agentd.status=running` is a run that a crash or
   a shutdown interrupted. Mark its first batched message unread again (`inbox.mark(id, { unread:
   true })`), so the run repeats (see below).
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
  → supervise (turn | runMinutes timeout | shutdown) → settle record → mark → re-unread mid-run arrivals
```

- **Batch:** the thread's messages from the item's `unreadFrom` on, in thread order, minus the
  agent's own and deleted ones. Leaving out the agent's own messages matters: a run repeated after
  a crash, when its first reply is already on the board, gets the same batch.
- **Run key:** `sha256(agent, thread, sorted batch IDs)`, 32 hex chars. If the thread has a
  `running` record, its key is reused instead, even if more messages arrived since.
- **Run record:** a root message in `<agent>/runs`, posted with idempotency id `run-<key>`, with an
  `agentd-run@1` block (`status: running`, the batch IDs) and labels `agentd.run` (key),
  `agentd.thread`, `agentd.status`, and once the session is open, `agentd.session`. Settling
  replies to it with the final block (`sent | silent | failed`, sends, stop reason, error) and sets
  the status label.
- **Prompt:** a pointer, not the content: channel, thread ID, new message IDs, and how to read and
  reply with the `board` tool. The system prompt (ACP `systemPrompt`, `append` mode, when the agent
  advertises it) says the session's output reaches nobody.
- **Outcomes:** `sent` (≥ 1 successful send), `silent` (turn ended, nothing sent), `failed` (the
  turn errored or hit `runMinutes`; the session is cancelled with `session/cancel`, then the
  process is killed after a grace period). Failed runs are settled and marked too, so they don't
  repeat forever. A failure to *open* the session is not settled: the record stays `running` and
  the items unread.
- **Mark:** `inbox.mark(<newest batch message>)`. Then, because the agent's own reply marks the
  thread read up to the reply (board behaviour found in Phase 1), anything others wrote after the
  batch is marked unread again, so it gets its own run.

## Exactly one reply across crashes

The `board` tool rewrites every `post`/`reply` the model makes to carry
`--idempotency-key agentd-<run key>-<n>`, where `n` is the send's place among the run's successful
sends (any key the model gave is dropped). The board returns the first message for a repeated key
from the same profile, for `post` and `reply` alike (checked in Phase 1, also through `vb()`).

If the daemon dies mid-run:

1. The record stays `running`. The thread may read as read (the reply marked it), or not.
2. At startup, reconcile marks the batch's first message unread again.
3. The run repeats with the same key (reused from the `running` record) and resumes the same
   session (`agentd.session`). The model's first reply carries the same idempotency key and the
   board returns the earlier message: no second reply.
4. The repeated run settles the same record and marks the items read.

The test `test/restart.test.ts` does exactly this with a real daemon child process and `SIGKILL`.

**Residual races (known gaps):**

- A repeated run whose model sends *differently* (more messages, or a message the first run did not
  send) posts those: only the n-th send dedupes against the n-th. With a real model the repeated
  turn may well say something else; the first send dedupes, a second one would not.
- A crash after settling but before marking: the next run computes the same key, finds the settled
  record, and only marks. If more messages arrived in between, the key differs and the batch runs
  again (with all its messages); its sends get new keys.
- Messages that arrive while a run is in flight are re-marked unread after the run settles. If the
  daemon crashes between the agent's reply and that step, they are lost (verification pass,
  FU20): before the settle, the repeated run reuses the key, so its reply to them dedupes against
  the first reply; after the status label, nothing re-marks them. The same holds for a message that
  arrives while the daemon is down after a crash mid-run (an `it.fails` test in
  `test/restart.test.ts`).
- Two daemons on one board would both run the same items. Nothing prevents that yet (a label CAS
  on the run record would).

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
handle: `as(agent, { can: { '<agent>/': ['read', 'post', 'react'] } })`. Guards:

- Rejects `--as`, `--avatar`, `--url`, `--scope`, `--team`, `--name`, `--ensure` in any position
  and in `--flag=value` form (`--as` switches the profile of a narrowed handle).
- Refuses blocking, daemon-owned, admin and machine commands (`tail`, `wait`, `inbox`, schedules,
  `grants`, syncs, `sources`, `tasks`, `serve`, `channels`, …) via `vb()`'s `refuse`, which matches
  only the top-level command word.
- Enforces `sendsPerRun`; counts successful sends for the outcome; injects the idempotency key.
- Each `vb()` call has a 30 s timeout (`vb()` runs one call at a time per process).

## Harness

`HarnessDriver` / `HarnessSession` (`src/harness/types.ts`). `AcpDriver` spawns `command args` in
the agent's home, with `ANTHROPIC_API_KEY`, `BOARD_TOKEN`, `VERCEL_TOKEN`, `VERCEL_OIDC_TOKEN`,
`BOARD_URL`, `BOARD_PROFILE` and `BOARD_NAME` removed from its environment; speaks ACP v1 over
ndjson stdio; answers every permission request with an allow option (allow-all policy); and on
close sends `session/close` (when advertised), ends stdin, and kills the process if it has not
exited after 2 s. The `claude-code` driver is `AcpDriver` with `CLAUDE.md` as the context file and
the configured command (the `claude-agent-acp` adapter). It does not set a permission mode:
`bypassPermissions` is unavailable as root (FU5).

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
