// The typing status (the run's acknowledgement) over every way a run ends, on a local() board with
// a recorder in front of the agent's handle. Board 0.81 has no call that takes a status down: in
// Slack it goes when the app posts, or after about two minutes, and any typing call sets it again.
// So the rules checked here: nothing is set after the run's last send or after its turns end; a
// thread no platform shows ends with a one-second lease; a mirrored one gets no call at the end.
import { join } from 'node:path'
import { rmSync, writeFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { board, type Board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { parseConfig } from '../src/config/index.ts'
import { Daemon, type DaemonOptions } from '../src/daemon.ts'
import { createLogger, silentLogger } from '../src/log.ts'
import { mockLog, repliesBy, runRecords, tempDir, testConfig, unreadCount, waitFor, type MockMode, type TestConfigOptions } from './helpers.ts'

const AGENT = 'board:client:assistant'
let cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanup.reverse()) await c()
  cleanup = []
})

type Call = { kind: 'set' | 'clear' | 'send'; at: number; thread?: string; status?: string; lease?: number }

/**
 * The team, with typing calls on the agent's handle recorded (when each was made). `targets` stands
 * in for the platform threads a typing call answers (Slack, through Board's mirror).
 */
function recorded(team: Board, agent: string, targets: string[]) {
  const calls: Call[] = []
  const wrap = (h: Board): Board =>
    new Proxy(h, {
      get(target, prop) {
        const v = Reflect.get(target, prop) as unknown
        if (typeof v !== 'function') return v
        if (prop === 'typing')
          return async (thread: string, status?: string, o?: { lease?: number }) => {
            calls.push({ kind: o?.lease === 1 && status === undefined ? 'clear' : 'set', at: Date.now(), thread, ...(status !== undefined ? { status } : {}), ...(o?.lease !== undefined ? { lease: o.lease } : {}) })
            await (v as Board['typing']).call(target, thread, status, o)
            return targets
          }
        return (v as (...a: unknown[]) => unknown).bind(target)
      },
    })
  const proxy = new Proxy(team, {
    get(target, prop) {
      const v = Reflect.get(target, prop) as unknown
      // The agent's own handle only (records, typing); the model's (`as(agent, { can })`) as is.
      if (prop === 'as') return (name: string, o?: Parameters<Board['as']>[1]) => (o ? target.as(name, o) : name === agent ? wrap(target.as(name)) : target.as(name))
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v
    },
  })
  return { proxy, calls }
}

/** The typing calls with the agent's sends in `assistant/chat` among them, in time order (a tie: the call first). */
async function timeline(team: Board, calls: Call[]): Promise<Call[]> {
  const page = await team.channel('assistant/chat').messages({ limit: 100 })
  const all = [...page.messages]
  for (const m of page.messages) if (!m.re) all.push(...(await team.thread(m.id)).replies)
  const sends: Call[] = [...new Map(all.filter((m) => m.by.actor === AGENT).map((m) => [m.id, { kind: 'send' as const, at: Date.parse(m.createdAt) }])).values()]
  return [...calls, ...sends].sort((a, b) => a.at - b.at || (a.kind === 'send' ? 1 : 0) - (b.kind === 'send' ? 1 : 0))
}

async function setup(opts: { mode?: MockMode; config?: TestConfigOptions; targets?: string[]; daemon?: Partial<DaemonOptions> } = {}) {
  const dir = tempDir()
  const backend = local({ dir: join(dir, 'board') })
  const team: Board = board({ backend })
  const keepAlive = setInterval(() => {}, 1000)
  const { proxy, calls } = recorded(team, 'assistant', opts.targets ?? [])
  const daemons: Daemon[] = []
  cleanup.push(async () => {
    for (const d of daemons) await d.stop()
    clearInterval(keepAlive)
    await backend.close()
  })
  const start = async () => {
    const d = new Daemon(parseConfig(testConfig(dir, { ...(opts.mode ? { mode: opts.mode } : {}), ...opts.config })), {
      log: process.env.TYPING_DEBUG ? createLogger({}) : silentLogger,
      board: { team: proxy, close: async () => {} },
      cancelGraceMs: 500,
      retry: { initialMs: 50, maxMs: 200 },
      // Renewals every 50 ms, so a renewal racing the reply or the end of the run would show.
      typing: { everyMs: 50, quietAfterSendMs: 60_000 },
      ...opts.daemon,
    })
    daemons.push(d)
    await d.start()
    return d
  }
  const daemon = await start()
  return { dir, team, owner: team.as('owner'), calls, daemon, start }
}

const settled = async (team: Board, status: string) => waitFor(async () => (await runRecords(team, 'assistant')).some((l) => l['agentd.status'] === status), `${status} record`)
/** Long enough for several renewals: a call after the run's end would be recorded by now. */
const settle = () => new Promise((r) => setTimeout(r, 300))

/** Nothing set after the agent's last send. */
async function nothingSetAfterSends(team: Board, calls: Call[]) {
  const t = await timeline(team, calls)
  const lastSend = t.findLastIndex((c) => c.kind === 'send')
  expect(lastSend).toBeGreaterThanOrEqual(0)
  expect(t.slice(lastSend + 1).filter((c) => c.kind === 'set')).toEqual([])
  return t
}

