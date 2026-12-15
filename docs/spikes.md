# Phase 0 spikes

What Phase 0 checked against the installed packages, on 2026-12-14, in a container with no
Vercel login. Versions installed: `@vercel/board` 0.81.0, `@agentclientprotocol/sdk` 2.15.0,
`@agentclientprotocol/claude-agent-acp` 0.117.1, `@modelcontextprotocol/sdk` 1.32.2,
`typescript` 7.0.2, `vitest` 5.1.2, Node 22.23.

Every script is in `spikes/` and runs with `npx tsx spikes/<file>.ts`. Output below is pasted
from real runs, trimmed. Board spikes use `local()` from `@vercel/board/backend-local` in a
temporary directory unless they say `vb serve`.

## S1: do `clock` / `system` posts reach the agent profile's inbox?

**Ran:** `spikes/s1-inbox.ts` and `spikes/s1b-inbox-details.ts` (run twice on one directory,
`first` then `second`, to check durability).

**Observed:**

```text
-- 1 after clock post, no follow, never read: unread=0 cursor=0 items=0
follow: {"channel":"assistant/events","by":"asked","at":"2026-12-14T21:32:33.660Z"}
-- 2 after follow + clock post: unread=1 cursor=1 items=1
   thread=3 ch=assistant/events unread=1 reasons=channel last="tick #2 (after follow)" by=board:client:clock
-- 3 after system + base posts in assistant/chat: unread=3 cursor=3 items=3
   thread=7 ch=assistant/chat unread=1 reasons=channel last="base actor says hi (subtree follow)" by=board:client
   thread=5 ch=assistant/chat unread=1 reasons=channel last="system says hi (subtree follow)" by=board:client:system
mention result: [{"written":"@assistant","actor":null,"candidates":[]}]      <- before assistant ever wrote
-- 5 after own post in followed channel: unread=3 ...                           <- own post did not arrive
mark -> {"thread":"3","unread":0,"version":4}
wait with nothing: null after 2004ms                                             <- timeout: '2s'
wait woke after 383ms: {"type":"inbox.item","change":"arrived","cursor":"5","thread":"12"}   <- post at +300ms
wait after own mark: inbox.item/read after 5ms
```

```text
actors before: {"actors":[],"cursor":"0","next":null}
mention before: [{"written":"@assistant","actor":null,"candidates":[]}]
actors after: {"actors":[{"id":"board:client:assistant",...},{"id":"board:client:clock",...}]}
mention @assistant: [{"written":"@assistant","actor":{"id":"board:client:assistant",...}}] -> "ping @[board:client:assistant] please"
mention @client/assistant: [{"written":"@client/assistant","actor":null,"candidates":[]}]
after mentions: unread= 1 cursor= 1 5:elsewhere:u1:mention
own mark during wait -> inbox.item/read thread=8 6ms
re-mark of read item during wait -> null (timeout)
after clock reply in thread: unread= 2 cursor= 4 8:assistant/events:u1:channel 5:elsewhere:u1:mention
end of first process: unread= 3 cursor= 5 10:assistant/events:u1:channel 8:... 5:...
second process start: unread= 3 cursor= 5 10:assistant/events:u1:channel 8:... 5:...
```

**Results:**

- Yes: posts by `clock`, `system`, and the base (un-profiled) actor all reach `assistant`'s inbox,
  with reason `channel`, once `assistant` follows the channel. `follow({ channel: 'assistant/' })`
  (trailing slash) covers every channel under it.
- **A follow holds from when it is made.** `tick #1`, posted before the follow, never arrived. The
  daemon must follow `<agent>/` (and `system/...` if wanted) at startup, before anything posts.
- **A mention only resolves once the mentioned profile has written something.** Before
  `assistant` posted, `@assistant` stayed plain text (`actor: null`, no candidates) and nothing
  arrived. After its first post, `@assistant` resolved to `@[board:client:assistant]` and arrived
  with reason `mention`. `board.actors()` lists only actors that have written. The daemon should
  post a boot record (e.g. to `<agent>/runs`) for every profile at startup.
