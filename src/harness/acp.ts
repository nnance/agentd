// A generic ACP harness driver: one agent process per session (per run), JSON-RPC over stdio.
import { spawn, type ChildProcess } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import type { Logger } from '../log.ts'
import { errorText } from '../log.ts'
import { VERSION } from '../version.ts'
import { harnessEnv } from './env.ts'
import type { HarnessDriver, HarnessSession, OpenRequest } from './types.ts'

export interface AcpDriverOptions {
  id: string
  contextFile: HarnessDriver['contextFile']
  command: string
  args: string[]
  log: Logger
  /** The environment before stripping; the daemon's by default. */
  env?: NodeJS.ProcessEnv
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
  async checkLogin(): Promise<'ok' | 'login_required' | 'unknown'> {
    const s = await this.spawn(process.cwd(), { onUpdate() {}, onPermission: async () => ({ outcome: { outcome: 'cancelled' } }) })
    try {
      return await this.bounded(
        (async () => {
          const init = await this.initialize(s)
          const caps = init.agentCapabilities as { auth?: { status?: unknown } } | undefined
          if (!caps?.auth?.status) return 'unknown' as const
          const st = await s.conn.agent.request<{ state?: string }>('auth/status', {})
          return st.state === 'authenticated' ? ('ok' as const) : st.state ? ('login_required' as const) : ('unknown' as const)
        })(),
      )
    } catch {
      return 'unknown'
    } finally {
      await s.stop()
    }
  }

  async open(req: OpenRequest): Promise<HarnessSession> {
    let replaying = false
    const s = await this.spawn(req.cwd, {
      onUpdate: (u) => {
        if (!replaying) req.onUpdate(u)
      },
      onPermission: req.onPermission,
    })
    try {
      return await this.bounded(
        (async () => {
          const init = await this.initialize(s)
          const caps = init.agentCapabilities ?? {}
          const systemPrompt = caps.sessionCapabilities?.systemPrompt
            ? { mode: 'append' as const, content: [{ type: 'text' as const, text: req.systemPrompt }] }
            : undefined
          const base: acp.NewSessionRequest = { cwd: req.cwd, mcpServers: req.mcpServers, ...(systemPrompt ? { systemPrompt } : {}) }
          const log = this.o.log
          let sessionId: string | undefined
          if (req.sessionId && caps.sessionCapabilities?.resume) {
            try {
              await s.conn.agent.request(acp.methods.agent.session.resume, { sessionId: req.sessionId, ...base })
              sessionId = req.sessionId
            } catch (e) {
              log.warn('session/resume failed', { session: req.sessionId, error: errorText(e) })
            }
          }
          if (req.sessionId && !sessionId && caps.loadSession) {
            replaying = true // load replays history as updates: the run doesn't want them
            try {
              await s.conn.agent.request(acp.methods.agent.session.load, { sessionId: req.sessionId, ...base })
              sessionId = req.sessionId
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
          }
          if (req.model) await this.setModel(s, sessionId, req.model)
          return this.session(s, init, sessionId, resumed)
        })(),
        req.signal,
      )
    } catch (e) {
      await s.stop()
      throw e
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
      const t = setTimeout(() => (done(), reject(new Error(`harness did not open a session within ${ms} ms`))), ms)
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

  private async setModel(s: Spawned, sessionId: string, model: string) {
    try {
      await s.conn.agent.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: 'model', value: model })
    } catch (e) {
      this.o.log.warn('could not set model', { error: errorText(e) })
    }
  }

  private session(s: Spawned, init: acp.InitializeResponse, sessionId: string, resumed: boolean): HarnessSession {
    const closeSession = Boolean(init.agentCapabilities?.sessionCapabilities?.close)
    let closed = false
    return {
      sessionId,
      resumed,
      prompt: async (text) => {
        // If the process dies mid-turn, the request never answers: end it with the connection.
        const res = await Promise.race([
          s.conn.agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text }] }),
          s.conn.closed.then(() => {
            throw new Error('harness process ended during the turn')
          }),
        ])
        return { stopReason: res.stopReason }
      },
      cancel: async () => {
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
    const child = spawn(this.o.command, this.o.args, { cwd, env: harnessEnv(this.o.env), stdio: ['pipe', 'pipe', 'pipe'], detached: true })
    const spawned = new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    child.stderr!.on('data', (d: Buffer) => log.debug('harness stderr', { pid: child.pid, bytes: d.length }))
    const exited = new Promise<void>((r) => child.once('exit', () => r()))
    child.once('exit', (code, sig) => log.debug('harness exited', { pid: child.pid, code, signal: sig }))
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
        conn.close()
        child.stdin!.end()
        if (child.exitCode === null && child.signalCode === null) {
          if (!(await withTimeout(exited, this.o.closeTimeoutMs ?? 2000).then(() => true, () => false))) child.kill('SIGKILL')
        }
        killGroup()
      })())
    return { child, conn, stop }
  }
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
