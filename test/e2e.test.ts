// End-to-end in one process: a real daemon on a local board, the mock agent as the harness.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { block, board, type Board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { parseConfig } from '../src/config/index.ts'
import { Daemon, type DaemonOptions } from '../src/daemon.ts'
import { AcpDriver } from '../src/harness/acp.ts'
import type { HarnessDriver } from '../src/harness/types.ts'
import { RUN_SCHEMA_VERSIONS, RunRecords } from '../src/runs/records.ts'
import { prepareAgent, registerSchemas } from '../src/board/gateway.ts'
import { runKey } from '../src/ingest/batch.ts'
import { createLogger, silentLogger } from '../src/log.ts'
import { MOCK_AGENT, mockLog, repliesBy, runRecords, tempDir, testConfig, unreadCount, waitFor, type MockMode, type TestConfigOptions } from './helpers.ts'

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
    expect(prompts[0]!.text!.match(/^- #\d+: your owner, trusted/gm)).toHaveLength(3)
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
      expect(start.env).toEqual({ anthropic: false, boardToken: false, vercelToken: false, claudecode: false, extra: null })
    } finally {
      for (const k of ['ANTHROPIC_API_KEY', 'BOARD_TOKEN', 'VERCEL_TOKEN']) {
        if (k in saved) process.env[k] = saved[k]
        else delete process.env[k]
      }
    }
  })
}, 60_000)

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
  const start = async (opts: Partial<DaemonOptions> & { mode?: MockMode; team?: Board; config?: TestConfigOptions } = {}) => {
    const { mode, team: t, config, ...rest } = opts
    const d = new Daemon(parseConfig(testConfig(dir, { ...(mode ? { mode } : {}), ...config })), {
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

describe('daemon end to end: verification pass', () => {
  // Was "not retried in a loop: the item waits until it changes". A harness that cannot open a
  // session is now an outage (code review, item 1): the item stays unread, the agent backs off,
  // the owner gets one notice, and the item is answered once the harness works again.
  it('a session that fails to open: items stay unread, one notice, backoff, answered once it opens', async () => {
    const { dir, team, owner, start } = sharedBoard()
    let opens = 0
    let broken = true
    const real = new AcpDriver({ id: 'mock', contextFile: 'CLAUDE.md', command: process.execPath, args: mockArgs(dir), log: silentLogger })
    const flaky: HarnessDriver = {
      id: 'flaky',
      contextFile: 'CLAUDE.md',
      checkLogin: async () => 'unknown',
      open: async (req) => {
        opens++
        if (broken) throw new Error('harness would not start')
        return real.open(req)
      },
    }
    await start({ driver: () => flaky, outageRetry: { initialMs: 300, maxMs: 600 } })
    const root = await owner.post('assistant/chat', 'anyone?')
    await waitFor(() => opens >= 3, 'retries with backoff')
    expect(await unreadCount(team, 'assistant')).toBe(1)
    expect(await notices(team)).toHaveLength(1)
    expect((await notices(team))[0]!.text).toMatch(/can't run right now: its harness could not start/)
    broken = false
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'answered after recovery')
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'read')
    const statusesNow = async () => (await runRecords(team, 'assistant')).map((l) => `${l['agentd.status']}:${l['agentd.reason'] ?? ''}`)
    await waitFor(async () => (await statusesNow()).includes('sent:'), 'record sent')
    const statuses = await statusesNow()
    expect(statuses.filter((x) => x === 'failed:harness').length).toBeGreaterThanOrEqual(2)
    const n = await notices(team)
    expect(n).toHaveLength(1)
    await waitFor(async () => (await team.thread(n[0]!.id)).replies.some((m) => /running again/.test(m.text)), 'recovery notice')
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

describe('daemon end to end: code review', () => {
  const outageRetry = { initialMs: 300, maxMs: 1200 }

  it('a usage limit leaves the message unread, posts one notice, and it is answered on the same session once the limit lifts', async () => {
    const { dir, team, owner, start } = sharedBoard()
    await start({ config: { flags: ['--fail', 'quota', '--fail-file', failFileOf(dir)] }, outageRetry })
    const root = await owner.post('assistant/chat', 'first')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'first reply')
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'read')
    writeFileSync(failFileOf(dir), '')
    await owner.reply(root.id, 'second, during the limit')
    await waitFor(() => mockLog(dir).filter((e) => e.event === 'failing').length >= 2, 'failed twice')
    expect(await unreadCount(team, 'assistant')).toBe(1)
    expect(await repliesBy(team, root.id, AGENT)).toHaveLength(1)
    expect(await notices(team)).toHaveLength(1)
    expect((await notices(team))[0]!.text).toMatch(/usage or rate limit/)
    const failed = (await runRecords(team, 'assistant')).filter((l) => l['agentd.status'] === 'failed')
    expect(failed.every((l) => l['agentd.reason'] === 'limit')).toBe(true)
    rmSync(failFileOf(dir))
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 2, 'answered after the limit')
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'read')
    expect((await repliesBy(team, root.id, AGENT)).map((m) => m.text)).toEqual(['ack: first', 'ack: second, during the limit'])
    expect(await notices(team)).toHaveLength(1)
    // A limit is not the session's fault: the thread keeps its session.
    const prompts = mockLog(dir).filter((e) => e.event === 'prompt')
    expect(new Set(prompts.map((e) => e.sessionId)).size).toBe(1)
    expect(mockLog(dir).filter((e) => e.event === 'new')).toHaveLength(1)
  })

  it('a login error is an outage too (auth), and rate_limit and overloaded error kinds are limits', async () => {
    const { dir, team, owner, start } = sharedBoard()
    writeFileSync(failFileOf(dir), '')
    await start({ config: { flags: ['--fail', 'auth', '--fail-file', failFileOf(dir)] }, outageRetry })
    await owner.post('assistant/chat', 'hello?')
    await waitFor(async () => (await notices(team)).length === 1, 'notice')
    expect((await notices(team))[0]!.text).toMatch(/not logged in/)
    expect(await unreadCount(team, 'assistant')).toBe(1)
    expect((await runRecords(team, 'assistant')).some((l) => l['agentd.reason'] === 'auth')).toBe(true)
    rmSync(failFileOf(dir))
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'answered after login')
  })

  it('a run that fails with an ordinary error is settled failed (read) and the thread starts a new session', async () => {
    const { dir, team, owner, start } = sharedBoard()
    await start({ config: { flags: ['--fail', 'invalid_request', '--fail-file', failFileOf(dir)] }, outageRetry })
    const root = await owner.post('assistant/chat', 'one')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'reply')
    writeFileSync(failFileOf(dir), '')
    await owner.reply(root.id, 'two')
    await waitFor(async () => (await runRecords(team, 'assistant')).some((l) => l['agentd.reason'] === 'error'), 'failed record')
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'read')
    expect(await notices(team)).toHaveLength(0)
    rmSync(failFileOf(dir))
    await owner.reply(root.id, 'three')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 2, 'reply on a new session')
    const prompts = mockLog(dir).filter((e) => e.event === 'prompt')
    expect(prompts).toHaveLength(3)
    expect(prompts[1]!.sessionId).toBe(prompts[0]!.sessionId)
    expect(prompts[2]!.sessionId).not.toBe(prompts[0]!.sessionId)
  })

  it('a harness that dies mid-turn after replying: an outage; on recovery the repeated run does not reply twice', async () => {
    const { dir, team, owner, start } = sharedBoard()
    writeFileSync(failFileOf(dir), '')
    await start({ mode: 'crash', config: { flags: ['--fail-file', failFileOf(dir)] }, outageRetry })
    const root = await owner.post('assistant/chat', 'crash after this')
    await waitFor(() => mockLog(dir).some((e) => e.event === 'crashing'), 'crashed')
    await waitFor(async () => (await notices(team)).length === 1, 'notice')
    expect(await unreadCount(team, 'assistant')).toBe(1)
    expect((await notices(team))[0]!.text).toMatch(/harness could not start or stopped responding/)
    rmSync(failFileOf(dir))
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'read after recovery')
    await waitFor(async () => (await runRecords(team, 'assistant')).some((l) => l['agentd.status'] === 'sent'), 'sent')
    expect((await repliesBy(team, root.id, AGENT)).map((m) => m.text)).toEqual(['ack: crash after this'])
  })

  it('a session that started without its board server is an outage, not a quiet silent run', async () => {
    const { team, owner, start } = sharedBoard()
    await start({ mode: 'no-mcp', outageRetry })
    await owner.post('assistant/chat', 'can you hear me?')
    await waitFor(async () => (await notices(team)).length === 1, 'notice')
    expect(await unreadCount(team, 'assistant')).toBe(1)
    expect((await runRecords(team, 'assistant')).every((l) => l['agentd.status'] !== 'silent')).toBe(true)
    expect((await runRecords(team, 'assistant')).some((l) => l['agentd.reason'] === 'harness')).toBe(true)
  })

  for (const [mode, expected] of [
    ['refusal', 'failed:stop:refusal'],
    ['max_tokens', 'failed:stop:max_tokens'],
    ['no-tool', 'silent:no-tool-call'],
  ] as const) {
    it(`a turn that ends with ${mode} and sends nothing is recorded as ${expected}, and read`, async () => {
      const lines: string[] = []
      const log = createLogger({}, { level: 'warn', write: (l) => lines.push(l) })
      const { team, owner, start } = sharedBoard()
      await start({ mode, log })
      await owner.post('assistant/chat', 'hm')
      await waitFor(async () => (await runRecords(team, 'assistant')).some((l) => l['agentd.status'] !== 'running'), 'settled')
      const r = (await runRecords(team, 'assistant'))[0]!
      expect(`${r['agentd.status']}:${r['agentd.reason']}`).toBe(expected)
      await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'read')
      await waitFor(() => lines.some((l) => /run settled without an answer/.test(l)), 'warning logged')
      expect(await notices(team)).toHaveLength(0)
    })
  }

  it('markdown bullets and "-5" reach the board; help is not a send; info logs carry no tool titles', async () => {
    const lines: string[] = []
    const log = createLogger({}, { level: 'info', write: (l) => lines.push(l) })
    const { dir, team, owner, start } = sharedBoard()
    await start({ mode: 'dash', log })
    const root = await owner.post('assistant/chat', 'list please')
    await waitFor(async () => (await runRecords(team, 'assistant')).some((l) => l['agentd.status'] === 'sent'), 'sent')
    expect((await repliesBy(team, root.id, AGENT)).map((m) => m.text)).toEqual(['- one\n- two', '-5'])
    const help = mockLog(dir).find((e) => e.event === 'tool' && e.args?.includes('--help'))!
    expect(help.isError).toBe(false)
    const outcome = (await team.channel('assistant/runs').messages()).messages.find((m) => m.blocks.some((b) => b.data.status === 'sent'))
    expect(outcome?.blocks[0]?.data.sends).toBe(2)
    // Permission requests and tool calls are logged by kind; the title (a shell command) is not.
    expect(lines.some((l) => /permission auto-approved/.test(l) && /"kind":"switch_mode"/.test(l) && /"tool":"ExitPlanMode"/.test(l))).toBe(true)
    expect(lines.join('\n')).not.toMatch(/rm -rf|token=abc|Ready to code/)
    // The session was put in bypassPermissions mode, then closed with session/close.
    expect(mockLog(dir).find((e) => e.event === 'set_mode')).toMatchObject({ modeId: 'bypassPermissions' })
    await waitFor(() => mockLog(dir).filter((e) => e.event === 'close').length === 1, 'session/close')
  })

  it('two agents each answer in their own channel, as themselves', async () => {
    const { team, owner, start } = sharedBoard()
    const logs: Record<string, unknown>[] = []
    await start({ config: { agents: ['alpha', 'beta'] }, log: createLogger({}, { write: (l) => logs.push(JSON.parse(l) as Record<string, unknown>) }) })
    const a = await owner.post('alpha/chat', 'to alpha')
    const b = await owner.post('beta/chat', 'to beta')
    // On a timeout, say what the daemon logged above info (a flake seen once on macOS CI).
    const explain = (e: unknown) => {
      throw new Error(`${String(e)}\n${JSON.stringify(logs.filter((l) => l.level !== 'info'), null, 1)}`)
    }
    await waitFor(async () => (await repliesBy(team, a.id, 'board:client:alpha')).length === 1, 'alpha reply').catch(explain)
    await waitFor(async () => (await repliesBy(team, b.id, 'board:client:beta')).length === 1, 'beta reply').catch(explain)
    expect((await team.thread(a.id)).replies.map((m) => m.by.actor)).toEqual(['board:client:alpha'])
    expect((await team.thread(b.id)).replies.map((m) => m.by.actor)).toEqual(['board:client:beta'])
  })

  it('an interrupted record does not count as settled: the batch runs', async () => {
    const { team, owner, start } = sharedBoard()
    await team.createChannel('assistant/runs')
    await registerSchemas(team)
    await prepareAgent(team, 'assistant')
    const root = await owner.post('assistant/chat', 'was interrupted')
    const records = new RunRecords(team.as('assistant'), 'assistant/runs', 'assistant')
    const r = await records.start({ key: runKey('assistant', root.id, [root.id]), thread: root.id, items: [root.id] })
    await records.settle(r, { status: 'interrupted', sends: 0, reason: 'superseded' })
    await start()
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'reply')
  })

  it('a transient board error in reconcile keeps the record running (the run repeats after the restart)', async () => {
    const { dir, team, owner, start } = sharedBoard()
    const d1 = await start({ mode: 'hang' })
    const root = await owner.post('assistant/chat', 'reconcile me')
    await waitFor(() => mockLog(dir).some((e) => e.event === 'hanging'), 'hanging')
    await d1.stop()
    let failures = 1
    const bind = (o: object, v: unknown) => (typeof v === 'function' ? v.bind(o) : v)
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
                  if (p3 === 'mark' && failures > 0)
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
    await start({ team: flaky, mode: 'reply' })
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'repeated run replies')
    expect((await runRecords(team, 'assistant')).some((l) => l['agentd.status'] === 'interrupted')).toBe(false)
  })
}, 90_000)