- Own messages never arrive (confirmed).
- A reply by someone else in a thread already read makes it unread again (`unread=1`).
- `inbox.items()` returns `{ items, cursor, older, unread }`; `unread` is the count of items with
  anything unread, across the whole inbox. Items are threads; `item.thread` is the root
  **message ID** (`"3"`), while `MessageView.thread` is a UUID. Do not mix them.
- `inbox.wait({ after: cursor }, { timeout })` long-polls and returns `null` on timeout (2 s
  timeout returned at 2004 ms). It woke 83 ms after a post in-process.
- **Divergence from the docs:** the docs say "what you do to the inbox yourself wakes no wait".
  On `local()` 0.81 the agent's own `inbox.mark` of an unread item **does** wake `inbox.wait`,
  with `change: 'read'` (re-marking an already read item does not). The ingest loop must filter
  on `event.change === 'arrived' || event.change === 'woke'`, not on "any event".
- `inbox.poll({ after })` returns `{ events, cursor }`; inbox cursors are the inbox's own small
  integers (`"5"`, `"6"`), separate from the board's event cursors.
- **Marks and cursors are durable across a process restart** on `local()` (SQLite under the
  `dir`): the second process saw exactly the first process's state. `inbox.wait({})` with no
  cursor in a new process waits from "now" (returned `null` after 1 s although 3 items were
  unread), so on restart the daemon must first list `inbox.items({ unread: true })`, then wait
  from the returned `cursor`.

**Design consequences:** at startup, per agent profile: post a boot record, `inbox.follow` its
channels, list unread items, then `inbox.wait` from that page's `cursor`. Treat only
`arrived`/`woke` events as wake-ups. Mark with the newest message ID the batch actually covered
(`inbox.mark(lastSeenId)` reads up to that message), not the thread root, so a reply that lands
mid-run stays unread.

## S5: latency and limits (local only)

**Ran:** `spikes/s5-latency.ts 50`, in-process and against `npx vb serve` with `BOARD_URL`.

```text
in-process local(): post->inbox.wait wake over 50: p50=7.2ms p90=8.7ms max=20.1ms
burst of 500 posts: 1410ms, errors=0; inbox.items after burst: 75ms, items=50, unread=550
HTTP (vb serve): post->inbox.wait wake over 50: p50=35.8ms p90=39.5ms max=52.4ms
burst of 500 posts: 2713ms, errors=0; inbox.items after burst: 75ms, items=50, unread=550
```

**Result:** no limits hit locally: 500 concurrent posts, no errors, no rate limiting. Latency is
negligible next to a model turn. A page is 50 items (max 500 with `limit`), so the ingest loop
must page with `older`. Hosted rate limits remain unknown (S2/S5 on the host).

## Board API facts for Phase 1

**Ran:** `spikes/board-api.ts`, `spikes/vb-escape.ts`, plus one `vb()` check against `vb serve`.

```text
reply: {"id":"4","re":"2","replyTo":null,"thread":"2eaaa837-..."}
reply with stale `after`: BoardError newer_message 409: #4 came after #2
label CAS #2: BoardError label_conflict 409: agentd.run is set
createSchema: {"id":"agentd-run@1","created":true}
createSchema again: false
block() text: "```json#agentd-run@1\n{\n  \"run\": \"r1\",\n  \"status\": \"started\"\n}\n```"
blocks on message: [{"schema":"agentd-run","version":1,"data":{"run":"r1","status":"started"}}]
invalid block: BoardError invalid_block 400: the agentd-run@1 block doesn't match its schema: status must be "started", "ok", or "failed"
unknown schema: BoardError schema_not_found 400: the nope@1 block names a schema this board doesn't have
built-in schemas: git-commit@1, vercel-deployment@1
scheduled message fired after 3203ms: message.posted "scheduled tick" by board:client:clock   <- in: '2s'
every/times schedule: BoardError invalid_request 400: `every` is at least 1m
idempotent ids: 13 13 same: true text b: idempotent
same id other channel: duplicate_id 409
same id other profile -> new post: true
```

- **Idempotent post:** `post(channel, { text, id })` from the same handle returns the first post
  (same message ID, original text) on retry. Same `id` in another channel: `duplicate_id` (409).
  The `id` is scoped per profile: the same `id` from another profile is a new post. This is the
  primitive for "kill mid-run and restart yields one reply": derive the `id` from run ID + step.
- **Reply in thread:** `reply(anyMessageIdInThread, text | { text, after, labels, id, noSync })`.
  `after` gives compare-and-post: `newer_message` (409) if the thread moved on.
- **Labels with CAS:** `label(id, { set, unset, if })`; `if: { key: null }` means "must be unset";
  violation throws `BoardError` code `label_conflict` (409).
- **Schemas and blocks:** `createSchema({ name, version, description, schema })` is idempotent
  for the same definition (`created: false`); `block('name@1', data)` returns fenced text
  (```` ```json#name@1 ````) that the board validates on write; reads expose `message.blocks`.
