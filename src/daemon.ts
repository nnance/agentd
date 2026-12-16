// The daemon: one board, one toolkit server, and one supervised inbox worker per agent.
import type { Board } from '@vercel/board'
import { accessError, boardCli, checkOwner, credentialSource, ensurePrivate, ensureTeamVisible, identify, retryDelayMs, type BoardIdentity } from './board/access.ts'
import { openBoard, prepareAgent, registerSchemas, type AgentProfile, type OpenBoard } from './board/gateway.ts'
import { agentSettings, type AgentdConfig, type AgentSettings } from './config/index.ts'
import { describeCategory } from './harness/errors.ts'
import { createDriver } from './harness/index.ts'
import { agentHome, harnessLogFile, prepareAgentDir, prepareHome } from './harness/home.ts'
import type { HarnessDriver } from './harness/types.ts'
import { InboxLoop } from './ingest/loop.ts'
import { createLogger, errorText, type Logger } from './log.ts'
import { MemoryRecorder, memoryChannel } from './memory/recorder.ts'
import { agentMemoryDir, ensureMemoryChannel, memoryShared } from './memory/setup.ts'
import { contextRules, systemPrompt } from './runs/prompt.ts'
import { RunRecords } from './runs/records.ts'
import { Runner, type RunnerOptions, type RunResult } from './runs/runner.ts'
import { checkSync, logSync, watchSync, type SyncApi } from './slack/sync.ts'
import { Toolkit } from './toolkit/server.ts'
import type { TrustContext } from './trust/author.ts'
import { LinkNotices } from './trust/notice.ts'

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
  /** Backoff while an agent cannot run (auth, limit, harness). Default 30 s doubling to 15 min. */
  outageRetry?: { initialMs: number; maxMs: number }
  /** Test hook passed to each run (see `RunnerOptions.checkpoint`). */
  checkpoint?: RunnerOptions['checkpoint']
  /** Stands in for Board's mirror principal (tests: a `local()` board can't write as Vercel's). */
  mirrorPrincipal?: string
  /** Stands in for Vercel's sync API (tests). Default: the board's own, on a hosted board only. */
  syncApi?: SyncApi
  /** How often a Slack mirror that isn't active yet is checked again. Default 60 s. */
  syncRecheckMs?: number
  /** The typing status's timings (tests): renewal, and the quiet after a send. */
  typing?: { everyMs?: number; quietAfterSendMs?: number }
  /** Backoff after a failed memory record. Default 1 min doubling to 30 min. */
  memoryRetry?: { initialMs: number; maxMs: number }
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
  /** Login checks still running; `stop()` waits for them. */
  private checks: Promise<void>[] = []
  private starting: Promise<void> | undefined
  /** Who the daemon is on the board (set at start). */
  identity: BoardIdentity | undefined
  /** Per agent: records Claude Code's memory to `<agent>/memory` (agents with `memory.record`). */
  readonly memory = new Map<string, MemoryRecorder>()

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
    if (this.board.cleared?.length)
      log.warn('ignoring board variables in the environment: the config says which board', { cleared: this.board.cleared })
    const team = this.board.team
    // One cheap authenticated call first, so bad credentials or a wrong team fail here, clearly.
    const identity = (this.identity = await this.boardCall(() => identify(team)))
    log.info('on the board', {
      board: config.board.name,
      kind: config.board.kind,
      ...(identity.team ? { team: identity.team } : config.board.team ? { team: config.board.team } : {}),
      ...(identity.url ? { url: identity.url } : {}),
      actor: identity.actor,
      principal: identity.principal,
      as: identity.kind,
      ...(config.board.kind === 'hosted' ? { credential: credentialSource() } : {}),
      private: config.board.private,
    })
    if (config.board.kind === 'hosted' && identity.kind !== 'person')
      log.warn('the board knows the daemon as a deployment, not a person: private channels and `vercel board` reads may not work', { as: identity.kind })
    await this.boardCall(() => registerSchemas(team))
    const cli = boardCli(config.board)
    const ownerCheck = checkOwner(config.owner.actor, identity, config.board.kind)
    if (ownerCheck.state === 'different') log.warn(ownerCheck.warning, { owner: config.owner.actor, signedInAs: identity.principal })
    log.info('owner', { owner: this.owner(), from: config.owner.actor ? 'owner.actor' : 'the person agentd signs in as' })
    for (const name of Object.keys(config.agents)) {
      const s = agentSettings(config, name)
      if (s.visibility === 'private') {
        const p = await this.boardCall(() => ensurePrivate(team, name, identity, cli))
        if (p.state === 'made') log.info('made the agent\'s channels private', { agent: name, channels: `${name}/`, grants: p.grants })
        else log.info('the agent\'s channels are private', { agent: name, channels: `${name}/`, lock: p.lock })
        if (p.state === 'private' && p.alsoLetIn.length) log.warn('grants also let others into the agent\'s channels', { agent: name, grants: p.alsoLetIn })
      } else if (config.board.kind !== 'dir') {
        const v = await this.boardCall(() => ensureTeamVisible(team, name, cli))
        if (v.state === 'unchecked') log.warn('could not read the board\'s grants to check the agent\'s channels are open to the team', { agent: name, error: v.error })
        else log.info('the agent\'s channels are open to the team', { agent: name, channels: `${name}/` })
      }
      log.info('who the agent acts for', { agent: name, visibility: s.visibility, respondTo: s.respondTo, respondWhen: s.respondWhen, sendsPerHour: s.sendsPerHour, ...(s.allow.length ? { allow: s.allow } : {}) })
      if (s.respondTo === 'anyone')
        log.warn('respondTo is anyone: people the board cannot verify (any Slack user in a mirrored channel, any deployment) can drive this agent, which runs with full permissions and no sandbox', { agent: name, permissionMode: s.permissionMode })
      if (s.slack) this.startSync(name, s)
      if (s.memory.record) await this.startMemory(name, s, identity, cli)
      else log.info('not recording the agent\'s memory (memory.record: false)', { agent: name })
    }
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
    const driver = this.opts.driver?.(name) ?? createDriver(s.harnessId, s.harness, log, { logFile: harnessLogFile(config.home, name) })
    this.checks.push(this.checkLogin(driver, log))
    const { initialMs, maxMs } = this.opts.retry ?? { initialMs: 1000, maxMs: 60_000 }
    const outage = new Outage(name, this.opts.outageRetry ?? { initialMs: 30_000, maxMs: 15 * 60_000 }, log)
    let backoff = initialMs
    const cwdWarned = new Set<string>()
    while (!signal.aborted) {
      try {
        const team = this.board!.team
        const profile = await prepareAgent(team, name)
        log.info('agent profile ready', { actor: profile.actor, channels: Object.values(profile.channels), cwd: s.cwd ?? agentHome(config.home, name) })
        const policy = { respondTo: s.respondTo, slack: s.slack !== undefined }
        // With `cwd`, the session runs in the project checkout and agentd writes nothing there:
        // instructions and rules go in the appended system prompt (or the first prompt, if the
        // harness can't append). Otherwise agentd's home for the agent, with its context file.
        let home: string
        if (s.cwd) {
          await prepareAgentDir(config.home, name)
          home = s.cwd
        } else home = await prepareHome(config.home, name, driver.contextFile, s.instructions, contextRules(policy))
        const trust: TrustContext = {
          agentActor: profile.actor,
          owner: this.owner(),
          daemonPrincipal: this.identity!.principal,
          boardKind: config.board.kind,
          ...(this.opts.mirrorPrincipal ? { mirrorPrincipal: this.opts.mirrorPrincipal } : {}),
        }
        const records = new RunRecords(profile.handle, profile.channels.runs, name)
        const runner = new Runner({
          profile,
          records,
          driver,
          toolkit: this.toolkit!,
          home,
          limits: s.limits,
          permissionMode: s.permissionMode,
          log,
          defaultHome: agentHome(config.home, name),
          cwdWarned,
          systemPrompt: s.cwd
            ? `${systemPrompt({ agent: name, owner: this.owner(), timezone: config.owner.timezone, contextFile: driver.contextFile, policy, project: { cwd: s.cwd, instructions: s.instructions } })}\n\n${contextRules(policy)}`
            : systemPrompt({ agent: name, owner: this.owner(), timezone: config.owner.timezone, contextFile: driver.contextFile, policy }),
          gate: { agent: name, trust, policy: { respondTo: s.respondTo, allow: s.allow }, respondWhen: s.respondWhen },
          sendsPerHour: s.sendsPerHour,
          ...(s.linkNotice && s.respondTo !== 'anyone' ? { notices: new LinkNotices(profile.handle, name, s.respondTo, log) } : {}),
          ...(this.opts.cancelGraceMs !== undefined ? { cancelGraceMs: this.opts.cancelGraceMs } : {}),
          ...(this.opts.checkpoint ? { checkpoint: this.opts.checkpoint } : {}),
          ...(this.opts.typing?.everyMs !== undefined ? { typingEveryMs: this.opts.typing.everyMs } : {}),
          ...(this.opts.typing?.quietAfterSendMs !== undefined ? { typingQuietAfterSendMs: this.opts.typing.quietAfterSendMs } : {}),
        })
        const loop = new InboxLoop({
          handle: profile.handle,
          debounceMs: config.debounceMs,
          log,
          onStart: () => reconcile(profile.handle, records, log),
          onListening: () => {
            backoff = initialMs
            firstAttempt()
            // The first memory record, once the agent is listening: never in the way of startup.
            this.memory.get(name)?.kick()
          },
          onItem: async (item, sig) => {
            const result = await runner.run(item, sig)
            // After the run settled, never before: a record never delays or fails a run.
            if (result.status === 'sent' || result.status === 'silent' || result.status === 'failed') this.memory.get(name)?.kick()
            return outage.after(result, profile, sig)
          },
        })
        await loop.run(signal)
        return
      } catch (e) {
        if (signal.aborted) return
        firstAttempt()
        // A 429 says how long to wait (`retryAfter`); an access error says what to fix.
        const wait = retryDelayMs(e, backoff)
        const access = accessError(e, config.board)
        log.error('agent loop failed; restarting', { error: errorText(e), retryInMs: wait, ...(access ? { fix: access.fix } : {}) })
        await sleep(wait, signal)
        backoff = Math.min(backoff * 2, maxMs)
        if (config.board.kind === 'url' && !this.opts.board && !signal.aborted) {
          // A restarted `vb serve` has a new token: a new client reads it.
          const old = this.board
          this.board = openBoard(config.board)
          await old?.close().catch(() => {})
        }
      }
    }
  }

  /** The owner's actor ID: `owner.actor`, else the person whose credentials the daemon uses. */
  owner(): string {
    return this.config.owner.actor ?? this.identity?.principal ?? 'the board owner'
  }

  /**
   * Sets up the Slack mirror of `<agent>/chat` in the background: never blocks startup. Only a
   * hosted board runs Board's mirror; elsewhere the config is logged and skipped.
   */
  private startSync(name: string, s: AgentSettings) {
    const cfg = s.slack!
    const channel = `${name}/chat`
    const api = this.opts.syncApi ?? (this.config.board.kind === 'hosted' ? this.board!.team : undefined)
    const log = this.log.child({ agent: name })
    if (!api) {
      log.warn('slack is configured, but only a hosted Vercel board runs Board\'s Slack mirror: skipped', { slack: cfg.channel })
      return
    }
    const signal = this.abort.signal
    this.checks.push(
      (async () => {
        const board = this.config.board.name
        const first = await checkSync(api, channel, cfg, { create: true, board })
        logSync(log, name, channel, cfg, first, board)
        await watchSync(api, channel, cfg, first, { agent: name, board, log, everyMs: this.opts.syncRecheckMs ?? 60_000, signal })
      })().catch((e: unknown) => log.warn('Slack mirror check failed', { error: errorText(e) })),
    )
  }

  /** A board call at startup: an access failure becomes a `BoardAccessError` naming the fix. */
  private async boardCall<T>(f: () => Promise<T>): Promise<T> {
    try {
      return await f()
    } catch (e) {
      throw accessError(e, this.config.board) ?? e
    }
  }

  /** Logs the harness's login state once at startup, without prompting it. */
  private async checkLogin(driver: HarnessDriver, log: Logger): Promise<void> {
    try {
      const state = await driver.checkLogin(this.abort.signal)
      if (state === 'login_required')
        log.error('the harness is not logged in: runs will fail until you log in (see README, "Log in")', { harness: driver.id })
      else log.info('harness login checked', { harness: driver.id, state })
    } catch (e) {
      log.warn('could not check the harness login', { harness: driver.id, error: errorText(e) })
    }
  }

  /**
   * Readies an agent's memory recording: `<agent>/memory`, closed to everyone but the owner, then
   * a first record. One that can't be made private records nothing (a warning, not a stop).
   */
  private async startMemory(name: string, s: AgentSettings, identity: BoardIdentity, cli: ReturnType<typeof boardCli>): Promise<void> {
    const { config, log } = this
    const info = agentMemoryDir(s, config.home)
    const channel = memoryChannel(name)
    try {
      const st = await ensureMemoryChannel(this.board!.team, name, s, config.board.kind, identity, cli)
      if (st.state === 'private' && st.alsoLetIn.length) log.warn('grants also let others into the agent\'s memory channel', { agent: name, grants: st.alsoLetIn })
      log.info('recording the agent\'s memory', {
        agent: name,
        dir: info.dir,
        from: info.from,
        channel,
        privacy: st.state === 'local' ? 'local board (no locking)' : st.state === 'agent-lock' ? `the agent's lock on ${name}/` : st.state === 'made' ? 'made private' : `private (lock ${st.lock})`,
        shared: memoryShared(s),
      })
    } catch (e) {
      const access = accessError(e, config.board)
      log.warn('not recording the agent\'s memory: its channel could not be made private', { agent: name, channel, error: errorText(e, 300), ...(e instanceof Error && 'fix' in e ? { fix: (e as { fix: string }).fix } : access ? { fix: access.fix } : {}) })
      return
    }
    const recorder = new MemoryRecorder({
      agent: name,
      handle: () => this.board!.team.as(name),
      dir: info.dir,
      shared: memoryShared(s),
      log: log.child({ agent: name, component: 'memory' }),
      ...(this.opts.memoryRetry ? { retry: this.opts.memoryRetry } : {}),
    })
    // The first record waits until the agent's inbox is listening (see `supervise`).
    this.memory.set(name, recorder)
  }

  /** Stops the loops; an in-flight run is cancelled and its items stay unread. */
  async stop(): Promise<void> {
    this.log.info('stopping')
    this.abort.abort()
    await this.starting?.catch(() => {})
    await Promise.all(this.workers)
    await Promise.all(this.checks)
    await Promise.all([...this.memory.values()].map((m) => m.stop()))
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
 * While an agent cannot run (auth, limit, harness): back off, exponentially up to a cap, before
 * the next run, and tell the owner once per outage, in `<agent>/chat`. The notice comes from the
 * daemon (the agent's profile, not the model), with an idempotent ID, and says only the category.
 */
class Outage {
  private readonly agent: string
  private readonly retry: { initialMs: number; maxMs: number }
  private readonly log: Logger
  private current: { category: string; backoffMs: number; notice: string | undefined } | undefined

  constructor(agent: string, retry: { initialMs: number; maxMs: number }, log: Logger) {
    this.agent = agent
    this.retry = retry
    this.log = log
  }

  async after(r: RunResult, profile: AgentProfile, signal: AbortSignal): Promise<void> {
    if (r.status === 'deferred') {
      await sleep(Math.max(1000, r.retryAt - Date.now()), signal)
      return
    }
    if (r.status === 'unavailable') {
      const o = (this.current ??= { category: r.category, backoffMs: this.retry.initialMs, notice: undefined })
      o.category = r.category
      if (!o.notice) o.notice = await this.notify(profile, r.category, r.key)
      const wait = o.backoffMs
      o.backoffMs = Math.min(o.backoffMs * 2, this.retry.maxMs)
      this.log.warn('agent cannot run; backing off', { category: r.category, retryInMs: wait })
      await sleep(wait, signal)
      return
    }
    if (r.status === 'sent' || r.status === 'silent' || r.status === 'failed') {
      const o = this.current
      if (!o) return
      this.current = undefined
      this.log.info('agent can run again', { category: o.category })
      if (o.notice) {
        await profile.handle
          .reply(o.notice, { id: `${o.notice}-over`, text: `agentd: ${this.agent} is running again; messages that waited are being answered.` })
          .catch((e: unknown) => this.log.warn('could not post the recovery notice', { error: errorText(e) }))
      }
    }
  }

  /** The outage notice's message ID, or undefined if it could not be posted (tried again next time). */
  private async notify(profile: AgentProfile, category: 'auth' | 'limit' | 'harness', key: string): Promise<string | undefined> {
    try {
      const m = await profile.handle.post(profile.channels.chat, {
        // The same failing batch after a restart gets the same notice, not a second one.
        id: `agentd-outage-${key.slice(0, 16)}`,
        text: `agentd: ${this.agent} can't run right now: ${describeCategory(category)}. Messages to it stay unread and will be answered when it can run again; agentd keeps retrying.`,
      })
      return m.id
    } catch (e) {
      this.log.warn('could not post the outage notice', { error: errorText(e) })
      return undefined
    }
  }
}

/**
 * At startup, a `running` record is a run a crash or a shutdown interrupted. Its thread may read
 * as read even so: the agent's own reply marks the thread read up to it (board behaviour, checked
 * in Phase 1). Mark the run's first message unread again so the run repeats. A record that can
 * never repeat (no items, or its message is gone) is closed as `interrupted`; any other error is
 * the board's and is thrown, so the loop restarts after a backoff with the record still running.
 */
async function reconcile(handle: Board, records: RunRecords, log: Logger): Promise<void> {
  for (const r of await records.running()) {
    const fields = { run: r.key.slice(0, 12), thread: r.thread }
    const first = r.items[0]
    try {
      if (!first) throw new Error('the record lists no items')
      await handle.inbox.mark(first, { unread: true })
      log.info('interrupted run will repeat', fields)
    } catch (e) {
      if (first && (e as { code?: unknown }).code !== 'message_not_found') throw e
      log.warn('interrupted run cannot repeat; closing it', { ...fields, error: errorText(e) })
      await records.settle(r, { status: 'interrupted', sends: 0, reason: 'gone', error: errorText(e, 200) })
    }
  }
}
