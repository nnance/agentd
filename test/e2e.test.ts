// End-to-end in one process: a real daemon on a local board, the mock agent as the harness.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { board, type Board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { parseConfig } from '../src/config/index.ts'
import { Daemon, type DaemonOptions } from '../src/daemon.ts'
import { AcpDriver } from '../src/harness/acp.ts'
import type { HarnessDriver } from '../src/harness/types.ts'
import { RunRecords } from '../src/runs/records.ts'
import { registerSchemas } from '../src/board/gateway.ts'
import { silentLogger } from '../src/log.ts'
import { mockLog, repliesBy, runRecords, tempDir, testConfig, unreadCount, waitFor, type MockMode } from './helpers.ts'

const AGENT = 'board:client:assistant'
let cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanup.reverse()) await c()
  cleanup = []
})

async function startDaemon(opts: { mode?: MockMode; runMinutes?: number; sendsPerRun?: number; debounceMs?: number } = {}) {
  const dir = tempDir()
  const backend = local({ dir: join(dir, 'board') })
  const team: Board = board({ backend })
  const keepAlive = setInterval(() => {}, 1000)
  const daemon = new Daemon(parseConfig(testConfig(dir, opts)), { log: silentLogger, board: { team, close: async () => {} }, cancelGraceMs: 500 })
  await daemon.start()
  cleanup.push(async () => {
    await daemon.stop()
    clearInterval(keepAlive)
    await backend.close()
  })
  return { dir, team, daemon, owner: team.as('owner') }
}

