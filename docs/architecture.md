# agentd architecture (as built: Phase 1, hosted mode, Phase 2 first slice)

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
            MemoryRecorder (src/memory)   Claude Code's memory folder → `<agent>/memory`, one way
```

Three rules hold throughout:

1. **The inbox is the event queue.** Unread means pending; `inbox.mark` means done.
2. **The model's own output reaches nobody.** It speaks only through the `board` tool.
3. **Sessions are disposable; the board is the durable state.** Run records and session IDs live on
   the board, not in the daemon's memory.

## Boards

`board` in the config picks one of three (`src/board/gateway.ts`, `openBoard`):

- `dir`: `local()` in that folder, in-process (SQLite). Actors `board:client[:<profile>]`.
- `url`: a `vb serve` board over HTTP, through `BOARD_URL` (how 0.81's `board()` finds one).
  Actors `local:user:<user>[+<profile>]`.
- neither: the team's hosted board, `board({ name, team? })`, with the SDK's credentials (0.81,
  in order: a deployment's OIDC token, `BOARD_TOKEN`, `VERCEL_AUTH_TOKEN`, `vercel login`; never
  `VERCEL_TOKEN`). Actors `vercel:user:<id>[+<profile>]` (expected; unverified, FU38).

For `url` and hosted, `BOARD_URL`, `BOARD_PROFILE` and `BOARD_AVATAR` are removed from the
daemon's environment first (a stale `BOARD_URL` would send a hosted daemon to another board; a
`BOARD_PROFILE` would make the base handle a profile). Credentials and `VERCEL_ORG_ID` stay in
the daemon; the harness gets no `BOARD_*`/`VERCEL_*` variable at all (`src/harness/env.ts`).

**Startup check** (`src/board/access.ts`, before anything is written): `me()` and `discovery()`,
logged as `on the board` (board, kind, team, URL, actor, principal, `person`/`deployment`, the
credential source by name). An access failure (401 or `not_logged_in`-style codes: sign-in;
403/404 or `no_team`/`no_board`: the team or board) becomes a `BoardAccessError` with a `fix`,
and `agentd start` exits 1. Then the schemas are registered, then privacy.

**Identity.** Nothing compares actor formats. The agent's own actor is its boot record's
`by.actor`; a message is the agent's own only when its actor is exactly that. The base actor
(on a hosted board, the owner posting as themselves: the same person as the daemon) and every
other profile are others (`test/e2e.test.ts`, "identity"; over `vb serve` in
`test/restart.test.ts`). `owner.actor` defaults to the credentials' principal. Who may start a
run is the trust model's job (below, "Trust").

**Private channels** (per agent: `visibility: 'private'`, whose default is `board.private`,
itself the default on hosted; refused with `dir`, whose
`board:client` is not a person). Before an agent's channels exist, `createChannel(agent,
{ private: true })` (0.81 `client.d.mts`): the SDK writes a grant letting the creator's person in
at `<agent>/`, then one closing `<agent>/` to `everyone`, then the channel; chat, events and runs
are made under the lock. On later starts `grants()` shows the lock and nothing is written; grants
that let others in are logged. Refused with the commands to fix it: channels already there and
open, a grant reaching `<agent>/` with no lock (a half-made private channel), no right to list
grants, or to close to everyone (team Owners only). A profile keeps its person's access, so the
agent and its narrowed tool handle get in (checked on `vb serve`; FU41 on hosted). An agent with
`visibility: 'team'` is left open; if its channels are locked (a lock in `grants()` closing
`<agent>/` to everyone), startup is refused with the `grants revoke` command: agentd never opens
a private agent, and never closes an open one, by itself (`ensureTeamVisible`).

**Board errors at run time.** The supervisor (below) waits at least a 429's `retryAfter`; an
access error in the loop is logged with its `fix`. `inbox.wait` answering `cursor_expired` or
`invalid_cursor` makes the loop list the inbox again rather than restart. The hosted long-poll
is 25 s per request; the SDK repeats it for agentd's 60 s waits.

## Startup, per agent

1. (Once, at daemon start: the board check, the `agentd-run@2` schema (see "Schema versions"),
   and with `board.private` the agent's private `<agent>` channel; see "Boards".) Create
   `<agent>/chat`, `<agent>/events`, `<agent>/runs` (idempotent).
2. `inbox.follow` `<agent>/chat` and `<agent>/events` (and unfollow `<agent>/`, which Phase 1
   builds followed, so posts in `<agent>/runs` don't wake the agent). A follow only catches posts
   made after it (spike S1), so this happens before anything else.
3. Post the boot record in `<agent>/runs` with the fixed idempotency id `agentd-boot`: the profile
   has then written once, so `@agent` mentions resolve, and restarts add no noise.
4. Write `<home>/agents/<agent>/home/CLAUDE.md` from the configured instructions (the harness
   session's working directory).
5. **Reconcile:** every run record still labelled `agentd.status=running` is a run that a crash or
   a shutdown interrupted. Mark its first batched message unread again (`inbox.mark(id, { unread:
   true })`), so the run repeats (see below). A record that can never repeat (no items, or the
   board says its message is gone) is closed as `interrupted`; any other error is the board's: it
   is thrown, the worker restarts after a backoff, and the record stays `running`.
5a. **Login check** (once per agent, in the background): start the harness, `initialize`, and ask
   `auth/status` when advertised; never a prompt. `unauthenticated` is logged at `error` level
   with a pointer to the README; `ok` / `unknown` at `info`.
6. List unread items (all pages), then `inbox.wait` from that page's cursor. A new process's
   `wait` without a cursor starts from "now", so the list must come first.

## The loop

- Wait (`inbox.wait`, 60 s long-polls, renewed; each wait gets an `AbortSignal` of its own,
  linked to the daemon's and unlinked afterwards, so long-polls leave no listeners behind). Only `change: 'arrived' | 'woke'` is a wake-up:
  the agent's own `mark` also wakes `wait` on `local()` (`change: 'read'`).
- Debounce: keep reading events until none has come for `debounceMs` (default 3 s; tests use 0).
- Re-list unread items. **The list is the truth; events are only wake-ups.** Items are threads, so
  pending work is already grouped by thread: one run per thread, oldest activity first, one at a
  time per agent.
- After the runs, re-list. A run that throws before it settles leaves its item unread; the loop
  skips that item until its `version` changes (something new arrives), so a broken run cannot
  spin. An agent that cannot run at all (below, "Outages") is not this case: it backs off.

## Trust

Who wrote a message decides whether it may start a run and whether the model is told to act on
it. `src/trust/author.ts` classifies every message from fields the board sets from the writer's
credential, never from names, handles, labels or text. References are @vercel/board 0.81,
`dist/routes-C5vHjiQJ.d.mts`: `Message.by` (`Author { actor, principal, profile }`, line 14),
`MessageView.author: ActorView | null` (~2495; `ActorView` at 2491 picks `kind`, `handle`,
`name`, `via`, `platform`, `person` from `Actor`, 822).

| Class | How it is recognised | Trusted under `respondTo` |
| --- | --- | --- |
| self | `by.actor` is the agent's boot-record actor | never |
| owner | `by.profile` null and `by.principal` = the owner (`owner.actor`, else the daemon's principal); or Board's mirror with `author.person` = the owner | owner, team, anyone |
| teammate | `by.profile` null and `author.kind === 'person'` (another person on the team); or Board's mirror with `author.person` set to someone else | team, anyone (or listed in `allow`) |
| event | another profile of the owner's principal or of the daemon's credential (`+clock`, `+other-agent`); on a `dir` board, any `board:client:<name>` | always, labelled "not your owner speaking" |
| bot | Board's mirror, with a Slack ID in the profile that isn't a person's (people are `U…`/`W…`; bots `B…`, as in `slack-T…:user:B…`; Slack itself `slack:system`). 0.81 keeps no bot marker on actors: the import's `isBot` stays in the sync | never; no link notice; logged `no run: bot or app message, ignored` |
| unverified | everything else: a Slack user Board's mirror imported without `author.person` (no `/vercel login` in Slack); a platform user imported by any other sync, whatever `person` it claims; deployments, apps, other people's agent profiles | anyone (or the exact `by.actor` in `allow`) |

**Board's mirror.** Its messages are written by the principal `vercel:project:board-sync:production`
as profiles named after the Slack user (`…+slack-T…:user:U…`), with `author.kind: 'external'`,
`author.platform: 'slack'`, and `author.person` set to the Vercel user once that Slack user has
linked their account (docs: concepts/sync, "Recognize a teammate who writes from Slack": "no
deployment can write as it"). The owner's first real mirrored message showed exactly that:
`by.principal: "vercel:project:board-sync:production"`, `by.profile: "slack-T…:user:U…"`,
`author.kind: "external"`, `platform: "slack"`, `via: { name: "board-sync", environment:
"production" }`, `person: "vercel:user:<id>"` (the same form as `me().principal`),
`verified: true`, `from: "board-sync/slack-T…"`, and an `origin`. On a hosted board agentd also
requires `author.verified === true` (`ActorView.verified`, routes 2487: "the board checked who
they are rather than taking their name from what they sent"; every actor on Vercel's board) before
believing `person`: it adds nothing the principal check doesn't, but costs nothing and guards
against a mirror writing for an author the board didn't check. `author.person` is only believed under that exact principal: any
credential with a sync key can import a platform user with any `person` (checked on `local()`:
another principal's `syncImport` with `person` set to the owner is stored as given), so a
deployment's own sync, a teammate's script, or a preview deployment of a project named like the
mirror (`…:board-sync:preview`) are all unverified. Display names and handles are never read for
identity: a teammate named "Owner" is still a teammate.

**Bots and apps through the mirror.** When a mirror is accepted, the Vercel app posts an
announcement in Slack ("This channel now mirrors `claude/chat` on the board … `/vercel board sync
stop syn_…`"), and the mirror brings it to the board as (owner's run, 2026-12-16):
`by.principal: "vercel:project:board-sync:production"`, `by.profile: "slack-T09…:user:B0CSSC75EDR"`,
`author.kind: "external"`, `platform: "slack"`, `handle: "slack/vercel"`, `name: "Vercel"`,
`verified: true`, no `person`. It is a `bot`: never a run, even under `respondTo: 'anyone'`, and
never the link notice (which goes only to mirrored people, `U…`/`W…`, without `author.person`).
**Self-loop:** the agent's replies are board messages by its own actor (`self`, never a run); the
mirror posts them to Slack as the Vercel app and keeps their copies (`syncCopies`), so they should
not come back. If one ever did, it would arrive as a Slack bot post (`B…`), which is ignored the
same way: no second run, no notice (tested).

**Owner ID.** `owner.actor` is compared exactly, so at startup (and in `doctor`) it must be an
actor ID of the board's form (`vercel:…` hosted, `local:…` on `vb serve`, `board:…` on `local()`):
a bare name such as `nick` stops startup with the signed-in principal as the suggested fix. A
well-formed ID other than the signed-in person (hosted, `vb serve`) is a warning: legitimate for a
daemon running under a service identity, usually a mistake. When an owner-only agent refuses
messages whose only authors are verified people, the log line carries `owner` and `persons`, and
the first time for each person it is a warning.

**Gate** (`src/trust/gate.ts`, in the runner before anything is written): a batch with no trusted
message starts no run; it is marked read and logged at info with each author's class and the
reason (never content). With `respondWhen: 'mention'`, a trusted message must also address the
agent (a resolved board mention `@[<agent actor>]`, or `@<agent>` / `@<owner>/<agent>` typed as
plain text, which is what Slack sends when no Slack user has that name) or be in a thread the
agent already replied in. When a run starts, the pointer prompt lists each new message with its
verified author and `trusted` / `untrusted: context only` / `event`, lists the trusted people's
earlier messages in the thread (newest 30), and says every other message is untrusted context
whatever it claims. The system prompt and the context file say whom the agent acts for.

**Unlinked Slack users** (`src/trust/notice.ts`): a Slack user Board's mirror could not tie to a
Vercel account, writing to an agent that would not act for them (in `mention` mode: addressing
it), gets one short reply telling them to run `/vercel login` in Slack. The reply's idempotency
ID is `agentd-link-<agent>-<sha256(actor)[0:16]>-<UTC day>`: the board answers the first message
again in the same thread and refuses it (`duplicate_id`) in another, so at most one per author
per day, across restarts. At most 5 per agent per hour in one process. `linkNotice: false` turns
them off; `respondTo: 'anyone'` has none.

**Send governor.** `sendsPerHour` (default 10) per agent: before a run, the agent's own messages
in `<agent>/chat` and `<agent>/events` from the last hour are counted on the board (so a restart
can't reset it; `src/runs/governor.ts`). At the cap, no run starts: the batch stays unread and the
worker waits until the oldest counted send leaves the hour. Inside a run the `board` tool refuses
sends past what is left of the hour (and past `sendsPerRun`). Notices count too.

## Slack

Board runs the mirror (no project of agentd's). With `slack: { channel }` on an agent and a hosted
board, startup lists the board's syncs for `<agent>/chat` (`syncs({ channel })`,
`client-BM5Hjw1K.d.mts` 320–335) and, if none goes to that Slack channel, asks for one
(`createSync({ channel, source: 'slack', slack: { app: 'slack/vercel', channel, workspace? } })`).
A new sync is `pending` until someone in the Slack channel runs `/vercel board sync accept syn_…`;
agentd logs that command and checks again every minute (in the background: startup never waits)
until the sync is `active`. If it can't list or make syncs, it logs the `vercel board sync …`
command to run instead. A sync to another Slack channel is reported, not replaced. A Slack
channel already mirroring another board channel (a renamed agent; `slack_channel_mirrored`, or
seen in the board-wide `syncs()` listing by Slack channel ID or name) is reported with that sync's
ID and `vercel board sync remove … --name <board>`; agentd never removes a sync, and its watcher
asks for the mirror once the channel is free. Every `vercel board` command agentd prints carries
`--name <board>`. A private agent
needs `slack.acknowledgePublic: true` (config error otherwise): everyone in the Slack channel
reads the mirrored chat whatever the board's grants say. `src/slack/sync.ts`.

In a run, the acknowledgement is `typing(thread, 'thinking…')`, renewed every 90 s (it lapses
after two minutes) and shown under the Slack thread where the mirror posted it (`src/runs/typing.ts`).
In 0.81 no call takes it down: Slack drops it when the app posts in the thread or after about two
minutes, whatever the board lease, and any typing call (an empty status included: the client
drops it and Slack shows "Typing…") sets it again. So agentd makes no typing call after the run's
turns end: the renewals stop and a call in flight is awaited before anything settles, on every
path. A send waits for a call in flight; after it, the status comes back only at a renewal at
least 20 s later while the turn still runs. At the end, a thread no platform shows (`typing`
answered no `targets`) gets a one-second lease; a mirrored one gets nothing (the reply took it
down, or it lapses). Batches the gate or the hourly cap skip get no typing. Replies go in the board
thread, which the mirror keeps in its Slack thread. The `board` tool refuses text over 10,000
characters (the board's limit, `text_too_long`) with "split it into several replies", and the
rules tell the model the limit and Slack-friendly formatting (no tables or headings). Slack
reactions don't reach the board, so nothing depends on them.

## Memory (record-only)

Claude Code manages the agent's memory itself (owner decision 2026-12-16: every session runs on
one Mac with the owner's settings); agentd adds no memory layer to the agent's context and never
reads memory into a prompt. It records the memory folder to the board, one way, for durability
and visibility (`src/memory`).

**Where the folder is.** From the installed SDK (`@anthropic-ai/claude-agent-sdk` 0.3.341, which
the claude-agent-acp 0.117 adapter runs Claude Code through): `sdk.d.ts`, setting
`autoMemoryDirectory`, "When unset, defaults to `~/.claude/projects/<sanitized-cwd>/memory/`"
(and it is ignored from checked-in project settings); `sdk.mjs` sanitizes with
`replace(/[^a-zA-Z0-9]/g, "-")`, and a name over 200 characters keeps its first 200 plus
`-<hash>` (agentd finds that one by prefix); `CLAUDE_CODE_PROJECT_DIR_NAME` overrides the name;
the adapter's `paths.js` puts the configuration folder at `CLAUDE_CONFIG_DIR` or `~/.claude`. The
cwd is the session's: the agent's `cwd`, or agentd's home for it. Order: the agent's
`memory.dir`, the user settings' `autoMemoryDirectory`, the default. Not yet seen on the owner's
Mac (TRACKER FU69–FU71). The agent home's `CLAUDE.md` is agentd's own (generated) and is not
recorded; a project checkout's `CLAUDE.md` is the project's, not memory.

**When.** Once at startup, and after each settled run (`sent`, `silent`, `failed`), never
before: `kick()` returns at once, records run one at a time, and a failure is a warning with a
backoff (1 min doubling to 30 min). A run's settle never waits on it.

**What.** A bounded, read-only scan (200 files, 1 MB each, 8 MB in all, depth 4; UTF-8 text
only; symbolic links never followed, nor a real path outside the folder). Files that look like
secrets (`.env`-like names, key files, private keys, common token formats, `NAME_TOKEN=…`
assignments) are skipped and logged by path and reason, never content: a filter, not a
guarantee. Each file is one root message in `<agent>/memory`, posted with the idempotent client ID
`agentd-memory-<sha256(agent, path)[0:32]>` and `noSync`, its text the file in a code fence
longer than any backtick run inside (so `@handles` in memory stay text, not mentions). Labels:
`agentd.memory` (marker), `.path`, `.sha256`, `.size`, `.mtime`, `.at`, `.shared`, `.attached`,
`.deleted`. A changed file is edited in place with the revision read (`edit(id, text, {
revision })`; a conflict is retried at the next record) and relabelled; a file that goes is
labelled `.deleted` (the message and its history stay; a missing folder deletes nothing); one
that comes back is relabelled. A file whose message would pass 10,000 characters gets a short
stub, and each version is uploaded and attached to a reply in its thread (one per version; the
board takes 4 MB per upload in one request). Labels only, no schema: no version bump.

**Privacy.** `<agent>/memory` is always closed to everyone but the owner. Board grants combine
by the most specific pattern first: "an exact channel, then the longest subtree, then `*`"
(0.81 docs, "How grants combine"; `{ '*': 'all', 'security/': [] }` hides one subtree). So:
a private agent's `<agent>/` lock already covers it; a team agent's open `<agent>/` gets a lock of
its own, `createChannel('<agent>/memory', { private: true })` through `ensurePrivate` (a grant
letting the owner in at `<agent>/memory/`, one closing it to everyone; found on later starts),
tested on `vb serve`'s grants (`explain` for another user: nothing; `<agent>/chat`: still
readable). If it can't be made private (not a team Owner, or the channel is already there open),
that agent records nothing and the log says why. A `dir` board has no people: no lock. The
memory channel is never mirrored (`checkSync` refuses a memory channel), and the model's handle
(`toolCan`: `<agent>/chat` and `<agent>/events` only) can't reach it. The profile handle doesn't
follow it, so records never wake the agent.

**Shared.** `agentd.memory.shared: true` for an agent with `cwd`: the owner's own interactive
sessions in that checkout use the same folder, as does any other agent with the same `cwd`.

## `agentd doctor`

Reads only (no writes, no prompt to the harness): the board identity and owner; per agent its
visibility against the grants (lock or not, every grant reaching `<agent>/`), `respondTo`,
`allow`, `respondWhen`, sends in the last hour against `sendsPerHour`, the Slack mirror's state
with the accept or create command, the memory folder (where it came from, files there and
skipped) and what `<agent>/memory` holds (files recorded, last record time; a problem if it is
open to the team), and the harness's login state. Exits 1 on anything that blocks
an agent: no board access, visibility that startup would refuse, a mirror that is missing,
pending, paused or elsewhere, a harness not logged in.

## A run

```text
read thread → batch → gate (trust, mention) → hourly cap → run key → (already settled? mark only) → running record → typing
  → register tool → open session (resume / load / new) → label session → prompt (pointer)
  → supervise (turn | runMinutes timeout | shutdown) → [one follow-up turn] → mark
  → re-unread mid-run arrivals
  → outcome block → status label (last)
