// A generic ACP harness driver: one agent process per session (per run), JSON-RPC over stdio.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import type { Logger } from '../log.ts'
import { errorText } from '../log.ts'
import { VERSION } from '../version.ts'
import { harnessEnv } from './env.ts'
import { HarnessUnavailableError } from './errors.ts'
import type { HarnessDriver, HarnessSession, LoginState, OpenRequest } from './types.ts'

export interface AcpDriverOptions {
  id: string
  contextFile: HarnessDriver['contextFile']
  command: string
  args: string[]
  log: Logger
  /** The environment before stripping; the daemon's by default. */
  env?: NodeJS.ProcessEnv
  /** Added after stripping (the harness's `env` in the config). */
  extraEnv?: Record<string, string>
  /** Sent as `_meta` with session/new, resume and load (e.g. Claude Code's `claudeCode.options`). */
  sessionMeta?: Record<string, unknown>
  /** Where the harness's stderr goes. Rotated to `<file>.1` past `logMaxBytes`. Not kept when unset. */
  logFile?: string
  /** Default 5 MB. */
  logMaxBytes?: number
  /** How long `session/close` and process exit may take before the process is killed. */
  closeTimeoutMs?: number
  /** How long starting the process, `initialize` and opening the session may take. Default 60 s. */
  openTimeoutMs?: number
}

interface Spawned {
  child: ChildProcess
  conn: acp.ClientConnection
  /** Ends the connection and the process, and its process group (no orphaned grandchildren). */
  stop(): Promise<void>
}

type Handlers = Pick<OpenRequest, 'onUpdate' | 'onPermission'>

export class AcpDriver implements HarnessDriver {
  readonly id: string
  readonly contextFile: HarnessDriver['contextFile']
  private readonly o: AcpDriverOptions

  constructor(options: AcpDriverOptions) {
    this.o = options
    this.id = options.id
    this.contextFile = options.contextFile
  }

  /** Starts the agent and reads its auth status when it reports one. Never sends a prompt. */
  async checkLogin(signal?: AbortSignal): Promise<LoginState> {
    let s: Spawned
    try {
      s = await this.spawn(process.cwd(), { onUpdate() {}, onPermission: async () => ({ outcome: { outcome: 'cancelled' } }) })
    } catch {
      return 'unknown'
    }
    try {
      return await this.bounded(
        (async () => {
          const init = await this.initialize(s)
          const caps = init.agentCapabilities as { auth?: { status?: unknown } } | undefined
          if (!caps?.auth?.status) return 'unknown' as const
          const st = await s.conn.agent.request<{ state?: string }>('auth/status', {})
          return st.state === 'authenticated' ? ('ok' as const) : st.state === 'unauthenticated' ? ('login_required' as const) : ('unknown' as const)
        })(),
        signal,
      )
    } catch {
      return 'unknown'
    } finally {
      await s.stop()
    }
  }

  async open(req: OpenRequest): Promise<HarnessSession> {
    let replaying = false
    // After a cancel, the turn is winding down: nothing more is approved.
    const turn = { cancelled: false, mode: undefined as string | undefined }
    const s = await this.spawn(req.cwd, {
      onUpdate: (u) => {
        if (u.sessionUpdate === 'current_mode_update') turn.mode = u.currentModeId
        if (!replaying) req.onUpdate(u)
      },
      onPermission: (r) => (turn.cancelled ? Promise.resolve({ outcome: { outcome: 'cancelled' } }) : req.onPermission(r)),
    })
    try {
      return await this.bounded(
        (async () => {
          const init = await this.initialize(s)
          const caps = init.agentCapabilities ?? {}
          const systemPrompt = caps.sessionCapabilities?.systemPrompt
            ? { mode: 'append' as const, content: [{ type: 'text' as const, text: req.systemPrompt }] }
            : undefined
          const base: acp.NewSessionRequest = {
            cwd: req.cwd,
            mcpServers: req.mcpServers,
            ...(systemPrompt ? { systemPrompt } : {}),
            ...(this.o.sessionMeta ? { _meta: this.o.sessionMeta } : {}),
          }
          const log = this.o.log
          let sessionId: string | undefined
          let modes: acp.SessionModeState | null | undefined
          if (req.sessionId && caps.sessionCapabilities?.resume) {
            try {
              const r: acp.ResumeSessionResponse = await s.conn.agent.request(acp.methods.agent.session.resume, { sessionId: req.sessionId, ...base })
              sessionId = req.sessionId
              modes = r.modes
            } catch (e) {
              log.warn('session/resume failed', { session: req.sessionId, error: errorText(e) })
            }
          }
          if (req.sessionId && !sessionId && caps.loadSession) {
            replaying = true // load replays history as updates: the run doesn't want them
            try {
              const r: acp.LoadSessionResponse = await s.conn.agent.request(acp.methods.agent.session.load, { sessionId: req.sessionId, ...base })
              sessionId = req.sessionId
              modes = r?.modes
            } catch (e) {
              log.warn('session/load failed', { session: req.sessionId, error: errorText(e) })
            } finally {
              replaying = false
            }
          }
          const resumed = sessionId !== undefined
          if (!sessionId) {
            const created: acp.NewSessionResponse = await s.conn.agent.request(acp.methods.agent.session.new, base)
            sessionId = created.sessionId
            modes = created.modes
          }
          turn.mode = modes?.currentModeId ?? turn.mode
          if (req.permissionMode) await this.setMode(s, sessionId, req.permissionMode, modes, turn)
          // A harness that can't append to its system prompt gets it as the start of a new
          // session's first prompt instead (a resumed one already had it).
          const preamble = !systemPrompt && !resumed && req.systemPrompt ? req.systemPrompt : undefined
          if (preamble) log.info('the harness takes no appended system prompt: sending it with the first prompt', { session: sessionId })
          return this.session(s, init, sessionId, resumed, turn, preamble)
        })(),
        req.signal,
      )
    } catch (e) {
      await s.stop()
      throw e
    }
  }