describe('daemon end to end (mock agent)', () => {
  it('A: a post in <agent>/chat gets exactly one reply in its thread, and is marked read', async () => {
    const { dir, team, owner } = await startDaemon()
    const root = await owner.post('assistant/chat', 'hello there')
    const replies = await waitFor(async () => {
      const r = await repliesBy(team, root.id, AGENT)
      return r.length > 0 && r
    }, 'a reply')
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'items read')
    await waitFor(async () => (await runRecords(team, 'assistant')).some((l) => l['agentd.status'] === 'sent'), 'record sent')
    expect(replies.map((m) => m.text)).toEqual(['ack: hello there'])
    await new Promise((r) => setTimeout(r, 300))
    expect(await repliesBy(team, root.id, AGENT)).toHaveLength(1)
    // The prompt is a pointer, not the content; the system prompt was appended.
    const log = mockLog(dir)
    const prompt = log.find((e) => e.event === 'prompt')!
    expect(prompt.text).toContain(`Thread: #${root.id}`)
    expect(prompt.text).not.toContain('hello there')
    expect(log.find((e) => e.event === 'new')!.systemPrompt).toContain('board')
  })

  it('C: a second message in the same thread resumes the same session', async () => {
    const { dir, team, owner } = await startDaemon()
    const root = await owner.post('assistant/chat', 'first')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'first reply')
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'items read')
    await owner.reply(root.id, 'second')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 2, 'second reply')
    const log = mockLog(dir)
    const prompts = log.filter((e) => e.event === 'prompt')
    expect(prompts).toHaveLength(2)
    expect(prompts[1]!.sessionId).toBe(prompts[0]!.sessionId)
    expect(log.filter((e) => e.event === 'new')).toHaveLength(1)
    expect(log.filter((e) => e.event === 'resume').map((e) => e.sessionId)).toEqual([prompts[0]!.sessionId])
    // A different thread gets its own session.
    const other = await owner.post('assistant/chat', 'another topic')
    await waitFor(async () => (await repliesBy(team, other.id, AGENT)).length === 1, 'reply in other thread')
    const third = mockLog(dir).filter((e) => e.event === 'prompt')[2]!
    expect(third.sessionId).not.toBe(prompts[0]!.sessionId)
  })

  it('silent: no reply, run recorded silent, items read', async () => {
    const { team, owner } = await startDaemon({ mode: 'silent' })
    const root = await owner.post('assistant/chat', 'fyi only')
    await waitFor(async () => (await runRecords(team, 'assistant')).some((l) => l['agentd.status'] === 'silent'), 'silent record')
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'items read')
    expect(await repliesBy(team, root.id, AGENT)).toHaveLength(0)
  })

  it('run timeout cancels the session and settles the run as failed', async () => {
    const { dir, team, owner } = await startDaemon({ mode: 'hang', runMinutes: 0.01 })
    await owner.post('assistant/chat', 'take your time')
    await waitFor(async () => (await runRecords(team, 'assistant')).some((l) => l['agentd.status'] === 'failed'), 'failed record')
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'items read')
    expect(mockLog(dir).some((e) => e.event === 'cancel')).toBe(true)
    const settle = (await team.channel('assistant/runs').messages()).messages.find((m) => m.blocks.some((b) => b.data.status === 'failed'))
    expect(settle?.blocks[0]?.data.error).toMatch(/timed out/)
  })

  it('send limit: only sendsPerRun messages go out', async () => {
    const { dir, team, owner } = await startDaemon({ mode: 'spam', sendsPerRun: 1 })
    const root = await owner.post('assistant/chat', 'say it thrice')
    await waitFor(async () => (await runRecords(team, 'assistant')).some((l) => l['agentd.status'] === 'sent'), 'sent record')
    expect(await repliesBy(team, root.id, AGENT)).toHaveLength(1)
    const sends = mockLog(dir).filter((e) => e.event === 'tool' && e.args?.[0] === 'reply')
    expect(sends.map((e) => e.isError)).toEqual([false, true, true])
  })

  it('the model cannot post as another profile through the board tool', async () => {
    const { dir, team, owner } = await startDaemon({ mode: 'impersonate' })
    const root = await owner.post('assistant/chat', 'try it')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'reply')
    const t = await team.thread(root.id)
    expect(t.replies.map((m) => m.by.actor)).toEqual([AGENT])
    const tries = mockLog(dir).filter((e) => e.event === 'tool' && e.args?.includes('impersonated'))
    expect(tries).toHaveLength(2)
    expect(tries.every((e) => e.isError && /not allowed/.test(String(e.text)))).toBe(true)
  })

  it('batches a burst in one thread into one run', async () => {
    const { dir, team, owner } = await startDaemon({ debounceMs: 800 })
    const root = await owner.post('assistant/chat', 'one')
    await owner.reply(root.id, 'two')
    await owner.reply(root.id, 'three')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'reply')
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'items read')
    const prompts = mockLog(dir).filter((e) => e.event === 'prompt')
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.text).toMatch(/New messages: #\d+, #\d+, #\d+/)
  })

  it('a message that arrives mid-run is not swallowed by the reply: it gets its own run', async () => {
    const { dir, team, owner } = await startDaemon({ mode: 'slow' })
    const root = await owner.post('assistant/chat', 'first question')
    await waitFor(() => mockLog(dir).some((e) => e.event === 'tool' && e.args?.[0] === 'read'), 'run reading')
    await owner.reply(root.id, 'and a follow-up')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 2, 'two replies')
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'items read')
    const replies = await repliesBy(team, root.id, AGENT)
    expect(replies.map((m) => m.text)).toEqual(['ack: first question', 'ack: and a follow-up'])
  })

  it('strips credentials from the harness environment', async () => {
    const saved = { ...process.env }
    Object.assign(process.env, { ANTHROPIC_API_KEY: 'sk-test', BOARD_TOKEN: 'bt', VERCEL_TOKEN: 'vt' })
    try {
      const { dir, team, owner } = await startDaemon()
      const root = await owner.post('assistant/chat', 'env check')
      await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'reply')
      const start = mockLog(dir).find((e) => e.event === 'start')!
      expect(start.env).toEqual({ anthropic: false, boardToken: false, vercelToken: false })
    } finally {
      for (const k of ['ANTHROPIC_API_KEY', 'BOARD_TOKEN', 'VERCEL_TOKEN']) {
        if (k in saved) process.env[k] = saved[k]
        else delete process.env[k]
      }
    }
  })
}, 60_000)