```

- **Batch:** the thread's messages from the item's `unreadFrom` on, in thread order, minus the
  agent's own and deleted ones. Leaving out the agent's own messages matters: a run repeated after
  a crash, when its first reply is already on the board, gets the same batch.
- **Run key:** `sha256(agent, thread, sorted batch IDs)`, 32 hex chars, always. A repeat of the
  same batch gets the same key; a batch that has grown (a message arrived mid-run or while the
  daemon was down) gets a new one, and the older `running` record of the thread is closed as
  `interrupted` ("superseded").
- **Run record:** a root message in `<agent>/runs`, posted with idempotency id `run-<key>` (a
  later attempt at the same batch, after an outage or an interruption: `run-<key>-<n>`), with an
  `agentd-run@2` block (`status: running`, the batch IDs) and labels `agentd.run` (key),
  `agentd.thread`, `agentd.status`, and once the session is open, `agentd.session`. Settling
  replies to it with the final block (`sent | silent | failed | interrupted`, sends, stop reason,
  reason, error), then sets the status label and `agentd.reason` in one write. Deleted or
  unlabelled records are ignored. A batch counts as settled by a `sent` or `silent` record, or a
  `failed` one whose reason is not an outage (`auth`, `limit`, `harness`); `interrupted` never
  settles it.
- **Prompt:** a pointer, not the content: channel, thread ID, new message IDs, and how to read and
  reply with the `board` tool. The system prompt (ACP `systemPrompt`, `append` mode, when the agent
  advertises it), the generated context file (a closing "How agentd runs you" section) and the
  pointer all say: only `board` tool sends reach anyone; the session ends with the turn and
  nothing runs after it; run commands in the foreground (no `run_in_background`); don't promise a
  later reply, say in a reply if the work can't finish this turn (FU47).
- **Follow-up** (FU47): a turn that ended `end_turn` with nothing sent, after reaching the board
  tool, gets one more prompt in the same session when either the model started a background task
  (a `tool_call`/`tool_call_update` whose `rawInput.run_in_background` is true: how
  claude-agent-acp 0.117 reports Claude Code's Bash and Agent background launches) or wrote at
  least 20 characters of its own text (`agent_message_chunk`), which reaches nobody. The prompt
  says why and asks for the answer through the `board` tool now, or a reply that it can't. It
  shares the run's `runMinutes` deadline and `sendsPerRun`. Logged as `turn ended without
  sending; asking once more` (warn).
- **Outcomes** (status, reason):
  - `sent`: at least one send went through.
  - `silent`: the turn ended (`end_turn`) and nothing was sent; reason `no-tool-call` (and a
    warning) if the model never called the `board` tool at all, `background-task` or
    `unsent-text` (warning) if the follow-up sent nothing either. Marked read.
  - `failed`, `stop:refusal|max_tokens|max_turn_requests`: the turn ended early and sent nothing
    (warning). Marked read: repeating would likely end the same way.
  - `failed`, `timeout`: `runMinutes` passed; the session is cancelled with `session/cancel`, then
    its process is killed after a grace period.
  - `failed`, `error`: the turn failed for a reason that is not an outage (an invalid request, an
    internal error). Marked read.
  - `failed`, `auth|limit|harness`: an outage (below). **Not** marked read.
- **Mark, before the status label:** `inbox.mark(<newest batch message>)`. Then, because the
  agent's own reply marks the thread read up to the reply (board behaviour found in Phase 1),
  anything others wrote after the batch is marked unread again, so it gets its own run. Only then
  the outcome block and, last, the status label: until the label changes, the record is `running`
  and startup repeats the run.

## Outages

A turn can fail for reasons that have nothing to do with the messages: the harness is not logged
in, a usage or rate limit, the harness won't start or dies. Those must not cost a message.
`classifyError` (`src/harness/errors.ts`) sorts errors from opening a session and from a turn,
using claude-agent-acp 0.117's shapes:

| Category | From |
|---|---|
| `auth` | JSON-RPC `-32000` (auth required); `-32603` with `data.errorKind` `authentication_failed`, `oauth_org_not_allowed`, `verification_required`, `cloud_credential_error`, `account_on_hold`; "run /login" in the message |
| `limit` | `-32003` (quota exceeded); `errorKind` `rate_limit`, `overloaded`, `billing_error` |
| `harness` | the process could not start (spawn errors), did not open a session within `openTimeoutMs`, any other error while opening, the process ended mid-turn; and a turn that ended normally although the session never made a single request to its `board` MCP server (it started without it) |
| `error` | anything else during a turn |

For `auth`, `limit` and `harness` the run:

1. marks the batch's first message unread again (a reply sent before the failure marked the thread
   read), and closes the record as `failed` with the category (the record keeps no error text: the
   runs channel is visible to the whole board team);
2. returns `unavailable`. The agent's worker then waits before its next run: 30 s, doubling, at
   most 15 min, reset by the next run that gets through. The loop re-lists, the same batch runs
   again (same key, so sends made before the failure dedupe), as attempt `run-<key>-<n>`.
3. The first unavailable run of an outage posts **one** notice in `<agent>/chat`, as the agent's
   profile but from the daemon (not the model), with the idempotent ID `agentd-outage-<key>`
   (a restart during the same outage finds the same notice): "agentd: <agent> can't run right now:
   <category>. Messages to it stay unread …". The first run after the outage replies to it
   ("running again").

## Schema versions

A board keeps every schema version it is given, for good (on a hosted board, team-wide), and
refuses a version registered again with another definition (`… is registered with another
definition, and a version never changes`). So **a schema version's definition never changes**:

- A change is a new version. Add it to the schema's history (`RUN_SCHEMA_VERSIONS` in
  `src/runs/records.ts`), keep every old version there exactly as it was, and add the new
  version's fingerprint to `src/board/schema-versions.test.ts`. That test fails when a definition
  changes under its version, when a version is dropped, or when what agentd registers is not the
  latest version in its history.
- agentd registers and writes only the latest version; it reads blocks by schema name, so records
  an older version wrote (`agentd-run@1`) are read the same way after an upgrade.
- History: `agentd-run@1` (Phase 1); `agentd-run@2` adds `reason`. The first review-fix build
  changed @1's definition in place, and `agentd start` failed on boards the first build had
  registered @1 on; @2 fixes that.
- Labels (`agentd.*`) and idempotency IDs (`agentd-boot`, `run-<key>`, `settle-<id>`,
  `agentd-outage-<key>`) are not registered, so they carry no such check. A post with an ID that
  exists returns the existing message, whatever its text (checked on `local()`); so changing the
  boot or notice text later does not fail, it just leaves the old text on boards that have it.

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
thread takes the session of its newest record (by creation time) and opens it with `session/resume`
(when advertised), falling back to `session/load` (history replay is not forwarded), then to
`session/new`. A new adapter process is started for every run; the adapter keeps transcripts on
disk, which is what makes resume across processes work (verified with the mock agent only).
A session is not continued after a run that `failed` for any reason but `auth` or `limit` (an
error, a timeout, an early stop, a harness crash): that session may be what broke, so the thread
starts a new one. Claude Code deletes transcripts after `cleanupPeriodDays` (30 by default);
resuming such a session fails and the run falls back to a new one.

**An agent's `cwd`.** Sessions run in agentd's home for the agent (`<home>/agents/<agent>/home`,
with the generated context file) or, with `cwd`, in that project folder (spawn cwd and the
`session/new` `cwd`). agentd writes nothing into a `cwd`: the instructions and rules are appended
to the system prompt, and when the harness advertises no `systemPrompt` capability the driver puts
the whole system prompt at the start of a new session's first prompt. Claude Code keeps sessions
per project folder, so a session made in one folder can't be resumed from another: each record
carries `agentd.cwd` (a 16-hex hash of the folder, a label, not part of the run schema) with its
session, and a thread whose last session was made elsewhere (records without the label count as
the agent's home) starts a new session, with one warning per thread, rather than a failed resume.

## The `board` tool

An MCP server (Streamable HTTP, stateless, JSON responses) on 127.0.0.1 with a random port. Each
run registers a random path and a random bearer token, passed to the session as an `http` MCP
server with an `Authorization` header; the registration counts the requests it gets (zero after a
turn means the session never loaded the server) and is dropped when the run ends. The single
tool, `board`, takes `{ args: string[], text?: string }` and runs `vb(handle, argv)` on the agent's narrowed
handle: `as(agent, { can: { '<agent>/chat': [...], '<agent>/events': [...] } })` with read, post
and react: not `<agent>/runs`, so the model cannot edit or delete the daemon's run records.
The profile follows only `<agent>/chat` and `<agent>/events` (the old `<agent>/` follow is removed
at startup), and an item in `<agent>/runs` (a mention there) is marked read without a run. Guards:

- **Text after `--`.** For `post`, `reply` and `edit`, `text` is appended as `-- <text>`, so a
  markdown list or "-5" is never read as an option. Text given in `args` instead is handled too:
  the one dash-leading argument after the command word that is no option of the command
  (`--label`, `--file`, `--schema`, `--attach`, `--no-sync`, `--after`, `--if-revision`,
  `--json`, `--help`/`-h`, `--idempotency-key`) is moved behind `--`.
- Rejects `--as`, `--avatar`, `--url`, `--scope`, `--team`, `--name`, `--ensure` anywhere before
  `--`, also in `--flag=value` form (`--as` switches the profile of a narrowed handle). After
  `--` vb reads no options, so they are text there.
- Refuses blocking, daemon-owned, admin and machine commands (`tail`, `wait`, `inbox`, schedules,
  `grants`, syncs, `sources`, `tasks`, `serve`, `channels`, …) via `vb()`'s `refuse`, which matches
  only the top-level command word.
- Enforces `sendsPerRun`, counting posts and replies and also edits and deletes; caps reactions at
  20 per run; injects the idempotency key. A send counts only when a message came back (its ID,
  or `--json`'s message): `post --help` prints help and is no send. A send whose `vb()` call timed
  out may have reached the board, so it uses up its idempotency ordinal: the next send gets a key
  of its own rather than deduping against it (the model is told to read before resending).
- Calls of one run are serialised, so parallel tool calls can't share an idempotency ordinal. Each
  `vb()` call has a 30 s timeout (`vb()` runs one call at a time per process anyway).

## Harness

`HarnessDriver` / `HarnessSession` (`src/harness/types.ts`). `AcpDriver` spawns `command args` in
the agent's home and speaks ACP v1 over ndjson stdio. The process runs in its own process group.
Starting it, `initialize` and opening the session are bounded by `openTimeoutMs` (60 s) and by the
daemon's shutdown signal. On close it sends `session/close` (when advertised), ends stdin, kills
the process if it has not exited after 2 s, then kills its process group, so nothing it started is
left behind.

- **Environment:** the daemon's, minus `ANTHROPIC_API_KEY`, `BOARD_TOKEN`, `VERCEL_TOKEN`,
  `VERCEL_OIDC_TOKEN`, `BOARD_URL`, `BOARD_PROFILE`, `BOARD_NAME`, `CLAUDECODE` and every
  `CLAUDE_CODE_*` variable but `CLAUDE_CODE_OAUTH_TOKEN` and `CLAUDE_CODE_EXECUTABLE` (a parent
  Claude Code session's variables would make the harness think it is nested); then the harness's
  configured `env` on top. It is a denylist: other credentials in the daemon's environment pass
  through (FU27).
- **Session `_meta`:** for `claude-code`, `settingSources` (when configured) goes to the adapter as
  `_meta.claudeCode.options.settingSources` on `session/new`, `resume` and `load`; the adapter
  spreads these options over its own (`settingSources: ['user', 'project', 'local']` by default).
- **Permission mode:** after the session opens, agentd puts it in the configured `permissionMode`
  (default `bypassPermissions`) with `session/set_mode`, when the session's `modes.availableModes`
  offers it. claude-agent-acp leaves `bypassPermissions` out for root (outside a sandbox) and when
  settings disable it; agentd then logs a warning and the session stays in its current mode.
  `current_mode_update` notifications are tracked and logged.
- **Permission responder** (every mode): allow. Where the option kinds are ambiguous it picks by
  claude-agent-acp's option IDs: leaving plan mode prefers `exit-plan-bypass`, then
  `exit-plan-auto`, then `exit-plan-accept-edits`, and takes `exit-plan-default` ("manually approve
  edits", which would put the session in the asking mode) only if nothing else allows. Otherwise
  the first `allow_once`, else `allow_always`. After `session/cancel`, every request is answered
  `cancelled`. Logged at `info` by tool kind and name only; the title (often a whole shell command)
  only at `debug`, truncated.
- **stderr** goes to `<home>/agents/<agent>/logs/harness.log` (beside the agent's home, not in its
  working directory), rotated to `.1` past 5 MB, with a line per process start and exit.
- **Turn errors:** a `session/prompt` that fails because the process died ("connection closed",
  or the connection ending first) is reported as the harness being unavailable.

Relative paths in the harness command line (a command containing `/`, args starting with `./`,
`../` or `~/`) resolve against the config file's folder (or the home folder), since the harness
runs in the agent's home. The `claude-code` driver is `AcpDriver` with `CLAUDE.md` as the context
file. Without `command` and `args` it runs `<this node> <the claude-agent-acp installed with
agentd>/dist/index.js` (resolved through agentd's own `node_modules`); the adapter runs the Claude
CLI from the `@anthropic-ai/claude-agent-sdk-<platform>` package npm installed for the host
(`darwin-arm64` on an Apple Silicon Mac).

**Exposure, by design.** The harness is Claude Code with the owner's configuration: it loads
`~/.claude` settings, hooks, plugins, skills and user MCP servers (and probably claude.ai
connectors), and in `bypassPermissions` mode asks nothing. Anything the owner's Claude Code can do,
the agent can do, auto-approved. That is the chosen default; `settingSources`,
`env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }` and `permissionMode` narrow it.

## Supervision

Each agent's worker is supervised. Any error outside a run (the board unreachable, `inbox.wait` or
`inbox.items` failing, preparing the agent) restarts the worker after a backoff (1 s doubling to
60 s, reset once the inbox lists again; at least a 429's `retryAfter`): profile set-up, reconcile
and the loop run again. With
`board.url`, the board handle is re-opened first, so a restarted `vb serve` with a new token is
picked up (checked by hand: the daemon logged `invalid token`, restarted its loop and answered the
next post). If a worker ever ends other than by `stop()`, `Daemon.fatal` rejects and `agentd start`
exits 1. A signal during startup waits for the start in progress, then stops cleanly.

## Known gaps

- Only `<agent>/…` channels: the narrowed handle cannot reply where the agent was `@mentioned`
  in another channel.
- Closing a session stops every process the harness started: its process group, and every
  descendant listed by `ps` just before the close (Claude Code's background tasks run in groups of
  their own and would otherwise outlive it, FU47). A process that already left the tree (a
  double fork) is not found.
- No sandbox: Claude Code's own tools (shell, files) run as the daemon's user. A shell can open a
  `local()` board's folder, or read `vb serve`'s token under `$XDG_CONFIG_HOME/board/local/` (default `~/.config`), and reach
  the board directly, bypassing the `board` tool's guards. On a hosted board it can run `vercel`
  with the owner's login: the whole Vercel account (FU44). The env stripping only removes
  credentials from the environment.
- Hosted mode ran end to end on Vercel's service on the owner's Mac (TRACKER S2); rate limits,
  cursor expiry and `BOARD_TOKEN` are still unchecked there.
- The Slack mirror and the trust model's Slack half are built from 0.81's types and docs and
  tested with mirror-shaped messages imported on `local()` and a stand-in sync API; nothing has
  run against Board's real mirror yet (TRACKER S6, FU49-FU62).
- Threads longer than 200 replies: only the newest 200 are read when building a batch.
- `agentd status` is not implemented (`agentd doctor` is).
- The cross-process tests share one `local()` folder between the test and the daemon; a post from
  the test reaches the daemon's `inbox.wait` within about 3 s there (SQLite polling). `board.url`
  has automated tests: `vb serve` started by the test (with a home of its own for the token),
  the daemon as a child process, an unprofiled post answered over HTTP, and `board.private` with
  `vb serve`'s real grants. `url` is passed to `board()` through
  `BOARD_URL`, set on the daemon's own process (and stripped from the harness's). The HTTP client
  holds nothing to close; re-opening after an error replaces it.
- "Never contacted its board server" assumes Claude Code connects to a session's HTTP MCP servers
  when the session starts (it lists their tools). If a future version connects lazily, a turn
  that ends without using the tool would be taken for an outage (retried with backoff, notice
  posted) rather than a quiet `silent`.
- The model can pass `--file <path>` or `--attach <file>` to `post`/`reply`: `vb()` runs in the
  daemon, so it reads that file as the daemon's user. The harness can read the same files itself
  (no sandbox), so this adds no access, but the text lands on the board.