describe('daemon end to end: identity', () => {
  // On a hosted board the owner's own posts (no profile) come from the same person the daemon's
  // credentials are; other profiles of that person too. Only the agent's own profile is "self".
  // Nothing compares actor formats: self is the boot record's `by.actor`, whatever it looks like.
  it('the base actor and other profiles are others; only the agent profile is self', async () => {
    const { dir, team, start } = sharedBoard()
    const d = await start()
    expect(d.identity).toMatchObject({ actor: 'board:client', principal: 'board:client' })
    const fromBase = await team.post('assistant/chat', 'from the base actor')
    const fromProfile = await team.as('colleague').post('assistant/chat', 'from another profile')
    await waitFor(async () => (await repliesBy(team, fromBase.id, AGENT)).length === 1, 'answers the base actor')
    await waitFor(async () => (await repliesBy(team, fromProfile.id, AGENT)).length === 1, 'answers another profile')
    const own = await team.as('assistant').post('assistant/chat', 'the agent itself')
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'inbox clear')
    expect(await repliesBy(team, own.id, AGENT)).toHaveLength(0)
    expect(mockLog(dir).filter((e) => e.event === 'prompt')).toHaveLength(2)
  })
})

describe('daemon end to end: turns that end without sending (FU47)', () => {
  const settled = async (team: Board) =>
    waitFor(async () => (await runRecords(team, 'assistant')).find((l) => l['agentd.status'] && l['agentd.status'] !== 'running'), 'settled', 30_000)

  it('unsent text: one follow-up in the same session, which replies once', async () => {
    const { dir, team, owner, start } = sharedBoard()
    await start({ mode: 'unsent-text' })
    const root = await owner.post('assistant/chat', 'run sleep 45 and tell me')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'reply after the follow-up')
    const l = await settled(team)
    expect([l['agentd.status'], l['agentd.reason']]).toEqual(['sent', undefined])
    const prompts = mockLog(dir).filter((e) => e.event === 'prompt')
    expect(prompts).toHaveLength(2)
    expect(new Set(prompts.map((p) => p.sessionId)).size).toBe(1)
    expect(prompts[1]!.text).toMatch(/^agentd follow-up: .*\nYour text in this session reached nobody/)
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'read')
    expect(await repliesBy(team, root.id, AGENT)).toHaveLength(1)
  }, 30_000)

  it('unsent text, and the follow-up sends nothing too: settles silent with reason unsent-text, read', async () => {
    const { dir, team, owner, start } = sharedBoard()
    await start({ mode: 'unsent-text', config: { flags: ['--follow-up-silent'] } })
    const root = await owner.post('assistant/chat', 'run sleep 45 and tell me')
    const l = await settled(team)
    expect([l['agentd.status'], l['agentd.reason']]).toEqual(['silent', 'unsent-text'])
    await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'read')
    expect(await repliesBy(team, root.id, AGENT)).toHaveLength(0)
    expect(mockLog(dir).filter((e) => e.event === 'follow-up')).toHaveLength(1)
    expect(mockLog(dir).filter((e) => e.event === 'prompt')).toHaveLength(2)
  }, 30_000)

  it('a background task: the follow-up says it will not continue; it replies; the task is stopped with the harness', async () => {
    const { dir, team, owner, start } = sharedBoard()
    await start({ mode: 'background' })
    const root = await owner.post('assistant/chat', 'run sleep 45 and tell me')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'reply after the follow-up')
    const prompts = mockLog(dir).filter((e) => e.event === 'prompt')
    expect(prompts[1]!.text).toMatch(/You started a background task\. It stops when this session ends/)
    const bgPid = mockLog(dir).find((e) => e.event === 'background')!.bgPid as number
    await waitFor(() => !alive(bgPid), 'background task stopped with the harness', 10_000)
    const l = await settled(team)
    expect(l['agentd.status']).toBe('sent')
  }, 30_000)

  it('a background task, and the follow-up sends nothing: settles silent with reason background-task', async () => {
    const { dir, team, owner, start } = sharedBoard()
    await start({ mode: 'background', config: { flags: ['--follow-up-silent'] } })
    await owner.post('assistant/chat', 'run sleep 45 and tell me')
    const l = await settled(team)
    expect([l['agentd.status'], l['agentd.reason']]).toEqual(['silent', 'background-task'])
    const bgPid = mockLog(dir).find((e) => e.event === 'background')!.bgPid as number
    await waitFor(() => !alive(bgPid), 'background task stopped with the harness', 10_000)
  }, 30_000)

  it('a short narration with nothing sent is a plain silent run: no follow-up', async () => {
    const { dir, team, owner, start } = sharedBoard()
    await start({ mode: 'silent' })
    await owner.post('assistant/chat', 'fyi only')
    const l = await settled(team)
    expect([l['agentd.status'], l['agentd.reason']]).toEqual(['silent', undefined])
    expect(mockLog(dir).filter((e) => e.event === 'prompt')).toHaveLength(1)
  }, 30_000)
})