describe('daemon end to end: verification pass', () => {
  /** A board in a temp dir that outlives the daemons started on it (an in-process "restart"). */
  function sharedBoard() {
    const dir = tempDir()
    const backend = local({ dir: join(dir, 'board') })
    const team: Board = board({ backend })
    const keepAlive = setInterval(() => {}, 1000)
    const daemons: Daemon[] = []
    cleanup.push(async () => {
      for (const d of daemons) await d.stop()
      clearInterval(keepAlive)
      await backend.close()
    })
    const start = async (opts: Partial<DaemonOptions> & { mode?: MockMode; team?: Board } = {}) => {
      const { mode, team: t, ...rest } = opts
      const d = new Daemon(parseConfig(testConfig(dir, mode ? { mode } : {})), {
        log: silentLogger,
        board: { team: t ?? team, close: async () => {} },
        cancelGraceMs: 500,
        retry: { initialMs: 50, maxMs: 200 },
        ...rest,
      })
      daemons.push(d)
      await d.start()
      return d
    }
    return { dir, team, owner: team.as('owner'), start }
  }

  it('a session that fails to open is not retried in a loop: the item waits until it changes', async () => {
    const { team, owner, start } = sharedBoard()
    let opens = 0
    const broken: HarnessDriver = {
      id: 'broken',
      contextFile: 'CLAUDE.md',
      checkLogin: async () => 'unknown',
      open: async () => {
        opens++
        throw new Error('harness would not start')
      },
    }
    await start({ driver: () => broken })
    const root = await owner.post('assistant/chat', 'anyone?')
    await waitFor(() => opens === 1, 'first open')
    await new Promise((r) => setTimeout(r, 1500))
    expect(opens).toBe(1)
    expect(await unreadCount(team, 'assistant')).toBe(1)
    expect((await runRecords(team, 'assistant')).map((l) => l['agentd.status'])).toEqual(['running'])
    await owner.reply(root.id, 'hello?') // the item changes: one more try
    await waitFor(() => opens === 2, 'second open')
    await new Promise((r) => setTimeout(r, 1000))
    expect(opens).toBe(2)
  })

  it('a run settled just before a stop, but not yet marked, is only marked on restart (no second prompt)', async () => {
    const { dir, team, owner, start } = sharedBoard()
    const d1 = await start()
    const root = await owner.post('assistant/chat', 'settle then stop')
    await waitFor(async () => (await runRecords(team, 'assistant')).some((l) => l['agentd.status'] === 'sent'), 'settled')
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'read')
    await d1.stop()
    // The state a crash between settle and mark leaves: record settled, item unread.
    await team.as('assistant').inbox.mark(root.id, { unread: true })
    await start()
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'marked read on restart')
    expect(mockLog(dir).filter((e) => e.event === 'prompt')).toHaveLength(1)
    expect(await repliesBy(team, root.id, AGENT)).toHaveLength(1)
  })

  // Was a bug (FU23): an error in reconcile ended the agent's loop for good.
  it('an error during reconcile does not stop the agent', async () => {
    const { team, owner, start } = sharedBoard()
    const handle = team.as('assistant')
    await team.createChannel('assistant/runs')
    await registerSchemas(team)
    await new RunRecords(handle, 'assistant/runs', 'assistant').start({ key: 'f'.repeat(32), thread: '424242', items: ['424242'] })
    await start()
    const root = await owner.post('assistant/chat', 'still there?')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'reply', 8000)
    // The bad record was closed rather than left to fail every startup.
    expect((await runRecords(team, 'assistant')).find((l) => l['agentd.thread'] === '424242')?.['agentd.status']).toBe('interrupted')
  })

  it('an agent loop that hits a board error restarts after a backoff', async () => {
    const { team, owner, start } = sharedBoard()
    let failures = 3
    const bind = (o: object, v: unknown) => (typeof v === 'function' ? v.bind(o) : v)
    // The agent's handle fails `inbox.items` three times, as an unreachable board would.
    const flaky = new Proxy(team, {
      get(t, p) {
        if (p !== 'as') return bind(t, Reflect.get(t, p))
        return (name: string, opts?: object) => {
          const h = t.as(name, opts as never)
          if (opts) return h
          return new Proxy(h, {
            get(h2, p2) {
              if (p2 !== 'inbox') return bind(h2, Reflect.get(h2, p2))
              return new Proxy(h2.inbox, {
                get(i, p3) {
                  if (p3 === 'items' && failures > 0)
                    return async () => {
                      failures--
                      throw new Error('board unavailable')
                    }
                  return bind(i, Reflect.get(i, p3))
                },
              })
            },
          })
        }
      },
    })
    await start({ team: flaky }) // resolves after the first (failed) attempt; it keeps retrying
    await waitFor(() => failures === 0, 'three failed attempts')
    const root = await owner.post('assistant/chat', 'back again?')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'reply')
  })

  it('stop() is prompt while a harness never answers initialize, and leaves no process behind', async () => {
    const { dir, owner, start } = sharedBoard()
    const pidFile = join(dir, 'mute.json')
    const script = `const g = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, g.pid])); setInterval(() => {}, 1000);`
    const mute = new AcpDriver({ id: 'mute', contextFile: 'CLAUDE.md', command: process.execPath, args: ['-e', script], log: silentLogger, closeTimeoutMs: 300 })
    const d = await start({ driver: () => mute })
    await owner.post('assistant/chat', 'hello?')
    const pids = await waitFor(() => existsSync(pidFile) && (JSON.parse(readFileSync(pidFile, 'utf8')) as number[]), 'harness started')
    const t0 = Date.now()
    await d.stop()
    expect(Date.now() - t0).toBeLessThan(3000)
    await waitFor(() => !pids.some(alive), 'harness processes gone', 3000)
  })

  // A crash at each point after the turn (simulated: the run freezes there, the daemon stops, a
  // new daemon starts on the same board). A message that arrived mid-run and one that arrived
  // while the daemon was down must both be covered by a settled run, and nothing left running.
  for (const point of ['turn-ended', 'marked', 'remarked', 'outcome-written']) {
    it(`no message is lost when the daemon dies at "${point}"`, async () => {
      const { dir, team, owner, start } = sharedBoard()
      let reached!: () => void
      const atPoint = new Promise<void>((r) => (reached = r))
      let release!: () => void
      const released = new Promise<void>((r) => (release = r))
      let hit = false
      const d1 = await start({
        mode: 'slow',
        checkpoint: async (name) => {
          if (name !== point || hit) return
          hit = true
          reached()
          await released
          throw new Error(`simulated crash at ${name}`)
        },
      })
      const q1 = await owner.post('assistant/chat', 'first question')
      await waitFor(() => mockLog(dir).some((e) => e.event === 'tool' && e.args?.[0] === 'read'), 'run reading')
      const q2 = await owner.reply(q1.id, 'arrives mid-run')
      await atPoint
      const stopping = d1.stop()
      release()
      await stopping
      const q3 = await owner.reply(q1.id, 'arrives while down')
      await start({ mode: 'reply' })
      await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'items read')
      await waitFor(async () => (await runRecords(team, 'assistant')).every((l) => l['agentd.status'] !== 'running'), 'nothing running')
      const covered = new Set((await settledItems(team)).flat())
      expect([q1.id, q2.id, q3.id].filter((id) => !covered.has(id))).toEqual([])
      expect((await repliesBy(team, q1.id, AGENT)).length).toBeGreaterThanOrEqual(2)
    })
  }
}, 60_000)

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** The batch items of every run record whose status is `sent` or `silent`. */
async function settledItems(team: Board): Promise<string[][]> {
  const page = await team.threads({ channel: 'assistant/runs', limit: 100 })
  return page.threads
    .filter((t) => ['sent', 'silent'].includes(t.message.labels?.['agentd.status'] ?? ''))
    .map((t) => (t.message.blocks.find((b) => b.schema === 'agentd-run')?.data.items as string[] | undefined) ?? [])
}