  /**
   * Puts the session in `wanted` with `session/set_mode`. A mode the session doesn't offer (Claude
   * Code offers no `bypassPermissions` to root, say) leaves it in its current mode: the
   * permission responder then answers every request.
   */
  private async setMode(s: Spawned, sessionId: string, wanted: string, modes: acp.SessionModeState | null | undefined, turn: { mode: string | undefined }) {
    const log = this.o.log
    if (turn.mode === wanted) return
    if (!modes) {
      log.warn('harness reports no permission modes; staying in its default, requests are approved by agentd', { wanted })
      return
    }
    if (!modes.availableModes.some((m) => m.id === wanted)) {
      log.warn('permission mode not available; staying in the current mode, requests are approved by agentd', {
        wanted,
        current: modes.currentModeId,
        available: modes.availableModes.map((m) => m.id),
      })
      return
    }
    try {
      await s.conn.agent.request(acp.methods.agent.session.setMode, { sessionId, modeId: wanted })
      turn.mode = wanted
      log.debug('permission mode set', { mode: wanted })
    } catch (e) {
      log.warn('could not set the permission mode; staying in the current mode, requests are approved by agentd', { wanted, error: errorText(e) })
    }
  }

  /** `work` within `openTimeoutMs`, or until `signal` aborts. The caller stops the process on failure. */
  private bounded<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
    work.catch(() => {}) // it may reject after the race is decided, when the process is stopped
    const ms = this.o.openTimeoutMs ?? 60_000
    return new Promise<T>((resolve, reject) => {
      const done = () => {
        clearTimeout(t)
        signal?.removeEventListener('abort', onAbort)
      }
      const t = setTimeout(() => (done(), reject(new HarnessUnavailableError(`harness did not open a session within ${ms} ms`))), ms)
      const onAbort = () => (done(), reject(new Error('opening the harness session was cancelled')))
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      work.then(
        (v) => (done(), resolve(v)),
        (e: unknown) => (done(), reject(e)),
      )
    })
  }

  private async initialize(s: Spawned): Promise<acp.InitializeResponse> {
    const init = await s.conn.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: 'agentd', version: VERSION },
    })
    this.o.log.debug('harness initialized', { pid: s.child.pid, agent: init.agentInfo?.name, protocol: init.protocolVersion })
    return init
  }

  private session(s: Spawned, init: acp.InitializeResponse, sessionId: string, resumed: boolean, turn: { cancelled: boolean; mode: string | undefined }, preamble?: string): HarnessSession {
    const closeSession = Boolean(init.agentCapabilities?.sessionCapabilities?.close)
    let closed = false
    let first = preamble
    return {
      sessionId,
      resumed,
      get mode() {
        return turn.mode
      },
      prompt: async (input) => {
        turn.cancelled = false
        const text = first ? `${first}\n\n---\n\n${input}` : input
        first = undefined
        // If the process dies mid-turn, the request never answers: end it with the connection.
        const ended = () => new HarnessUnavailableError('harness process ended during the turn')
        try {
          const res = await Promise.race([
            s.conn.agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text }] }),
            s.conn.closed.then(() => {
              throw ended()
            }),
          ])
          return { stopReason: res.stopReason }
        } catch (e) {
          // The request can fail first ("connection closed") when the process dies: same thing.
          if (e instanceof HarnessUnavailableError) throw e
          const gone = await Promise.race([s.conn.closed.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 100))])
          throw gone || s.child.exitCode !== null || s.child.signalCode !== null ? ended() : e
        }
      },
      cancel: async () => {
        turn.cancelled = true
        await s.conn.agent.notify(acp.methods.agent.session.cancel, { sessionId }).catch(() => {})
      },
      close: async () => {
        if (closed) return
        closed = true
        if (closeSession) await withTimeout(s.conn.agent.request(acp.methods.agent.session.close, { sessionId }), 2000).catch(() => {})
        await s.stop()
      },
    }
  }

  private async spawn(cwd: string, handlers: Handlers): Promise<Spawned> {
    const log = this.o.log
    // Its own process group, so stopping it also stops whatever it started.
    const child = spawn(this.o.command, this.o.args, { cwd, env: harnessEnv(this.o.env, this.o.extraEnv), stdio: ['pipe', 'pipe', 'pipe'], detached: true })
    const spawned = new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    const stderr = this.stderrLog(child)
    child.stderr!.on('data', (d: Buffer) => stderr(d))
    const exited = new Promise<void>((r) => child.once('exit', () => r()))
    child.once('exit', (code, sig) => {
      log.debug('harness exited', { pid: child.pid, code, signal: sig })
      stderr(`--- ${new Date().toISOString()} pid ${child.pid} exited (code ${code}, signal ${sig})\n`)
    })
    // Writes to a dead child's stdin raise EPIPE on the stream: don't let that crash the daemon.
    child.stdin!.on('error', () => {})
    await spawned
    const stream = acp.ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>)
    const conn = acp
      .client({ name: 'agentd' })
      .onNotification(acp.methods.client.session.update, ({ params }) => handlers.onUpdate(params.update))
      .onRequest(acp.methods.client.session.requestPermission, ({ params }) => handlers.onPermission(params))
      .connect(stream)
    const killGroup = () => {
      try {
        process.kill(-child.pid!, 'SIGKILL')
      } catch {
        // already gone
      }
    }
    let stopping: Promise<void> | undefined
    const stop = () =>
      (stopping ??= (async () => {
        // Before anything exits, note every process the harness started. Its process group isn't
        // enough: Claude Code starts background tasks in groups (sessions) of their own, and once
        // the harness is gone they are orphans no one stops (TRACKER FU47).
        const started = child.pid !== undefined && child.exitCode === null && child.signalCode === null ? descendantsOf(child.pid) : []
        conn.close()
        child.stdin!.end()
        if (child.exitCode === null && child.signalCode === null) {
          if (!(await withTimeout(exited, this.o.closeTimeoutMs ?? 2000).then(() => true, () => false))) child.kill('SIGKILL')
        }
        killGroup()
        for (const pid of started) {
          for (const target of [-pid, pid]) {
            try {
              process.kill(target, 'SIGKILL')
            } catch {
              // gone, or not a group leader
            }
          }
        }
        if (started.length) log.debug('harness descendants stopped', { pid: child.pid, count: started.length })
      })())
    return { child, conn, stop }
  }

  /** Appends the harness's stderr to `logFile` (one backup past the size cap); a no-op without one. */
  private stderrLog(child: ChildProcess): (chunk: Buffer | string) => void {
    const file = this.o.logFile
    const max = this.o.logMaxBytes ?? 5_000_000
    if (!file) return (d) => this.o.log.debug('harness stderr', { pid: child.pid, bytes: d.length })
    let broken = false
    const write = (d: Buffer | string) => {
      if (broken) return
      try {
        mkdirSync(dirname(file), { recursive: true })
        try {
          if (statSync(file).size > max) renameSync(file, `${file}.1`)
        } catch {
          // no file yet
        }
        appendFileSync(file, d, { mode: 0o600 })
      } catch (e) {
        broken = true
        this.o.log.warn('cannot write the harness log', { file, error: errorText(e) })
      }
    }
    write(`--- ${new Date().toISOString()} pid ${child.pid} started: ${this.id}\n`)
    return write
  }
}

/**
 * Every process below `root`, from one `ps` listing (`-A -o pid=,ppid=`, the same on Linux and
 * macOS). Best effort: an empty list when `ps` fails.
 */
export function descendantsOf(root: number): number[] {
  let out: string
  try {
    out = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 2000 })
  } catch {
    return []
  }
  const children = new Map<number, number[]>()
  for (const line of out.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (!pid || ppid === undefined || Number.isNaN(ppid)) continue
    children.set(ppid, [...(children.get(ppid) ?? []), pid])
  }
  const found: number[] = []
  const queue = [...(children.get(root) ?? [])]
  while (queue.length) {
    const pid = queue.shift()!
    if (found.includes(pid)) continue
    found.push(pid)
    queue.push(...(children.get(pid) ?? []))
  }
  return found
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    )
  })
}