- **`schedule` on `local()`:** fires while the process runs (2 s schedule fired at ~3.2 s; the
  local scheduler ticks at about 1 s). `every` must be at least `1m`. The docs say a restart
  drops pending timers on `local()`. **Its timers do not keep the Node event loop alive**: the
  first run of `board-api.ts` exited mid-`await` until a keep-alive interval was added. The
  daemon is long-lived so this does not matter there, but a test must hold the loop open.
- **`vb()` from `@vercel/board/cli`** (`vb(board, argv, { refuse, signal, stdin, readFile,
  writeFile, claims, claimToken })` → `Promise<{ code, stdout, stderr }>`, never throws for
  command failures):

  ```text
  vb ["reply","2","done: 3 errors found"] -> code=0  stdout="10\n"
  vb ["read","2"] -> code=0  stdout="#2  owner · 3s  [agentd.run=r1]\n      please summarise the logs\n  ↳ #4  assistant · 3s\n    on it\n ..."
  vb ["read","2","--json"] -> code=0  stdout="{\"message\":{\"id\":\"2\",...
  vb ["post","other/chat","outside my can"] -> code=1  stderr="error: You can't post to other/chat.\n  this token can't post in other/chat\n ..."
  vb ["wait","2"] -> code=2  stderr="error: wait isn't available here.\n"      <- refused
  vb ["whoami"] -> code=2  stderr="error: whoami isn't available in-process: it's about the machine vb runs on.\n"
  vb ["nonsense"] -> code=2  stderr="error: Unknown command nonsense for vb.\n ..."
  ```

  Output is the CLI's human text (or JSON with `--json`), with exit codes 0/1/2, which suits an
  MCP tool body: return `stdout` (or `stderr` with `isError` when `code !== 0`).
  **Two hazards found:**

  ```text
  ["post","assistant/chat","as someone else","--as","owner"] -> 0 "3\n"        authors: board:client:owner
  ["post","assistant/chat","as= form","--as=clock"] -> 0 "5\n"                authors: board:client:clock
  ["post","other/chat","outside can, as owner","--as","owner"] -> 1 "error: You can't post to other/chat..."
  over vb serve: --as owner -> by: { actor: 'local:user:root+owner', principal: 'local:user:root', profile: 'owner' }
  ["inbox","mark","2"] refuse=["inbox mark"] -> 1 "error: #2 isn't in your inbox..."   <- not refused, it ran
  ["inbox","mark","2"] refuse=["inbox"] -> 2 "error: inbox isn't available here."
  ```

  1. **`--as <profile>` inside `vb()` switches the profile** of a narrowed handle (both on
     `local()` and over HTTP). The `can` narrowing still holds, but the model can post as
     `clock`, `system`, or any other profile in the allowed channels. The `board` tool must
     reject or strip `--as`/`--as=` (and should reject `--url`, `--scope` too; `--url` already
     answers 2 in-process).
  2. **`refuse` matches only the top-level command word.** `'inbox mark'` refuses nothing; use
     `'inbox'`. Recommended `refuse` for the agent tool: `['tail', 'wait', 'inbox', 'schedule',
     'grants', 'sync', 'sources', 'serve', 'inspect']` (the daemon owns the inbox and timers).
  - Per the `vb()` type docs (not measured): "Calls run one at a time, in order", so one slow
    call holds every other `vb()` call in the process. With several agents in one daemon, give
    each call a `signal: AbortSignal.timeout(...)`.
