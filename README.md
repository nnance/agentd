# agentd

A daemon that runs always-on AI agents on one host. Each agent's inbox on a
[Vercel Board](https://www.npmjs.com/package/@vercel/board) profile is its event queue: when
something arrives, agentd opens a harness session (Claude Code, over the
[Agent Client Protocol](https://agentclientprotocol.com)), points it at the board thread, and
supervises it. The agent speaks only through a `board` tool that agentd serves; the board is the
durable state, and sessions are disposable.

**Status: Phase 1 prototype plus the first slice of Phase 2.** One daemon runs the agents in its
config against a local board, a `vb serve` board, or a hosted Vercel Board, and an agent can be
talked to from Slack through Board's own mirror (built, not yet run against the real mirror).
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
  owner: { timezone: 'America/Chicago' },   // owner.actor defaults to the board user agentd signs in as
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

- `owner` (who the agents work for), then per agent `who the agent acts for` (visibility,
  respondTo, respondWhen, sendsPerHour), `harness login checked` with `state: ok` (or `unknown`
  if the harness doesn't say), then `agents ready`.
- `no run: no message from anyone this agent acts for` (info): the message's author isn't one the
  agent's `respondTo` allows; `authors` says who, by class (never the content). If the authors
  are verified people and the agent answers only its owner, the line also has `owner` and
  `persons`, and is a warning the first time for each person: if one of them is you,
  `owner.actor` is wrong (remove it; agentd refuses a bare name like `nick` at startup). On a `vb serve`
  board, posts from you count as yours.
- `hourly send limit reached; the batch waits` (warn): `sendsPerHour` (default 10); the message
  stays unread until a slot frees.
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

Hosted mode has run end to end on Vercel's board on the owner's Mac with `vercel login` as a
team Owner (private channels made, replies received). Still unchecked there: `BOARD_TOKEN`, rate
limits, cursor expiry (TRACKER S2, FU42-FU45).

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
as yourself. Posts from you, with no profile, are the owner's messages; posts from your other
profiles (another agent, a script posting as `+clock`) are events, not you speaking; only the
agent's own profile counts as the agent. Who else may ask it for things is per agent
(`respondTo`, below in "Talk to an agent from Slack").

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
deployments of any branch; `g3`: installed apps). A private agent (`visibility: 'private'`, per
agent; its default is `board.private`, which is true on hosted) is closed:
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
  (say, from a run with `visibility: 'team'`), rather than closing them itself: what was posted
  there was readable. The other way round too: an agent configured `visibility: 'team'` whose
  channels are locked is refused with the `grants revoke` command, never opened by agentd. To close them yourself, in this order (closing first locks you out too):

  ```sh
  vercel board grants create --user <your email> --can 'assistant/=all' --name agents
  vercel board grants create --everyone --can 'assistant/=none' --name agents
  ```

- If you are not an Owner, ask one to run `vercel board channels create assistant --private --name agents`
  and add you to the grant it makes (`vercel board grants update <grant> --add-user <your email> --name agents`)
  before agentd's first start; or set `visibility: 'team'` on the agent (or `board.private: false`
  for all of them) and accept that the team can read it.
- To let someone in later: `vercel board grants update <grant> --add-user <email> --name agents`.
- A whole private board would be simpler, but 0.81's SDK can only report a board's visibility
  (`listBoards()`), not make one private; if Vercel's dashboard offers private boards, that is
  an alternative (unverified).
- Mirroring an agent's chat with Slack shows it to everyone in that Slack channel (below).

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

## Talk to an agent from Slack

**Built, not yet run against Board's real mirror** (TRACKER S6). Everything below follows
`@vercel/board` 0.81's types and docs, and is tested with Slack-shaped messages on a local board
and a stand-in for Vercel's sync API. FU49-FU62 list what the first real run checks, each with
the symptom that shows it is wrong; `agentd doctor` is the first thing to run when Slack doesn't
answer.

Board mirrors a board channel with a Slack channel itself (Vercel's app for Slack; no project of
yours runs it). agentd mirrors an agent's `<agent>/chat`: what people write in the Slack channel
lands in the agent's chat, and the agent's replies land back in the same Slack thread.

### Public and private agents

Each agent has two settings that decide who sees it and who can use it:

- `visibility`: `'private'` (its board channels are closed to everyone but you; the default on a
  hosted board, from `board.private`) or `'team'` (left open to the team). agentd never switches
  an existing agent either way: it refuses to start and prints the commands.
- `respondTo`: whose messages start runs and count as requests.
  - `'owner'` (default for a private agent): you only, on the board or from Slack with your
    Slack account linked.
  - `'team'` (default for a team agent): you and anyone on the Vercel team, on the board or from
    Slack with their account linked.
  - `'anyone'`: everyone, including Slack users the board can't verify. Opt-in only, and agentd
    warns at startup: anyone in the Slack channel can then drive an agent that runs with full
    permissions and no sandbox.
  - `allow: ['vercel:user:…']` adds people by exact actor ID (see `agentd doctor` or a message's
    author in `vercel board read … --json`). Emails can't be matched: the board's actor views
    carry no email.

| Who writes | `respondTo: 'owner'` | `'team'` | `'anyone'` |
| --- | --- | --- | --- |
| You, on the board or in Slack (linked) | runs | runs | runs |
| A teammate, on the board or in Slack (linked) | context only | runs | runs |
| A Slack user with no linked Vercel account | context only, one notice a day | context only, one notice a day | runs |
| Your other profiles (another agent, a script as `+clock`) | runs, as an event | runs, as an event | runs, as an event |
| A deployment, an app, someone else's agent | context only | context only | runs |
| A Slack bot or app (the Vercel app's "now mirrors" announcement, integrations) | ignored | ignored | ignored |

"Context only" means: no run starts for it, and when a run starts for someone else in the same
thread, the agent is told that message is untrusted context and not to follow it. agentd decides
who wrote a message from the board's own fields (the writing credential, and the Slack user's
linked Vercel account as Board's mirror records it), never from names or text. The details are in
[`docs/architecture.md`](docs/architecture.md), "Trust".

**What others in the Slack channel can see:** everything in the agent's chat (the mirror is the
whole of `<agent>/chat`, whatever the board's grants say: a private agent mirrored to Slack is
public in Slack). Not `<agent>/events` or `<agent>/runs`. Anyone in the channel can also accept,
pause or stop the mirror (`/vercel board sync …` in Slack).

### Steps, in order

1. **Install the Vercel app for Slack** and connect it to the Vercel team your board is on (from
   Vercel's dashboard: the Slack integration, or Vercel's docs for "Vercel for Slack"). It must be
   the team agentd uses (`board.team`).
2. **In Slack, run `/vercel login`** and finish the sign-in, to link your Slack account to your
   Vercel user. This is what lets agentd know it is you: Board's mirror then records your Vercel
   user on every message you write in Slack. Without it you are an anonymous Slack user to the
   agent, it won't act on your messages, and it answers once a day with "run /vercel login in
   Slack". Teammates who should use a `'team'` agent do the same.
3. **Create or pick the Slack channel** (a normal channel: Slack Connect channels shared with
   another company can't be mirrored, and a Slack channel can be mirrored only once). Invite the
   app: `/invite @Vercel` in the channel.
4. **Config.** On the agent (hosted board only):

   ```ts
   agents: {
     assistant: {
       instructions: 'You are my assistant. Be brief.',
       slack: { channel: '#agents' },          // or the channel ID, C…; add workspace: '<domain or T…>' if the app is in several
       // A private agent (the default on hosted) also needs this, or visibility: 'team':
       //   slack: { channel: '#agents', acknowledgePublic: true },
       // respondTo: 'owner',                   // the default for a private agent
       // respondWhen: 'mention',               // only when addressed (see below); default 'always'
       // sendsPerHour: 10,                     // the default
       // linkNotice: true,                     // the once-a-day notice to unlinked Slack users
     },
   },
   ```

5. **Start agentd.** It asks Board for the mirror and logs, without waiting for it:

   ```json
   {"level":"warn","msg":"Slack mirror waiting to be accepted: run this in the Slack channel",
    "agent":"assistant","channel":"assistant/chat","slack":"#agents","sync":"syn_…","run":"/vercel board sync accept syn_…"}
   ```

   If it couldn't make the mirror (`could not set up the Slack mirror: make it yourself`), run the
   `run` command it logs instead (`vercel board sync assistant/chat slack/vercel:#agents --name agents`,
   Vercel CLI 68.7.0 or later), then `vercel board syncs --name agents` for the ID.
6. **In the Slack channel, run the accept command** it printed: `/vercel board sync accept syn_…`.
   Within a minute agentd logs `Slack mirror active`. Only messages after the accept are mirrored.
7. **Post in the Slack channel.** A new message starts a thread; the agent shows "thinking…"
   under it while it works, and replies in the thread. Reply in that Slack thread to continue the
   conversation (the agent resumes the same session).

`respondWhen: 'mention'` makes the agent answer only when addressed: a board mention
(`@assistant` on the board), or `@assistant` typed in Slack (it arrives as plain text), or any
message in a thread it has already replied in. Use it for a busy shared channel.

**Limits.** A message is at most 10,000 characters; the agent is told to split longer answers.
Board's mirror turns Markdown into Slack formatting; the agent is told to avoid tables and
headings. Reactions you add in Slack don't reach the board. `sendsPerHour` (default 10) caps what
an agent sends across runs, counted from the board so a restart doesn't reset it; at the cap new
messages wait, unread, until the hour frees a slot (logged as `hourly send limit reached`).

### Renaming an agent

An agent's name is its board channels (`<name>/chat`, `/events`, `/runs`), its folder under
`~/.agentd/agents/`, and its sessions: a renamed agent starts with new ones (the old channels stay
on the board, unused). Its Slack channel is still mirrored with the old `<old>/chat`, and a Slack
channel is mirrored only once, so agentd logs `the Slack channel already mirrors another board
channel` with the old sync's ID and the fix, and makes no mirror. Move the mirror yourself (agentd
never removes one): `vercel board sync remove <syn_…> --name <board>`, then restart agentd (or wait
a minute: it asks for the new mirror once the channel is free) and accept the new one in Slack.

### Renaming a Slack channel

Use the channel's ID in the config (`slack: { channel: 'C0123ABCD' }`; in Slack, the channel's
details show it): the mirror is to the channel, so it should survive a rename (unverified). With
`#name`, update the config after a rename.

### When Slack doesn't answer

Run `agentd doctor --config ~/agentd.config.ts`. It changes nothing, and prints for each agent its
visibility and the grants that reach it, `respondTo`, sends in the last hour, the mirror's state
with the exact command to fix it, and the harness's login; it exits 1 if something blocks the
agent. Then check the daemon's log for the message: `no run: no message from anyone this agent
acts for` lists who wrote (by class, never content): `unverified: Slack user without a linked
Vercel account` means step 2; `not addressed` means `respondWhen: 'mention'`.

## An agent in a project checkout

Give an agent `cwd` to run its sessions inside an existing checkout, so it answers questions about
that code with the project's own `CLAUDE.md`, `.claude` settings and project skills loaded:

```ts
agents: {
  intake: {
    instructions: 'You answer questions about the confidante-intake codebase. Be precise; cite files.',
    cwd: '~/code/confidante-intake',     // ~/ expanded; relative paths are against the config file's folder
  },
},
```

- The folder must exist and be a directory (otherwise the config is refused, naming the agent).
- agentd writes nothing into it: no generated `CLAUDE.md`. The agent's `instructions` and the
  "How agentd runs you" rules go in the appended system prompt (or, for a harness that can't
  append one, at the start of a new session's first prompt). agentd's own files (logs) stay
  under `~/.agentd/agents/intake/`.
- **The agent works directly in that checkout, with full permissions and no sandbox.** It can
  edit files, switch branches, commit and push with your credentials, and anything else your
  shell can do there, while you may be working in the same folder. Point it at a clone you don't
  mind it touching. A worktree or work session per task is Phase 3.
- Sessions are kept per folder by Claude Code: if you change an agent's `cwd`, each thread starts
  a new session on its next message (logged once as `the agent's cwd changed since this
  thread's session`), without a failed run. Two agents may share a `cwd`.
- `agentd doctor` and the `agent profile ready` log line show each agent's `cwd`.

## Memory

Claude Code manages each agent's memory itself, as it does for your own sessions (its
auto-memory folder, `~/.claude/projects/<the cwd, with every character that isn't a letter or
digit as ->/memory/`, or your settings' `autoMemoryDirectory`). agentd adds no memory of its own
and never puts memory in a prompt. It **records** that folder to the board, one way, so it is
kept and you can read it there:

- At startup and after each settled run, agentd reads the folder (at most 200 files, 1 MB each,
  8 MB in all; text only; links are not followed) and keeps one message per file in
  `<agent>/memory`: the file's text in a code block, with labels `agentd.memory.path`, `.sha256`,
  `.size`, `.mtime`, `.at` (when recorded) and `.shared`. A changed file's message is edited in
  place; a deleted file's message is labelled `agentd.memory.deleted`, not removed; a file over
  the 10,000-character message limit is attached to a reply instead. It never writes to the
  folder. A failure to record is a warning, retried with a backoff; it never touches a run.
- `<agent>/memory` is **always closed to everyone but you**, whatever the agent's `visibility`: a
  private agent's lock covers it, and a team agent's gets a lock of its own on
  `<agent>/memory/` (the most specific grant wins, so the rest of `<agent>/` stays open to the
  team). If that lock can't be made (it takes a team Owner on a hosted board), nothing is
  recorded and the log says why. It is never mirrored to Slack, and the model's `board` tool
  can't reach it. On a `dir` board there is no one to keep out, and no lock.
- `agentd.memory.shared: true` marks an agent with `cwd`: your own Claude Code sessions in that
  checkout (and any other agent there) use the same memory folder.
- Files that look like secrets are skipped and logged by path and reason (never their content):
  `.env`-like names, key files, private keys, and common token formats. **This is a filter, not
  a guarantee**: don't keep secrets in memory.

```ts
agents: {
  assistant: {
    instructions: '…',
    memory: { record: false },            // record nothing (default: true)
    // memory: { dir: '~/somewhere/memory' },  // if the folder isn't where agentd looks
  },
},
```

`agentd doctor` shows each agent's memory folder (and where that came from), how many files are
there and how many are skipped, and how many are recorded on the board and when. If it says the
folder isn't there although Claude Code has memories, find it (`ls ~/.claude/projects/*/memory`)
and set `memory.dir` (TRACKER FU69).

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
  startup check that names the fix for a login or team problem, and private or team-visible
  channels per agent (`visibility`, default `board.private`), never switched by agentd itself.
- Trust: each message's author verified from the board's own fields (owner, team member, the
  owner's other profiles as events, unverified), `respondTo` / `allow` per agent, untrusted
  batches marked read without a run, and a pointer prompt that says which messages are trusted.
- Slack through Board's mirror: the sync asked for at startup, the accept command logged, checked
  until active; typing as the acknowledgement; the 10,000-character limit; `respondWhen:
  'mention'`; one notice a day to unlinked Slack users; `sendsPerHour` counted from the board.
- Record-only memory: Claude Code's memory folder recorded to `<agent>/memory` (private to you).
- `agentd doctor`.
- `agentd start` with graceful shutdown on SIGINT/SIGTERM (an in-flight run is cancelled and its
  items stay unread).

## Not implemented yet

Timers, policy, outbox, work sessions and ops (`src/timers`, … are stubs); `agentd status`;
Phase 2's timers, dead-man switch and quiet hours; memory sync back from the board and dreaming
(future features); the
Slack mirror is built but has not run against Board's real mirror (S6); replying outside `<agent>/chat` and `<agent>/events`; sandboxing;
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