describe('daemon end to end: upgrades', () => {
  // From the owner's run: a board the first version registered `agentd-run@1` on refused the
  // changed definition under the same version, and start failed. Now the change is @2, and a
  // record an older version wrote (an @1 block) is still read: its run repeats after the upgrade.
  it('starts on a board with agentd-run@1 registered, and repeats a run an @1 record left running', async () => {
    const { team, owner, start } = sharedBoard()
    await team.createSchema(RUN_SCHEMA_VERSIONS[0])
    await prepareAgent(team, 'assistant')
    const root = await owner.post('assistant/chat', 'before the upgrade')
    const old = await team.as('assistant').post('assistant/runs', {
      id: 'run-old',
      noSync: true,
      text: `run old: running\n\n${block('agentd-run@1', { run: 'old', agent: 'assistant', thread: root.id, status: 'running', items: [root.id] })}`,
      labels: { 'agentd.run': 'old', 'agentd.thread': root.id, 'agentd.status': 'running' },
    })
    expect(old.blocks.map((b) => `${b.schema}@${b.version}`)).toEqual(['agentd-run@1'])
    await team.as('assistant').inbox.mark(root.id, { unread: false })
    await start()
    expect((await team.schemas()).filter((s) => s.name === 'agentd-run').map((s) => s.version).sort()).toEqual([1, 2])
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'the interrupted @1 run repeats')
  })
})

function failFileOf(dir: string): string {
  return join(dir, 'fail-now')
}

function mockArgs(dir: string, mode: MockMode = 'reply', flags: string[] = []): string[] {
  return [MOCK_AGENT, '--state', join(dir, 'mock-state.json'), '--log', join(dir, 'mock.log'), '--mode', mode, ...flags]
}

/** The daemon's outage notices in `<agent>/chat`. */
async function notices(team: Board, agent = 'assistant') {
  return (await team.channel(`${agent}/chat`).messages()).messages.filter((m) => m.text.startsWith(`agentd: ${agent} can't run`))
}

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