- **Identity on each backend:** `local()` in-process: `team.as('assistant')` is
  `board:client:assistant` (kind `deployment`, handle `assistant`), the base handle is
  `board:client`. Over `vb serve` (`BOARD_URL=http://127.0.0.1:4100/api/board`): the same call is
  `local:user:<os-user>+assistant` (kind `agent`, handle `<os-user>/assistant`). `vb serve` writes
  its token to `~/.config/board/local/<hash>.json`, which `board()` and `vb` pick up through
  `BOARD_URL`.

## S7: current packages versus the design; ACP client and agent

**Ran:** `spikes/acp/client.ts`, which spawns `spikes/acp/mock-agent.ts` as a stdio child process
three times.

```text
--- process 1 (new)
initialize -> protocolVersion=1 caps={"loadSession":true,"mcpCapabilities":{"http":true,"sse":false},"sessionCapabilities":{"resume":{},"close":{},"systemPrompt":{}}}
session/new -> 3c481313-b0de-449b-a913-34c3ade2b38f
permission asked for board.reply options=allow,deny
update agent_message_chunk: "turn 1 heard: new event in assistant/chat #12"
update agent_message_chunk: " (permission: allow)"
session/prompt -> stopReason=end_turn
--- process 2 (resume, load)
session/resume 3c481313-b0de-449b-a913-34c3ade2b38f -> {}
update agent_message_chunk: "turn 2 heard: second event #13"
session/prompt -> stopReason=end_turn
session/resume unknown id -> RequestError code=-32002 session nope not found
update user_message_chunk: "new event in assistant/chat #12"
update user_message_chunk: "second event #13"
session/load -> done (history replayed above as user_message_chunk)
--- process 3 (SessionBuilder)
SessionBuilder readText -> "turn 1 heard: hello via SessionBuilder (permission: allow)"
```

**Results:**

- Default protocol is **ACP v1**: `import * as acp from '@agentclientprotocol/sdk'` gives
  `acp.PROTOCOL_VERSION === 1`. v2 is preview-only at `@agentclientprotocol/sdk/experimental/v2`
  (`PROTOCOL_VERSION = 2`). Unstable v1 features are at `@agentclientprotocol/sdk/unstable`.
- `session/resume`, `session/close` and `systemPrompt` on `session/new`/`load`/`resume` are now
  **stable v1** (`sessionCapabilities.resume`, `.close`, `.systemPrompt`). No unstable import is
  needed for them.
- The old `ClientSideConnection` / `AgentSideConnection` classes are **gone** (removed in the
  stable-by-default split, see `node_modules/@agentclientprotocol/sdk/MIGRATION_STABLE_UNSTABLE.md`).
  The API is now an app builder; exact signatures are in the next section.
- The SDK has **no subprocess helper**: spawn with `node:child_process` and wrap the pipes with
  `acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))`.
- `session/update` notifications for a turn arrive before the `session/prompt` response.
  `session/request_permission` is a request the client answers with
  `{ outcome: { outcome: 'selected', optionId } }` or `{ outcome: { outcome: 'cancelled' } }`.
- `session/load` replays history as `session/update` before it answers; `session/resume` does not
  replay. Unknown session: JSON-RPC error `-32002`.

## S3 (partial): `claude-agent-acp` without a login

**Ran:** `spikes/acp/adapter-probe.ts`, which spawns
`node node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js` with a scrubbed
environment (only `PATH`, a fresh empty `HOME` and `CLAUDE_CONFIG_DIR`, `CLAUDE_AGENT_LOGS`), sends
`initialize` with `clientCapabilities.auth.terminal: true`, then `session/new`, `auth/status`,
`session/close`. It never sends a prompt.

`initialize` response (complete):

