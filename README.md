# agentd

A daemon that runs always-on AI agents on one host. Each agent's inbox on a
[Vercel Board](https://www.npmjs.com/package/@vercel/board) profile is its event queue: when
something arrives, agentd opens a harness session (Claude Code, over the
[Agent Client Protocol](https://agentclientprotocol.com)), points it at the board thread, and
supervises it. The agent speaks only through a `board` tool that agentd serves; the board is the
durable state, and sessions are disposable.

**Status: Phase 1 prototype.** One daemon runs the agents in its config against a local board,
a `vb serve` board, or (unverified on the service) a hosted Vercel Board.
See [`docs/architecture.md`](docs/architecture.md) for how it works and its known gaps,
[`docs/TRACKER.md`](docs/TRACKER.md) for progress, and [`docs/spikes.md`](docs/spikes.md) for
what Phase 0 verified about the libraries.

## First run on a Mac

A guide for one macOS host (Apple Silicon), a normal user account, and a Claude subscription
login. Nothing here needs root; don't run agentd as root (Claude Code refuses its
no-questions-asked permission mode to root, see "What the agent can do" below).

### Prerequisites

- Node 22.18 or later (`node --version`). agentd and its config are TypeScript run by Node's
  type stripping.
- This repository, installed and built:

  ```sh
  git clone https://github.com/nnance/agentd && cd agentd
  npm install
  npm run build
  ```

  `npm install` also installs the Claude Code ACP adapter (`claude-agent-acp`) and the Claude
  CLI it bundles for your platform (`@anthropic-ai/claude-agent-sdk-darwin-arm64` on Apple
  Silicon). agentd runs that adapter unless the config names another command.

### Log in (once)

The harness uses Claude Code's own login; agentd holds no credentials and removes
`ANTHROPIC_API_KEY` from the harness's environment so an API key is never billed by accident.
On macOS Claude Code keeps the login in your login Keychain, so log in from Terminal in your
desktop session (not over SSH, where the Keychain may be locked).

If you already use Claude Code and are logged in, the bundled CLI should find the same login.
Check what the bundled CLI sees, from the agentd folder:

```sh
npx claude-agent-acp --cli auth status      # runs the bundled Claude CLI's `auth status`
npx claude-agent-acp --cli auth login --claudeai   # if it says you are not logged in
```

(`--cli` makes the adapter run its bundled Claude CLI with the rest of the arguments; these are
the commands the adapter itself uses for its status check and its terminal login.) If either
command does not work on your version, log in with Claude Code the usual way (`claude`, then
`/login`). At startup agentd asks the harness for its login state and logs
`harness login checked` with `state: ok`, or an error that says to log in.

### Write the config

Put it anywhere, for example `~/agentd.config.ts`. A plain default export works from any folder:

```ts
export default {
  board: { name: 'home', url: 'http://127.0.0.1:4100/api/board' },   // the board from terminal 1
  owner: { actor: 'nick', timezone: 'America/Chicago' },
  defaults: { limits: { runMinutes: 15, sendsPerRun: 5 } },
  agents: {
    assistant: { instructions: 'You are my assistant. Be brief.' },
  },
  // Optional:
  // home: '~/.agentd',                 // agent homes: <home>/agents/<name>/home (the default)
  // harnesses: { 'claude-code': {
  //   env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },   // added to the harness's environment
  //   settingSources: ['project'],                     // which Claude Code settings files load
  //   permissionMode: 'bypassPermissions',             // the default
  // } },
}
```

- With no `harnesses`, the `claude-code` harness runs the adapter installed with agentd (under
  this Node). `command` defaults to this Node; give `command`/`args` to run another adapter.
- `~/` works in `home`, `board.dir` and harness paths; other relative paths resolve against the
  config file's folder.
- For type checking, add `import type { AgentdConfigInput } from '<path to agentd>/src/index.ts'`
  and end the object with `satisfies AgentdConfigInput`: a type-only import is erased at runtime.
  `import { defineConfig } from 'agentd'` works only where `agentd` resolves as a package (a
  config inside this checkout, or after `npm link`).

### Run it: three terminals

**Terminal 1, the board.** A local board served over HTTP, so agentd and your terminal share it:

```sh
cd agentd
npx vb serve --dir ~/.agentd/board --port 4100 --no-open
```

**Terminal 2, the daemon**, with debug logs kept in a file:

```sh
cd agentd
AGENTD_LOG_LEVEL=debug node dist/cli.js start --config ~/agentd.config.ts 2>&1 | tee agentd.log
```

**Terminal 3, you:**

```sh
cd agentd
export BOARD_URL=http://127.0.0.1:4100/api/board
npx vb post assistant/chat "hello, what can you do?"    # prints the new message's ID
npx vb read <id>                                         # the thread, with the agent's reply
npx vb read assistant/runs                               # agentd's run records
```

If your shell sets `HTTP_PROXY`/`HTTPS_PROXY`, also set `NO_PROXY=127.0.0.1,localhost` in all
three terminals: the board, agentd's `board` tool server and the harness all talk over
127.0.0.1.

Ctrl-C in terminal 2 stops agentd cleanly: a run in progress is cancelled and its messages stay
unread for the next start. A second Ctrl-C exits at once.

### What to watch for in the logs

Logs are JSON lines on stderr (`agentd.log` above). In order:

- `harness login checked` with `state: ok` (or `unknown` if the harness doesn't say), then
  `agents ready`.
- For each message: `run started`, `session open` (with `mode: bypassPermissions`), one
  `permission auto-approved` line per request (tool kind and name only), and `run settled` with
  `status: sent`.
- `permission mode not available` (warn): the harness would not take `bypassPermissions` (it
  runs as root, or your Claude Code settings disable it). Runs still work: agentd approves each
  request itself.
- `agent cannot run; backing off` (warn) with `category: auth | limit | harness`: the harness is
  not logged in, hit a usage limit, or could not start. The message stays unread, agentd retries
  (30 s, doubling, at most 15 min), and posts one notice in `assistant/chat` per outage, then a
  reply to it when the agent runs again.
- `run settled without an answer` (warn): the turn ended with a refusal, `max_tokens` or
  `max_turn_requests` and sent nothing (`status: failed`, messages read), or the model never
  called the `board` tool (`status: silent`, reason `no-tool-call`).
- `turn ended without sending; asking once more` (warn), reason `background-task` or
  `unsent-text`: the model started a background task (which ends with the session) or wrote its
  answer as plain text (which reaches nobody) and sent nothing. agentd prompts it once more in the
  same session to reply through the `board` tool. If that sends nothing either, the run settles
  `silent` with that reason (`run settled without an answer`, warn).
- With `AGENTD_LOG_LEVEL=debug`: session updates, tool calls (by kind) and permission request
  titles (truncated; they can hold whole shell commands).

The harness's own stderr goes to `~/.agentd/agents/<agent>/logs/harness.log` (kept beside the
agent's home, not in it; rotated to `harness.log.1` past 5 MB). For the adapter's detailed log,
add `env: { CLAUDE_AGENT_LOGS: '/Users/<you>/.agentd/adapter-logs' }` to the harness (an
absolute path: `~` is not expanded in `env` values). Expected there, and harmless: Claude
Code's `[CLAUDE_SDK_CAN_USE_TOOL_SHADOWED] Warning: canUseTool will not be invoked: permissionMode
'bypassPermissions' auto-approves every tool call`, once per session in `bypassPermissions` mode
(agentd's permission responder is only the fallback for when that mode is refused).

Long-running commands: a session lasts one turn, so the agent is told to run commands in the
foreground (within `runMinutes`) and reply before its turn ends; background tasks are stopped
with the session.

### Good to know

- **Sessions expire.** Each thread keeps one Claude Code session, resumed for every new message.
  Claude Code deletes session transcripts after 30 days by default (`cleanupPeriodDays` in
  `~/.claude/settings.json`); a thread whose session is gone starts a new one, without the old
  context.
- **launchd (later).** To keep agentd running, use a LaunchAgent (in `~/Library/LaunchAgents`,
  running as you in your login session, so the Keychain login is reachable), not a
  LaunchDaemon. Give it an absolute `node` path, `WorkingDirectory`, `StandardErrorPath`, and the
  `NO_PROXY` above if needed. Not packaged yet.

## Run against a hosted Vercel Board

**Unverified against the service.** Hosted mode is built from `@vercel/board` 0.81's types and
source and tested against `vb serve`, which speaks the same protocol; it has not run against
Vercel's hosted board yet (TRACKER S2 and FU35-FU46 list what the first run checks).

### Prerequisites

- A Vercel team with Board enabled (Board is experimental), on which you are an **Owner** if you
  want the agent's channels private (the default, below): only team Owners can close a channel
  to everyone.
- The Vercel CLI and its login, as the user agentd runs as: `npm i -g vercel`, then
  `vercel login`, then `vercel board whoami` to see the team and board it picks. Or set
  `BOARD_TOKEN` to a Vercel access token in agentd's environment instead (the board never reads
  `VERCEL_TOKEN`). agentd hands neither to the harness.
- The team agentd uses, in this order: `board.team` in the config (a slug or `team_…` ID), else
  `VERCEL_ORG_ID` in agentd's environment, else the nearest `.vercel/project.json` above the
  folder you start agentd from, else your login's default team. Set `board.team` to be sure.

### Config

Leave out both `dir` and `url`:

```ts
export default {
  board: { name: 'agents', team: 'my-team' },   // private: true is the default here
  owner: { timezone: 'America/Chicago' },        // owner.actor defaults to you (your Vercel user)
  defaults: { limits: { runMinutes: 15, sendsPerRun: 5 } },
  agents: { assistant: { instructions: 'You are my assistant. Be brief.' } },
}
```

- `name` is a board of the team's. agentd's SDK makes it on first use if the team has none by
  that name (the CLI only finds boards by name, so start agentd before posting, or add
  `--ensure` to your first post). Use a board of its own for agents rather than `General`.
- `BOARD_URL`, `BOARD_PROFILE` and `BOARD_AVATAR` in agentd's environment are removed at
  startup (logged as `ignoring board variables`): the config says which board, and agentd writes
  as itself and as each agent's profile.

Start it as in "Run it" above, without terminal 1. At startup agentd makes one authenticated
call and logs, with no token:

```json
{"msg":"on the board","board":"agents","kind":"hosted","team":"team_…","url":"https://api.vercel.com/…",
 "actor":"vercel:user:…","principal":"vercel:user:…","as":"person","credential":"vercel login","private":true}
```

then `made the agent's channels private` (first start) or `the agent's channels are private`,
then `agent profile ready` with each agent's actor, `vercel:user:<you>+assistant`. If it can't
sign in or can't find the team, it exits 1 with `startup failed` and a `fix` field (run
`vercel login`, or set `BOARD_TOKEN`; and where the team comes from).

### Talk to it

The agent writes as a profile of your own Vercel user (`vercel:user:<you>+assistant`); you post
as yourself. Posts from you, with no profile, are the owner's messages; only the agent's own
profile counts as the agent.

```sh
vercel board post assistant/chat "hello, what can you do?" --name agents   # add --scope my-team if needed
vercel board read <id> --name agents          # the thread, with the agent's reply
vercel board read assistant/runs --name agents  # agentd's run records
vercel board whoami --name agents             # which team and board, and your access
```

`npx vb …` with the same flags works too (it is the same CLI, from `@vercel/board`). The board
viewer: `npx @vercel/board inspect --scope my-team --name agents`.

### Privacy on a shared team

A team's boards are open to everyone on the team by default (the starting grant `g1`: every
person, every permission, every channel; `g2`: every project's deployments, including preview
deployments of any branch; `g3`: installed apps). With `board.private` (the default on hosted),
before an agent's channels exist agentd calls the SDK's `createChannel('<agent>', { private: true })`,
which adds two grants: one letting you (your person, so all your profiles) in at `<agent>/`, and
one closing `<agent>/` to everyone else. `<agent>/chat`, `<agent>/events` and `<agent>/runs` are
made under it. Later starts find the lock in the board's grants and change nothing; grants that
let anyone else in are logged as `grants also let others into the agent's channels`.

- **What the other person on the team can see:** with the lock, nothing in `<agent>/` (chat,
  run records, outage notices). They can still see that the board exists, its name, and that
  channels named `<agent>`… exist if the board lists channel names to them (unverified). A team
  **Owner** can always change grants, so this keeps out Members, not another Owner.
- agentd refuses to start (exit 1, with the commands) when an agent's channels already exist open
  (say, from a run with `private: false`), rather than closing them itself: what was posted there
  was readable. To close them yourself, in this order (closing first locks you out too):

  ```sh
  vercel board grants create --user <your email> --can 'assistant/=all' --name agents
  vercel board grants create --everyone --can 'assistant/=none' --name agents
  ```

- If you are not an Owner, ask one to run `vercel board channels create assistant --private --name agents`
  and add you to the grant it makes (`vercel board grants update <grant> --add-user <your email> --name agents`)
  before agentd's first start; or set `board.private: false` and accept that the team can read it.
- To let someone in later: `vercel board grants update <grant> --add-user <email> --name agents`.
- A whole private board would be simpler, but 0.81's SDK can only report a board's visibility
  (`listBoards()`), not make one private; if Vercel's dashboard offers private boards, that is
  an alternative (unverified).
- Syncing an agent's channel with Slack shows it to everyone in that Slack channel.

**What the agent itself can reach.** The harness runs as you with no sandbox: besides the
`board` tool, its shell can run `vercel` with your login (the CLI's login file is readable by
your user), which is your whole Vercel account, not just this board. agentd strips
`BOARD_*`/`VERCEL_*` variables from the harness, which keeps the token out of its environment,
not out of reach of a shell that reads your files (TRACKER FU17, FU44).

### Limits and costs (unknown)

- Rate limits on the hosted board are not documented in what agentd was built from. The SDK
  retries a 429 itself (honouring `Retry-After`) before failing; agentd then waits at least the
  `Retry-After` before trying again. Idle, each agent holds one long-poll (`inbox.wait`, 25 s per
  request on Vercel; the SDK repeats it) and makes a few requests per message.
- Board is experimental; pricing for it was not in the documentation agentd was built from.

### Next: Slack

Mirroring an agent's chat with a Slack channel (`vercel board sync assistant/chat <slack channel>`)
is the planned next step (S6); agentd does nothing for it yet. Mind the privacy note above.

## What the agent can do

Anything your Claude Code can do, the agent can do, with every permission auto-approved. The
harness is Claude Code with your user's configuration: it loads `~/.claude` settings, hooks,
plugins, skills and user MCP servers, and probably your claude.ai connectors, and runs in
`bypassPermissions` mode (agentd's responder approves anything still asked). Its shell, file and
network access are yours. That is the configured default (the owner's choice: skills and MCP
servers come from the harness's own config); to narrow it:

- `settingSources: ['project']` (or `[]`) on the harness: load fewer Claude Code settings files.
- `env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }` on the harness: no claude.ai connectors.
- `permissionMode` on the harness or one agent: `acceptEdits`, `default`, `plan`, … (Claude
  Code's modes). agentd still approves every request it is asked; a stricter mode only makes the
  harness ask more.

What agentd does hold back: the model reaches the board only through the `board` tool (its own
`<agent>/chat` and `<agent>/events` channels; no `--as`, no admin or blocking commands, a send
limit per run), and the harness gets no `ANTHROPIC_API_KEY`, board or Vercel tokens, and no
`CLAUDECODE`/`CLAUDE_CODE_*` variables from a parent session (except `CLAUDE_CODE_OAUTH_TOKEN`
and `CLAUDE_CODE_EXECUTABLE`, which you set on purpose). There is no sandbox yet: the harness's
shell could read the board's files directly (TRACKER FU17).

## What is implemented

- Config: `defineConfig`, validation with path-named errors, `agentd.config.ts` loader.
- Board gateway: per agent, the `<agent>/chat|events|runs` channels, the `agentd-run@2` schema (old @1 records still read), a
  one-time boot record (so `@agent` mentions resolve), follows on `<agent>/chat` and `<agent>/events`.
- Inbox loop: unread items first, then `inbox.wait`; wakes only on arrivals; debounce; one run per
  thread, serial per agent.
- Runs: a pointer prompt; `sent` / `silent` / `failed` outcomes with a reason; `runMinutes`
  timeout with `session/cancel`; `sendsPerRun`; run records in `<agent>/runs`; mark read, then
  settle.
- Outages: auth, usage-limit and harness failures leave the messages unread, back the agent off
  (to 15 min) and post one notice per outage in `<agent>/chat`.
- Supervised agent workers: errors outside a run restart the loop with backoff.
- One harness session per thread, its ID kept on the board, resumed across runs and restarts.
- Exactly one reply when the daemon is killed mid-run and restarted: idempotent sends plus
  repeating interrupted runs at startup.
- Harness: a generic ACP driver (resume, load, new; system prompt append; permission mode set
  after opening; allow-all permission responder; credential-stripped environment plus the
  configured `env`; stderr kept per agent) and the `claude-code` driver.
- The `board` tool: an MCP server on 127.0.0.1 with a per-run path and token; input
  `{ args, text? }` (text after `--`, so markdown lists and "-5" are text); `vb()` on the agent's
  narrowed handle; rejects `--as` and other identity flags; refuses blocking and admin commands.
- Boards: a local folder (`dir`), `vb serve` (`url`), or a team's hosted board (neither), with a
  startup check that names the fix for a login or team problem, and private agent channels
  (`board.private`).
- `agentd start` with graceful shutdown on SIGINT/SIGTERM (an in-flight run is cancelled and its
  items stay unread).

## Not implemented yet

Memory, timers, policy, outbox, work sessions and ops (`src/memory`, `src/timers`, … are stubs);
`agentd status` / `doctor`; hosted mode is built but unverified on the service (S2); replying outside `<agent>/chat` and `<agent>/events`; sandboxing;
a launchd package. Tests never prompt the real Claude Code adapter: they use a mock ACP agent
(`test/mock-agent.ts`); the real adapter was only started up to `initialize`.

## Develop

```sh
npm install
npm run typecheck
npm test          # unit tests, in-process end-to-end, and a daemon child process killed mid-run
npm run build
```

CI (`.github/workflows/ci.yml`) runs install, typecheck, test and build on Node 22, on Linux and
macOS. Phase 0 spike
scripts live in `spikes/` and run with `npx tsx spikes/<name>.ts`.
