# agentd

A daemon that runs always-on AI agents on one host. Each agent's inbox on a
[Vercel Board](https://www.npmjs.com/package/@vercel/board) profile is its event queue: when
something arrives, agentd opens a harness session (Claude Code, over the
[Agent Client Protocol](https://agentclientprotocol.com)), points it at the board thread, and
supervises it. The agent speaks only through a `board` tool that agentd serves; the board is the
durable state, and sessions are disposable.

**Status: prototype in progress.** Nothing here runs an agent yet. See
[`docs/TRACKER.md`](docs/TRACKER.md) for the plan and progress, and
[`docs/spikes.md`](docs/spikes.md) for what Phase 0 verified about the libraries.

## Develop

Node 22.18 or later.

```sh
npm install
npm run typecheck
npm test
npm run build
```

Phase 0 spike scripts live in `spikes/` and run with `npx tsx spikes/<name>.ts`.