```json
{
  "protocolVersion": 1,
  "agentCapabilities": {
    "_meta": { "claudeCode": { "promptQueueing": true }, "authStatus": {} },
    "promptCapabilities": { "image": true, "embeddedContext": true },
    "mcpCapabilities": { "http": true, "sse": true, "acp": true },
    "auth": { "logout": {}, "status": {} },
    "quota": {}, "providers": {},
    "loadSession": true,
    "sessionCapabilities": {
      "additionalDirectories": {}, "close": {}, "delete": {}, "fork": {}, "list": {},
      "options": {}, "resume": {}, "status": {},
      "systemPrompt": { "mode": { "override": {} } },
      "title": {}
    }
  },
  "agentInfo": { "name": "@agentclientprotocol/claude-agent-acp", "title": "Claude Agent", "version": "0.117.1" },
  "authMethods": [
    { "id": "claude-ai-login", "name": "Claude Subscription", "type": "terminal", "args": ["--cli", "auth", "login", "--claudeai"], "description": "Use Claude subscription " },
    { "id": "console-login", "name": "Anthropic Console", "type": "terminal", "args": ["--cli", "auth", "login", "--console"], "description": "Use Anthropic Console (API usage billing)" }
  ],
  "_meta": { "sessionRead": { "supported": true }, "steering": { "supported": true } }
}
```

(`authMethods` is empty unless the client advertises `auth.terminal` or `_meta["terminal-auth"]`.)

`session/new` **did not fail**:

```text
session/new without login (390ms): OK {"sessionId":"ce09e66a-...","modes":{"currentModeId":"auto","availableModes":[default "Manual", acceptEdits, plan, auto]},"configOptions":[model (default|sonnet|fable|opus|haiku), effort (default|low|medium|high|xhigh|max), ultracode (on|off), mode]}
auth/status: {"state":"authenticated","accounts":[{"label":"Claude API","description":"OAuth token","active":true,...}]}
session/close: {}
adapter after stdin end: exit 0 null
```

**Could not observe the logged-out error.** Even with a scrubbed environment and an empty
`HOME`, the bundled Claude CLI in this container found an OAuth credential by a route the spike
did not identify (this container hosts a Claude Code session and supplies one out of band). The
probe stopped there: it sent no prompt and did not use that credential for a model call. What the
code says about the logged-out case (unverified at runtime): the adapter maps Claude Code's
auth failures to ACP `RequestError.authRequired()` (JSON-RPC `-32000`), raised on the prompt
turn or at startup (`dist/startup-failure.js`, `dist/v1/acp-agent.js`). **The exact error shape
needs a clean host (S3 on the host).**

**From the adapter's README and source** (`node_modules/@agentclientprotocol/claude-agent-acp`):

- **Spawn:** `claude-agent-acp` (bin) or `node <pkg>/dist/index.js`, stdio, ACP v1 unless the
  client asks for v2 (`CLAUDE_AGENT_ACP_PROTOCOL=v1|v2|auto`). It runs the Claude CLI bundled in
  the platform package of `@anthropic-ai/claude-agent-sdk` that npm installs for the host
  (`…-linux-x64` in the build container, `…-darwin-arm64` on an Apple Silicon Mac; all platforms
  are optional dependencies in the lock file); `CLAUDE_CODE_EXECUTABLE`
  names another (Claude Code 2.1.328 or newer). `CLAUDE_AGENT_LOGS=<dir>` writes `agent.log`.
  It ships its own nested `@agentclientprotocol/sdk` 2.14.0. Closing its stdin makes it exit 0;
  killing it mid-write logs an EPIPE.
- **Login:** the adapter does not hold credentials. The Claude CLI resolves them; the session's
  env is `process.env` plus `_meta.claudeCode.options.env`, so `ANTHROPIC_API_KEY` /
  `CLAUDE_CODE_OAUTH_TOKEN` in the daemon's env pass through. Subscription vs API key precedence
  is Claude Code's, not the adapter's (unverified). `auth/status` (request) and
  `auth/status_update` (notification) report `state: 'authenticated' | ...` with an account
  label (`"Claude subscription"` / `"Claude API"`), usable for `agentd doctor`.
