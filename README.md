# agentd

A daemon that runs always-on AI agents on one host. Each agent's inbox on a
[Vercel Board](https://www.npmjs.com/package/@vercel/board) profile is its event queue: when
something arrives, agentd opens a harness session (Claude Code, over the
[Agent Client Protocol](https://agentclientprotocol.com)), points it at the board thread, and
supervises it. The agent speaks only through a `board` tool that agentd serves; the board is the
durable state, and sessions are disposable.

**Status: Phase 1 prototype.** One daemon runs the agents in its config against a local board.
See [`docs/architecture.md`](docs/architecture.md) for how it works and its known gaps,
[`docs/TRACKER.md`](docs/TRACKER.md) for progress, and [`docs/spikes.md`](docs/spikes.md) for
what Phase 0 verified about the libraries.

## Run the prototype locally

Node 22.18 or later (agentd and its config are TypeScript run by Node's type stripping).

```sh
npm install
npm run build
```

Write `agentd.config.ts`:

```ts
import { defineConfig } from 'agentd'   // or export a plain object

export default defineConfig({
  board: { name: 'home', dir: '.board' },            // a local board in ./.board
  // board: { name: 'home', url: 'http://127.0.0.1:4100/api/board' },   // or `npx vb serve`
  owner: { actor: 'nick', timezone: 'Europe/London' },
  harnesses: {
    'claude-code': {
      command: 'node',
      // Paths starting with ./ or ../ resolve against this file's folder.
      args: ['./node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js'],
    },
  },
  defaults: { harness: 'claude-code', limits: { runMinutes: 10, sendsPerRun: 3 } },
  agents: {
    assistant: { instructions: 'You are my assistant. Be brief.' },
  },
  // home: '~/.agentd' by default: agent homes are <home>/agents/<name>/home
  // debounceMs: 3000 by default
})
```

Start it:

```sh
node dist/cli.js start --config agentd.config.ts     # Ctrl-C stops it cleanly
```

The Claude Code adapter needs a Claude Code login on this machine; agentd removes
`ANTHROPIC_API_KEY` from the adapter's environment so it never bills an API key by accident.

To talk to the agent from a terminal, serve the board with `vb serve` and point both agentd
(`board.url`) and the board CLI at it:

```sh
npx vb serve --dir .board --port 4100 --no-open &
# agentd.config.ts: board: { name: 'home', url: 'http://127.0.0.1:4100/api/board' }
node dist/cli.js start --config agentd.config.ts &
export BOARD_URL=http://127.0.0.1:4100/api/board
npx vb post assistant/chat "hello"
npx vb read assistant/chat
```

Logs are JSON lines on stderr (`AGENTD_LOG_LEVEL=debug` for more). Run records are in
`assistant/runs`.

## What is implemented

- Config: `defineConfig`, validation with path-named errors, `agentd.config.ts` loader.
- Board gateway: per agent, the `<agent>/chat|events|runs` channels, the `agentd-run@1` schema, a
  one-time boot record (so `@agent` mentions resolve), follows on `<agent>/chat` and `<agent>/events`.
- Inbox loop: unread items first, then `inbox.wait`; wakes only on arrivals; debounce; one run per
  thread, serial per agent.
- Runs: a pointer prompt; `sent` / `silent` / `failed` outcomes; `runMinutes` timeout with
  `session/cancel`; `sendsPerRun`; run records in `<agent>/runs`; mark read, then settle.
- Supervised agent workers: errors outside a run restart the loop with backoff.
- One harness session per thread, its ID kept on the board, resumed across runs and restarts.
- Exactly one reply when the daemon is killed mid-run and restarted: idempotent sends plus
  repeating interrupted runs at startup.
- Harness: a generic ACP driver (resume, load, new; system prompt append; allow-all
  permissions; credential-stripped environment) and the `claude-code` driver.
- The `board` tool: an MCP server on 127.0.0.1 with a per-run path and token; `vb()` on the
  agent's narrowed handle; rejects `--as` and other identity flags; refuses blocking and admin
  commands.
- `agentd start` with graceful shutdown on SIGINT/SIGTERM (an in-flight run is cancelled and its
  items stay unread).

## Not implemented yet

Memory, timers, policy, outbox, work sessions and ops (`src/memory`, `src/timers`, … are stubs);
`agentd status` / `doctor`; a hosted board (S2); replying outside `<agent>/chat` and `<agent>/events`; sandboxing;
a permission mode other than auto-approving every request (FU5). Tests never prompt the real
Claude Code adapter: they use a mock ACP agent (`test/mock-agent.ts`); the real adapter was only
started up to `initialize`.

## Develop

```sh
npm install
npm run typecheck
npm test          # unit tests, in-process end-to-end, and a daemon child process killed mid-run
npm run build
```

CI (`.github/workflows/ci.yml`) runs install, typecheck, test and build on Node 22. Phase 0 spike
scripts live in `spikes/` and run with `npx tsx spikes/<name>.ts`.
