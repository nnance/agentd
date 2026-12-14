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
}

interface Connected {
  child: ChildProcess
  conn: acp.ClientConnection
  init: acp.InitializeResponse
  stop(): Promise<void>
}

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
    const c = await this.connect(process.cwd(), { onUpdate() {}, onPermission: async () => ({ outcome: { outcome: 'cancelled' } }) })
    try {
      const caps = c.init.agentCapabilities as { auth?: { status?: unknown } } | undefined
      if (!caps?.auth?.status) return 'unknown'
      const s = await c.conn.agent.request<{ state?: string }>('auth/status', {})
      return s.state === 'authenticated' ? 'ok' : s.state ? 'login_required' : 'unknown'
    } catch {
      return 'unknown'
    } finally {
      await c.stop()
    }
  }

  async open(req: OpenRequest): Promise<HarnessSession> {
    let replaying = false
    const c = await this.connect(req.cwd, {
      onUpdate: (u) => {
        if (!replaying) req.onUpdate(u)
      },
      onPermission: req.onPermission,
    })
    try {
      const caps = c.init.agentCapabilities ?? {}
      const systemPrompt = caps.sessionCapabilities?.systemPrompt
        ? { mode: 'append' as const, content: [{ type: 'text' as const, text: req.systemPrompt }] }
        : undefined
      const base: acp.NewSessionRequest = { cwd: req.cwd, mcpServers: req.mcpServers, ...(systemPrompt ? { systemPrompt } : {}) }
      const log = this.o.log
      let sessionId: string | undefined
      if (req.sessionId && caps.sessionCapabilities?.resume) {
        try {
          await c.conn.agent.request(acp.methods.agent.session.resume, { sessionId: req.sessionId, ...base })
          sessionId = req.sessionId
        } catch (e) {
          log.warn('session/resume failed', { session: req.sessionId, error: errorText(e) })
        }
      }
      if (req.sessionId && !sessionId && caps.loadSession) {
        replaying = true // load replays history as updates: the run doesn't want them
        try {
          await c.conn.agent.request(acp.methods.agent.session.load, { sessionId: req.sessionId, ...base })
          sessionId = req.sessionId
        } catch (e) {
          log.warn('session/load failed', { session: req.sessionId, error: errorText(e) })
        } finally {
          replaying = false
        }
      }
      const resumed = sessionId !== undefined
      if (!sessionId) {
        const created: acp.NewSessionResponse = await c.conn.agent.request(acp.methods.agent.session.new, base)
        sessionId = created.sessionId
      }
      if (req.model) await this.setModel(c, sessionId, req.model)
      return this.session(c, sessionId, resumed)
    } catch (e) {
      await c.stop()
      throw e
    }
  }

  private async setModel(c: Connected, sessionId: string, model: string) {
    try {
      await c.conn.agent.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: 'model', value: model })
    } catch (e) {
      this.o.log.warn('could not set model', { error: errorText(e) })
    }
  }

  private session(c: Connected, sessionId: string, resumed: boolean): HarnessSession {
    const closeSession = Boolean(c.init.agentCapabilities?.sessionCapabilities?.close)
    let closed = false
    return {
      sessionId,
      resumed,
      prompt: async (text) => {
        // If the process dies mid-turn, the request never answers: end it with the connection.
        const res = await Promise.race([
          c.conn.agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text }] }),
          c.conn.closed.then(() => {
            throw new Error('harness process ended during the turn')
          }),
        ])
        return { stopReason: res.stopReason }
      },
      cancel: async () => {
        await c.conn.agent.notify(acp.methods.agent.session.cancel, { sessionId }).catch(() => {})
      },
      close: async () => {
        if (closed) return
        closed = true
        if (closeSession) await withTimeout(c.conn.agent.request(acp.methods.agent.session.close, { sessionId }), 2000).catch(() => {})
        await c.stop()
      },
    }
  }

  private async connect(cwd: string, handlers: Pick<OpenRequest, 'onUpdate' | 'onPermission'>): Promise<Connected> {
    const log = this.o.log
    const child = spawn(this.o.command, this.o.args, { cwd, env: harnessEnv(this.o.env), stdio: ['pipe', 'pipe', 'pipe'] })
    const spawned = new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    child.stderr!.on('data', (d: Buffer) => log.debug('harness stderr', { pid: child.pid, bytes: d.length }))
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
    const stop = async () => {
      conn.close()
      child.stdin!.end()
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((r) => child.once('exit', () => r()))
        if (!(await withTimeout(exited, this.o.closeTimeoutMs ?? 2000).then(() => true, () => false))) child.kill('SIGKILL')
      }
    }
    try {
      const init = await conn.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'agentd', version: VERSION },
      })
      log.debug('harness initialized', { pid: child.pid, agent: init.agentInfo?.name, protocol: init.protocolVersion })
      return { child, conn, init, stop }
    } catch (e) {
      await stop()
      throw e
    }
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