- **Permission mode:** a new session starts in `auto` when available (otherwise `default`), or in
  the settings' `permissions.defaultMode`. `permissionMode` in `_meta.claudeCode.options` is
  ignored ("managed by ACP"). Change it after creation with `session/set_mode` (`modeId`) or
  `session/set_config_option` (`configId: 'mode'`). **`bypassPermissions` is not offered when the
  process runs as root unless `IS_SANDBOX` is set** (`dist/permissions/modes.js`:
  `ALLOW_BYPASS = !IS_ROOT || !!process.env.IS_SANDBOX`); it did not appear in `availableModes`
  here (root). Tool permission prompts reach the client as `session/request_permission`, so
  "full auto" can also be done by the daemon answering every request with an allow option.
- **Settings, skills, CLAUDE.md:** the SDK query is created with
  `settingSources: ['user', 'project', 'local']` by default (`dist/v1/acp-agent.js`), so user and
  project settings, and the CLAUDE.md files and skills they bring, load. `_meta.claudeCode.options`
  is spread after that default, so `settingSources` there overrides it (read from code; not run).
- **System prompt:** standard ACP `systemPrompt: { mode: 'append' | 'override', content: [{ type:
  'text', text }] }` on `session/new`, `session/load`, `session/resume`. `append` keeps the
  `claude_code` preset and appends; `override` replaces it. Non-text blocks or empty content give
  `-32602`. A legacy `_meta.systemPrompt` (string replaces, object = preset options) still works.
- **MCP servers at `session/new`:** `mcpServers: [{ type: 'http', name, url, headers: [{ name,
  value }] }]`, `{ type: 'sse', ... }`, stdio `{ name, command, args, env: [{ name, value }] }`
  (no `type`), and `{ type: 'acp', ... }` (MCP-over-ACP: the client serves the MCP server over the
  ACP connection itself). Extra SDK-format servers can go in `_meta.claudeCode.options.mcpServers`.
- **Resume:** `session/resume { sessionId, cwd, mcpServers?, systemPrompt? }` and `session/load`.
  Whether a session ID survives an adapter restart (it should: Claude Code stores transcripts
  under `~/.claude/projects`) is **unverified**: it needs a prompted session.

## API differences from the design

Where the installed packages differ from what the design context assumes, with the current API.

### Board (`@vercel/board` 0.81.0)

| Design assumption | Current API |
| --- | --- |
| `local()` backend | `import { local } from '@vercel/board/backend-local'`; `local({ dir?: string; memory?: boolean }): LocalBackend` with `close(): Promise<void>`. Use as `board({ backend: local({ dir }) })` from `import { board } from '@vercel/board'`. |
| `npx vb serve` + `BOARD_URL` | Works: `npx vb serve [--port 4100] [--dir .board] [--no-inspect] [--no-open]`, then `BOARD_URL=http://127.0.0.1:4100/api/board`; `board()` with no backend picks it up. Note `npx vb`, not `npx @vercel/board`, only inside a project that installed it. |
| `as(profile, { can })` | `as(profile: string \| { name; avatar? } \| null, options?: { can?: Can \| string }): Board`. `Can` is e.g. `{ 'assistant/': ['read', 'post', 'react', 'label'] }`. |
| Profiles are created by `as(...)` | There is no create call. A profile exists for mentions and `actors()` only after its first write. Follows work before that. |
| Inbox receives what is posted in the agent's channels | Only after `inbox.follow({ channel: '<agent>/' })`, and only posts made after the follow. |
| `inbox.wait` is not woken by the agent's own marks | It is, with `change: 'read'`, on `local()`. Filter `change`. |
| Inbox API | `inbox.items(q?: { unread?, read?, snoozed?, label?, before?, limit? }) → { items: InboxItemView[], cursor, older, unread }`; `inbox.mark(id, { unread? }?)`; `inbox.follow({ channel } \| { thread })`; `inbox.wait({ after? }, { timeout?, signal? }) → InboxEventView \| null`; `inbox.events({ after? }, { signal?, onState? })` (async generator); `inbox.poll({ after?, wait? }, signal?)`. |
| Thread ID | `InboxItemView.thread` is the root message ID; `MessageView.thread` is a UUID. Reply with `reply(item.thread, ...)`. |
| Idempotent post | `post(channel, { text, id })`, same handle and profile only; another channel with the same `id` → `duplicate_id`. |
| `vb()` on a narrowed handle | `import { vb } from '@vercel/board/cli'`; `vb(board, argv, { refuse?, signal?, stdin?, readFile?, writeFile?, claims?, claimToken? }) → { code, stdout, stderr }`. `--as` escapes the profile; `refuse` takes top-level command words only. |
| `schedule` | `schedule(channel \| { re }, { text, in?, at?, every?, until?, times?, ... })`; `every` ≥ `1m`; on `local()` timers run only while the process runs and are dropped on restart. |
| Errors | `BoardError` (exported from `@vercel/board`) with `code`, `status`, `message`, `hint`, `origin`. |