describe('typing status', () => {
  it('sent, unmirrored: set first, nothing set after the reply, and it ends with a one-second lease', async () => {
    const { team, owner, calls } = await setup()
    const root = await owner.post('assistant/chat', 'hello')
    await settled(team, 'sent')
    await settle()
    expect(await repliesBy(team, root.id, AGENT)).toHaveLength(1)
    expect(calls[0]).toMatchObject({ kind: 'set', thread: root.id, status: 'thinking…' })
    await nothingSetAfterSends(team, calls)
    expect(calls.at(-1)).toMatchObject({ kind: 'clear', thread: root.id, lease: 1 })
  })

  it('sent, mirrored (Slack): the reply takes it down, and no typing call follows it (one would show it again)', async () => {
    const { team, owner, calls } = await setup({ targets: ['slack:C0123:1727000000.123456'] })
    await owner.post('assistant/chat', 'hello')
    await settled(team, 'sent')
    await settle()
    expect(calls[0]?.kind).toBe('set')
    expect(calls.some((c) => c.kind === 'clear')).toBe(false)
    expect((await timeline(team, calls)).at(-1)?.kind).toBe('send')
  })

  it('a reply, then the model keeps working: shown again only after the quiet time, and never after the turn ends', async () => {
    // 3.6 s of turn: enough after the reply for the quiet time to pass on a slow runner.
    const { team, owner, calls } = await setup({ mode: 'reply-then-hang', config: { runMinutes: 0.06 }, daemon: { typing: { everyMs: 50, quietAfterSendMs: 300 } } })
    await owner.post('assistant/chat', 'hello')
    await settled(team, 'failed') // the time limit, after its reply
    await settle()
    const t = await timeline(team, calls)
    const send = t.findIndex((c) => c.kind === 'send')
    expect(send).toBeGreaterThan(0)
    // None right after the reply; shown again only after the quiet time, while the turn still ran
    // (about 3.6 s); ended at the end.
    const again = t.slice(send + 1).filter((c) => c.kind === 'set')
    expect(again.length).toBeGreaterThan(0)
    expect(again[0]!.at - t[send]!.at).toBeGreaterThanOrEqual(300)
    expect(calls.at(-1)?.kind).toBe('clear')
  })

  it('a reply, then the model keeps working, mirrored: no call after the turn ends', async () => {
    const { team, owner, calls } = await setup({ mode: 'reply-then-hang', config: { runMinutes: 0.02 }, targets: ['slack:C1:1.2'] })
    await owner.post('assistant/chat', 'hello')
    await settled(team, 'failed')
    const n = calls.length
    await settle()
    expect(calls.length).toBe(n)
    await nothingSetAfterSends(team, calls)
  })

  for (const [mode, status, runMinutes] of [
    ['silent', 'silent', 1],
    ['hang', 'failed', 0.01],
  ] as const) {
    it(`${status} (${mode}): ends with a one-second lease, nothing after it`, async () => {
      const { team, owner, calls } = await setup({ mode, config: { runMinutes } })
      const root = await owner.post('assistant/chat', 'hello')
      await settled(team, status)
      await settle()
      expect(calls[0]?.kind).toBe('set')
      expect(calls.at(-1)).toMatchObject({ kind: 'clear', thread: root.id, lease: 1 })
      expect(calls.filter((c) => c.kind === 'clear')).toHaveLength(1)
    })
  }

  it('the follow-up path: one status across both turns, ended after the follow-up', async () => {
    const { dir, team, owner, calls } = await setup({ mode: 'unsent-text' })
    await owner.post('assistant/chat', 'hello')
    await settled(team, 'sent')
    await settle()
    expect(mockLog(dir).some((e) => e.event === 'follow-up')).toBe(true)
    await nothingSetAfterSends(team, calls)
    expect(calls.at(-1)?.kind).toBe('clear')
    expect(calls.filter((c) => c.kind === 'clear')).toHaveLength(1)
  })

  it('an outage (usage limit): ended before the backoff, and each attempt ends its own', async () => {
    const dir0 = tempDir()
    const failFile = join(dir0, 'fail')
    writeFileSync(failFile, '')
    const { team, owner, calls } = await setup({ config: { flags: ['--fail', 'quota', '--fail-file', failFile] }, daemon: { outageRetry: { initialMs: 1500, maxMs: 1500 } } })
    await owner.post('assistant/chat', 'hello')
    await settled(team, 'failed')
    await settle()
    expect(calls.at(-1)?.kind).toBe('clear')
    expect(await unreadCount(team, 'assistant')).toBe(1)
    rmSync(failFile)
    await settled(team, 'sent')
    await settle()
    await nothingSetAfterSends(team, calls)
    expect(calls.at(-1)?.kind).toBe('clear')
  })

  it('shutdown mid-run: ended by the stop, nothing after it', async () => {
    const { dir, team, owner, calls, daemon } = await setup({ mode: 'hang' })
    await owner.post('assistant/chat', 'hello')
    await waitFor(() => mockLog(dir).some((e) => e.event === 'hanging'), 'hanging')
    await daemon.stop()
    const n = calls.length
    await settle()
    expect(calls.length).toBe(n)
    expect(calls.at(-1)?.kind).toBe('clear')
    expect((await runRecords(team, 'assistant')).some((l) => l['agentd.status'] === 'running')).toBe(true)
  })

  it('no typing at all for a batch the trust gate skips, or one held by the hourly cap', async () => {
    const { team, calls } = await setup({ config: { agent: { sendsPerHour: 1, respondWhen: 'mention' } } })
    // In mention mode, a message that doesn't address the agent is skipped by the gate.
    const owner = team.as('owner')
    await owner.post('assistant/chat', 'a note to self')
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'skipped and read')
    await settle()
    expect(calls).toEqual([])
    // One send allowed an hour: the second batch waits at the cap, with no typing.
    await owner.post('assistant/chat', '@assistant first')
    await settled(team, 'sent')
    await settle()
    const n = calls.length
    await owner.post('assistant/chat', '@assistant second')
    await settle()
    await settle()
    expect(await unreadCount(team, 'assistant')).toBe(1)
    expect(calls.length).toBe(n)
  })
}, 60_000)
