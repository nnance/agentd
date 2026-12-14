// The daemon: one board, one toolkit server, and one supervised inbox worker per agent.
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
import { Runner, type RunnerOptions } from './runs/runner.ts'
import { Toolkit } from './toolkit/server.ts'

export interface DaemonOptions {
  log?: Logger
  /** Replaces the configured harness driver (tests). */
  driver?: (agent: string) => HarnessDriver
  /** After a cancel, how long a turn may take to wind down before its process is killed. */
  cancelGraceMs?: number
  /** A board opened by the caller, used in place of `config.board` and left open on stop (tests). */
  board?: OpenBoard
  /** Backoff between restarts of an agent's loop after an error. Default 1 s doubling to 60 s. */
  retry?: { initialMs: number; maxMs: number }
  /** Test hook passed to each run (see `RunnerOptions.checkpoint`). */
  checkpoint?: RunnerOptions['checkpoint']
}

export class Daemon {
  readonly config: AgentdConfig
  /** Rejects if an agent's worker ends for a reason other than `stop()`: the process should exit non-zero. */
  readonly fatal: Promise<never>
  private failFatal!: (e: unknown) => void
  private readonly log: Logger
  private readonly opts: DaemonOptions
  private readonly abort = new AbortController()
  private board: OpenBoard | undefined
  private toolkit: Toolkit | undefined
  private workers: Promise<void>[] = []
  private starting: Promise<void> | undefined

  constructor(config: AgentdConfig, options: DaemonOptions = {}) {
    this.config = config
    this.opts = options
    this.log = options.log ?? createLogger({ component: 'agentd' })
    this.fatal = new Promise<never>((_, reject) => (this.failFatal = reject))
    this.fatal.catch(() => {}) // observed by whoever awaits it; never an unhandled rejection
  }

  /**
   * Opens the board and the toolkit, then starts a supervised worker per agent. Resolves once
   * every agent has listed its inbox once, or failed its first attempt (it then keeps retrying).
   */
  start(): Promise<void> {
    this.starting ??= this.doStart()
    return this.starting
  }

  private async doStart(): Promise<void> {
    const { config, log } = this
    this.board = this.opts.board ?? openBoard(config.board)
    await registerSchemas(this.board.team)
    this.toolkit = new Toolkit(log.child({ component: 'toolkit' }))
    await this.toolkit.start()
    const ready: Promise<void>[] = []
    for (const name of Object.keys(config.agents)) {
      if (this.abort.signal.aborted) break
      let firstAttempt!: () => void
      ready.push(new Promise<void>((r) => (firstAttempt = r)))
      this.workers.push(
        this.supervise(name, firstAttempt).then(
          () => firstAttempt(),
          (e: unknown) => {
            firstAttempt()
            log.error('agent worker died', { agent: name, error: errorText(e) })
            this.failFatal(e)
          },
        ),
      )
    }
    await Promise.all(ready)
    if (!this.abort.signal.aborted) log.info('agents ready', { agents: Object.keys(config.agents) })
  }

  /**
   * Runs an agent's loop, and after any error outside a run (board unreachable, a reconcile
   * failure, …) builds it again after a backoff. With `board.url`, the board handle is re-opened
   * first, so a restarted `vb serve` (with a new token) is picked up. Returns only on stop.
   */
  private async supervise(name: string, firstAttempt: () => void): Promise<void> {
    const { config } = this
    const signal = this.abort.signal
    const s = agentSettings(config, name)
    const log = this.log.child({ agent: name })
    const driver = this.opts.driver?.(name) ?? createDriver(s.harnessId, s.harness, log)
    const { initialMs, maxMs } = this.opts.retry ?? { initialMs: 1000, maxMs: 60_000 }
    let backoff = initialMs
    while (!signal.aborted) {
      try {
        const team = this.board!.team
        const profile = await prepareAgent(team, name)
        const home = await prepareHome(config.home, name, driver.contextFile, s.instructions)
        const records = new RunRecords(profile.handle, profile.channels.runs, name)
        const runner = new Runner({
          profile,
          records,
          driver,
          toolkit: this.toolkit!,
          home,
          limits: s.limits,
          log,
          systemPrompt: systemPrompt({ agent: name, owner: config.owner.actor, timezone: config.owner.timezone, contextFile: driver.contextFile }),
          ...(this.opts.cancelGraceMs !== undefined ? { cancelGraceMs: this.opts.cancelGraceMs } : {}),
          ...(this.opts.checkpoint ? { checkpoint: this.opts.checkpoint } : {}),
        })
        const loop = new InboxLoop({
          handle: profile.handle,
          debounceMs: config.debounceMs,
          log,
          onStart: () => reconcile(profile.handle, records, log),
          onListening: () => {
            backoff = initialMs
            firstAttempt()
          },
          onItem: async (item, sig) => void (await runner.run(item, sig)),
        })
        await loop.run(signal)
        return
      } catch (e) {
        if (signal.aborted) return
        firstAttempt()
        log.error('agent loop failed; restarting', { error: errorText(e), retryInMs: backoff })
        await sleep(backoff, signal)
        backoff = Math.min(backoff * 2, maxMs)
        if (config.board.url && !this.opts.board && !signal.aborted) this.board = openBoard(config.board)
      }
    }
  }

  /** Stops the loops; an in-flight run is cancelled and its items stay unread. */
  async stop(): Promise<void> {
    this.log.info('stopping')
    this.abort.abort()
    await this.starting?.catch(() => {})
    await Promise.all(this.workers)
    await this.toolkit?.stop()
    if (!this.opts.board) await this.board?.close()
    this.log.info('stopped')
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms)
    function done() {
      clearTimeout(t)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

/**
 * At startup, a `running` record is a run a crash or a shutdown interrupted. Its thread may read
 * as read even so: the agent's own reply marks the thread read up to it (board behaviour, checked
 * in Phase 1). Mark the run's first message unread again so the run repeats. One bad record (a
 * message that no longer exists, say) is logged and closed; it never stops the agent.
 */
async function reconcile(handle: Board, records: RunRecords, log: Logger): Promise<void> {
  for (const r of await records.running()) {
    const fields = { run: r.key.slice(0, 12), thread: r.thread }
    try {
      const first = r.items[0]
      if (!first) throw new Error('the record lists no items')
      await handle.inbox.mark(first, { unread: true })
      log.info('interrupted run will repeat', fields)
    } catch (e) {
      log.warn('interrupted run cannot repeat; closing it', { ...fields, error: errorText(e) })
      await records.settle(r, { status: 'interrupted', sends: 0, error: errorText(e) }).catch((e2: unknown) => {
        log.warn('could not close the run record', { ...fields, error: errorText(e2) })
      })
    }
  }
}