### ACP (`@agentclientprotocol/sdk` 2.15.0)

| Design assumption | Current API |
| --- | --- |
| SDK 1.0 connection classes | Removed. App API: `acp.client({ name })` / `acp.agent({ name })`, then `.onRequest(method, handler)`, `.onNotification(method, handler)`, then `.connect(stream)` (returns a connection with `.agent` / `.client`, `.closed`, `.close()`) or `.connectWith(stream, async (ctx) => ...)`. |
| Method names | Constants in `acp.methods`: `methods.agent.initialize`, `methods.agent.session.{new,load,resume,prompt,cancel,close,list,setMode,setConfigOption}`, `methods.client.session.{update,requestPermission}`. |
| Client calls | `ctx.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text }] })`. Options are `{ cancellationSignal?: AbortSignal; stopWaitingOnCancel?: boolean }`, not `signal` (the type rejects `signal`; a spike draft that passed it would have had no timeout). Optional helper: `ctx.buildSession(cwd \| NewSessionRequest).withMcpServer(...).start()` → `ActiveSession` with `prompt()`, `nextUpdate()`, `readText()`, `dispose()`. |
| Handlers | Receive one context object: client side `({ params, signal, agent, method, requestId })`; agent side `({ params, signal, client, method, requestId })`. The agent calls back with `client.notify(acp.methods.client.session.update, { sessionId, update })` and `client.request(acp.methods.client.session.requestPermission, {...})`. Errors: `throw new acp.RequestError(code, message)` or `acp.RequestError.methodNotFound(...)`, `.authRequired()`, `.invalidParams(...)`. |
| Transport | `acp.ndJsonStream(output: WritableStream<Uint8Array>, input: ReadableStream<Uint8Array>)`; no spawn helper. |
| Protocol version | v1 by default (`acp.PROTOCOL_VERSION === 1`). v2 preview at `@agentclientprotocol/sdk/experimental/v2`. |
| Resume / system prompt as unstable RFDs | Stable in v1: `session/resume`, `session/close`, `NewSessionRequest.systemPrompt: { mode: 'append' \| 'override', content: ContentBlock[] }`. |

### `claude-agent-acp` 0.117.1

| Design assumption | Current behaviour |
| --- | --- |
| "Bypass permissions" for full auto | Unavailable as root without `IS_SANDBOX`. Default mode is `auto`. Options: run the daemon as a non-root user and `session/set_mode` to `bypassPermissions`, or answer `session/request_permission` automatically. |
| Skills and settings come from the harness's own configuration | True by default (`settingSources: ['user','project','local']`). |
| Daemon serves the `board` MCP server over HTTP | Works per capabilities (`mcpCapabilities.http`). Alternative: `type: 'acp'` MCP-over-ACP, with no port to open. The SDK's helper for it (`@agentclientprotocol/sdk/experimental/mcp-server`) targets `@modelcontextprotocol/server` 2.x (2.5.0 on npm), not `@modelcontextprotocol/sdk` 1.32. |
| Prompt idempotency | `session/prompt` `idempotencyKey` exists on v2 only (README). |

