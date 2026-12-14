// The daemon: one board, one toolkit server, and one inbox worker per agent.
import type { Board } from '@vercel/board'
import { openBoard, prepareAgent, registerSchemas, type OpenBoard } from './board/gateway.ts'
import { agentSettings, type AgentdConfig } from './config/index.ts'
import { createDriver } from './harness/index.ts'
import { prepareHome } from './harness/home.ts'
import type { HarnessDriver } from './harness/types.ts'
import { InboxLoop } from './ingest/loop.ts'
import { createLogger, errorText, type Logger } from './log.ts'
import { systemPrompt } from './runs/prompt.ts'
import { RunRecords } from './runs/records.ts'
import { Runner } from './runs/runner.ts'
import { Toolkit } from './toolkit/server.ts'

export interface DaemonOptions {
  log?: Logger
  /** Replaces the configured harness driver (tests). */
  driver?: (agent: string) => HarnessDriver
  /** After a cancel, how long a turn may take to wind down before its process is killed. */
  cancelGraceMs?: number
  /** A board opened by the caller, used in place of `config.board` and left open on stop (tests). */
  board?: OpenBoard
}

export class Daemon {
  readonly config: AgentdConfig
  private readonly log: Logger
  private readonly opts: DaemonOptions
  private readonly abort = new AbortController()
  private board: OpenBoard | undefined
  private toolkit: Toolkit | undefined
  private workers: Promise<void>[] = []

  constructor(config: AgentdConfig, options: DaemonOptions = {}) {
    this.config = config
    this.opts = options
    this.log = options.log ?? createLogger({ component: 'agentd' })
  }

  /** Prepares every agent, then starts their loops. Resolves once all are listening. */
  async start(): Promise<void> {
    const { config, log } = this
    this.board = this.opts.board ?? openBoard(config.board)
    const team = this.board.team
    await registerSchemas(team)
    this.toolkit = new Toolkit(log.child({ component: 'toolkit' }))
    await this.toolkit.start()
    const ready: Promise<void>[] = []
    for (const name of Object.keys(config.agents)) {
      const s = agentSettings(config, name)
      const alog = log.child({ agent: name })
      const driver = this.opts.driver?.(name) ?? createDriver(s.harnessId, s.harness, alog)
      const profile = await prepareAgent(team, name)
      const home = await prepareHome(config.home, name, driver.contextFile, s.instructions)
      const records = new RunRecords(profile.handle, profile.channels.runs, name)
      const runner = new Runner({
        profile,
        records,
        driver,
        toolkit: this.toolkit,
        home,
        limits: s.limits,
        log: alog,
        systemPrompt: systemPrompt({ agent: name, owner: config.owner.actor, timezone: config.owner.timezone, contextFile: driver.contextFile }),
        ...(this.opts.cancelGraceMs !== undefined ? { cancelGraceMs: this.opts.cancelGraceMs } : {}),
      })
      let started!: () => void
      ready.push(new Promise<void>((r) => (started = r)))
      const loop = new InboxLoop({
        handle: profile.handle,
        debounceMs: config.debounceMs,
        log: alog,
        onStart: async () => {
          await reconcile(profile.handle, records, alog)
          started()
        },
        onItem: async (item, signal) => void (await runner.run(item, signal)),
      })
      this.workers.push(
        loop.run(this.abort.signal).catch((e) => {
          alog.error('agent loop stopped', { error: errorText(e) })
          started()
        }),
      )
    }
    await Promise.all(ready)
    log.info('agents ready', { agents: Object.keys(config.agents) })
  }

  /** Stops the loops; an in-flight run is cancelled and its items stay unread. */
  async stop(): Promise<void> {
    this.log.info('stopping')
    this.abort.abort()
    await Promise.all(this.workers)
    await this.toolkit?.stop()
    if (!this.opts.board) await this.board?.close()
    this.log.info('stopped')
  }
}

/**
 * At startup, a `running` record is a run a crash or a shutdown interrupted. Its thread may read
 * as read even so: the agent's own reply marks the thread read up to it (board behaviour, checked
 * in Phase 1). Mark the run's first message unread again so the run repeats: it reuses the run
 * key, so its sends dedupe, and the session, so it continues where it was.
 */
async function reconcile(handle: Board, records: RunRecords, log: Logger): Promise<void> {
  for (const r of await records.running()) {
    const first = r.items[0]
    if (!first) {
      await records.settle(r, { status: 'interrupted', sends: 0 })
      log.warn('interrupted run has no items; closed', { run: r.key.slice(0, 12), thread: r.thread })
      continue
    }
    await handle.inbox.mark(first, { unread: true })
    log.info('interrupted run will repeat', { run: r.key.slice(0, 12), thread: r.thread })
  }
}
