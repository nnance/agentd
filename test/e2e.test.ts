// End-to-end in one process: a real daemon on a local board, the mock agent as the harness.
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { board, type Board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { parseConfig } from '../src/config/index.ts'
import { Daemon } from '../src/daemon.ts'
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