## Checked during Phase 1

Small checks made while building the prototype (scratch scripts, not kept in `spikes/`):

- `reply(id, { text, id: key })` is idempotent like `post`: the same key returns the first reply.
  Through `vb()`, `reply`/`post` with the same `--idempotency-key` print the same message ID.
  Keys of 300 characters are accepted.
- **The agent's own post in a thread marks that thread read for the agent, up to the post**: owner
  posts A and B, the agent replies, and the item shows `unread: 0`, B included. A later post by
  someone else makes it unread again. `inbox.mark(id, { unread: true })` makes the item unread from
  `id` (`unreadFrom = id`) and does not wake the agent's `inbox.wait`.
- `threads({ channel, label: { k: v } })` filters on root labels; `thread(id, { limit: 200 })` works.
- A narrowed handle without `label` gets `You can't label` from `vb label`.
- **Two processes can share one `local({ dir })`** (SQLite): a post from one reaches the other's
  `inbox.wait` after about 3 s (in-process: milliseconds).
- `vb serve` + `board.url`: a daemon on `BOARD_URL` answered a post made with the `vb` CLI.
  `vb serve` writes its token to `$HOME/.config/board/local/<hash>.json` (`{ url, token, handle }`);
  over it, a profile's `by.actor` is `local:user:<user>+<profile>`.

## Checked in the code review (claude-agent-acp 0.117 source, no model turns)

- **Turn failures:** auth required is `RequestError.authRequired()` (`-32000`). An
  `error_during_execution` result fails the turn with `-32003` "Quota exceeded" when a quota is
  exceeded (`data: { errorKind: 'rate_limit', resetsAt?, rateLimit }`), else `-32603` with
  `data.errorKind` (`rate_limit`, `overloaded`, `authentication_failed`, `oauth_org_not_allowed`,
  `billing_error`, `account_on_hold`, `verification_required`, `cloud_credential_error`,
  `invalid_request`). Budget and turn limits (`error_max_budget_usd`, `error_max_turns`) fail the
  same way. CLI text asking to "run /login" means a missing or expired login.
- **Modes:** `session/new` (and resume/load) return `modes: { currentModeId, availableModes }`.
  `session/set_mode { modeId }` rejects a mode the session doesn't offer (`invalidParams`).
  `bypassPermissions` is offered only when `!IS_ROOT || IS_SANDBOX`, settings don't disable it,
  and `_meta.claudeCode.options.allowDangerouslySkipPermissions` isn't `false`. A `permissionMode`
  in `_meta.claudeCode.options` is overridden by the adapter's own, so set_mode is the way.
- **`_meta.claudeCode.options`** is spread over the adapter's SDK options after its
  `settingSources: ['user', 'project', 'local']`, so `settingSources` there replaces it; `env`
  there is added to the session's environment.
- **ExitPlanMode options** (`permissions/options`): `exit-plan-bypass`, `exit-plan-auto`,
  `exit-plan-accept-edits` (kind `allow_always`), `exit-plan-default` ("Yes, manually approve
  edits", kind `allow_once`: puts the session in `default`, the asking mode), `reject`. Ordinary
  tools: `allow-once`, `allow-with-updates`, `reject`.
- **Login commands:** `claude-agent-acp --cli <args>` runs the bundled Claude CLI with the args;
  the adapter's own status probe is `auth status --json`, its terminal login
  `--cli auth login --claudeai`. `auth/status` answers `{ state: 'authenticated' |
  'unauthenticated' | 'unknown', … }`.

## Not verified

- Logged-out behaviour of `claude-agent-acp` (error code/shape, at `session/new` or first prompt).
- Anything that needs a model turn: resume across adapter restarts with a real Claude session,
  appended system prompt taking effect, HTTP MCP tool calls from Claude, `settingSources`
  override via `_meta`.
- Hosted board: rate limits, inbox start rule ("starts where you first wrote"), mention syntax
  for profiles (`@<person>/<profile>` per docs), `--as` behaviour in `vb()` against Vercel's API.
- `vb()` serializing every call in the process (from its type docs only).
