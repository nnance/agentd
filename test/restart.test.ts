// The daemon as a real child process: SIGKILL mid-run, restart, and resume across restarts.
// The test and the daemon open the same local() board folder (SQLite); a post from this process
// reaches the daemon's inbox.wait within a few seconds (checked in Phase 1).
import { spawn, type ChildProcess } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { board, type Board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { CLI, mockLog, repliesBy, runRecords, tempDir, testConfig, unreadCount, waitFor, type MockMode } from './helpers.ts'

const AGENT = 'board:client:assistant'
const children: ChildProcess[] = []
const dirs: string[] = []
let backends: { close(): Promise<void> }[] = []

afterEach(async () => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
  // Mock agents this suite started (their pids are in its logs) exit when their daemon's pipe
  // closes; kill any still running.
  for (const d of dirs.splice(0)) for (const pid of new Set(mockLog(d).map((e) => e.pid))) if (alive(pid)) process.kill(pid, 'SIGKILL')
  for (const b of backends.splice(0)) await b.close()
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function writeConfig(dir: string, mode: MockMode): string {
  const path = join(dir, 'agentd.config.ts')
  writeFileSync(path, `export default ${JSON.stringify(testConfig(dir, { mode }), null, 2)}\n`)
  return path
}

interface Running {
  child: ChildProcess
  stderr: () => string
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
}

async function startDaemon(config: string): Promise<Running> {
  const child = spawn(process.execPath, [CLI, 'start', '--config', config], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, AGENTD_LOG_LEVEL: 'info' } })
  children.push(child)
  let err = ''
  child.stderr!.on('data', (d: Buffer) => (err += d.toString()))
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => child.once('exit', (code, signal) => r({ code, signal })))
  await waitFor(() => err.includes('"msg":"agents ready"') || (child.exitCode !== null && Promise.reject(new Error(err))), 'daemon ready', 20_000)
  return { child, stderr: () => err, exited }
}

function openTeam(dir: string): Board {
  const backend = local({ dir: join(dir, 'board') })
  backends.push(backend)
  return board({ backend })
}

describe('daemon as a child process', () => {
  it('B: SIGKILL mid-run then restart yields one reply, items read; C: the session resumes across restarts', async () => {
    const dir = tempDir()
    dirs.push(dir)
    const keepAlive = setInterval(() => {}, 1000)
    try {
      const config = writeConfig(dir, 'reply-then-hang')
      const d1 = await startDaemon(config)
      const team = openTeam(dir)
      const owner = team.as('owner')
      const root = await owner.post('assistant/chat', 'are you there?')

      // The first run replies, then hangs: kill the daemon there.
      await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'first reply', 30_000)
      await waitFor(() => mockLog(dir).some((e) => e.event === 'hanging'), 'run mid-turn')
      d1.child.kill('SIGKILL')
      expect((await d1.exited).signal).toBe('SIGKILL')
      // The record says the run never finished. (The thread itself reads as read: the agent's own
      // reply marks it read up to the reply. The restarted daemon marks it unread again.)
      expect((await runRecords(team, 'assistant')).map((l) => l['agentd.status'])).toEqual(['running'])

      // Restart: the run repeats with the same key, its reply dedupes, and the items are read.
      writeConfig(dir, 'reply')
      const d2 = await startDaemon(config)
      await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'items read after restart', 30_000)
      await waitFor(async () => (await runRecords(team, 'assistant'))[0]?.['agentd.status'] === 'sent', 'record settled')
      const replies = await repliesBy(team, root.id, AGENT)
      expect(replies).toHaveLength(1)
      const toolReplies = mockLog(dir).filter((e) => e.event === 'tool' && e.args?.[0] === 'reply' && !e.isError)
      expect(toolReplies).toHaveLength(2) // the model replied in both runs...
      expect(toolReplies.map((e) => String(e.text).trim())).toEqual([replies[0]!.id, replies[0]!.id]) // ...as one message
      expect(await runRecords(team, 'assistant')).toHaveLength(1)

      // The repeated run resumed the first run's session.
      let prompts = mockLog(dir).filter((e) => e.event === 'prompt')
      expect(prompts).toHaveLength(2)
      const session = prompts[0]!.sessionId
      expect(prompts[1]!.sessionId).toBe(session)

      // C after a clean restart: a second message in the thread resumes the same session.
      d2.child.kill('SIGTERM')
      expect((await d2.exited).code).toBe(0)
      const d3 = await startDaemon(config)
      await owner.reply(root.id, 'still there after the restart?')
      await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 2, 'second reply', 30_000)
      prompts = mockLog(dir).filter((e) => e.event === 'prompt')
      expect(prompts).toHaveLength(3)
      expect(prompts[2]!.sessionId).toBe(session)
      expect(mockLog(dir).filter((e) => e.event === 'new')).toHaveLength(1)
      expect(mockLog(dir).filter((e) => e.event === 'resume')).toHaveLength(2)
      await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'items read')
      d3.child.kill('SIGTERM')
      expect((await d3.exited).code).toBe(0)
    } finally {
      clearInterval(keepAlive)
    }
  }, 120_000)

  it('SIGTERM mid-run cancels the turn, leaves the items unread, and exits 0', async () => {
    const dir = tempDir()
    dirs.push(dir)
    const keepAlive = setInterval(() => {}, 1000)
    try {
      const d = await startDaemon(writeConfig(dir, 'hang'))
      const team = openTeam(dir)
      await team.as('owner').post('assistant/chat', 'this will be interrupted')
      await waitFor(() => mockLog(dir).some((e) => e.event === 'hanging'), 'run mid-turn', 30_000)
      d.child.kill('SIGTERM')
      expect((await d.exited).code).toBe(0)
      expect(mockLog(dir).some((e) => e.event === 'cancel')).toBe(true)
      expect(await unreadCount(team, 'assistant')).toBe(1)
      expect((await runRecords(team, 'assistant')).map((l) => l['agentd.status'])).toEqual(['running'])
    } finally {
      clearInterval(keepAlive)
    }
  }, 60_000)
  // BUG: the repeated run reuses the interrupted run's key, so its first send carries the same
  // idempotency key as the first run's reply: the board returns that old reply, the model is told
  // its answer was sent, and the message that arrived meanwhile is never answered. The same
  // happens to a message that arrives mid-run if the daemon dies before settling.
  it.fails('a message that arrives while the daemon is down after a crash mid-run gets an answer', async () => {
    const dir = tempDir()
    dirs.push(dir)
    const keepAlive = setInterval(() => {}, 1000)
    try {
      const config = writeConfig(dir, 'reply-then-hang')
      const d1 = await startDaemon(config)
      const team = openTeam(dir)
      const owner = team.as('owner')
      const root = await owner.post('assistant/chat', 'first question')
      await waitFor(() => mockLog(dir).some((e) => e.event === 'hanging'), 'run mid-turn', 30_000)
      d1.child.kill('SIGKILL')
      await d1.exited
      await owner.reply(root.id, 'second question')
      writeConfig(dir, 'reply')
      const d2 = await startDaemon(config)
      await waitFor(async () => (await runRecords(team, 'assistant')).every((l) => l['agentd.status'] !== 'running'), 'settled', 30_000)
      await waitFor(async () => (await unreadCount(team, 'assistant')) === 0, 'items read', 30_000)
      const replies = (await repliesBy(team, root.id, AGENT)).map((m) => m.text)
      d2.child.kill('SIGTERM')
      await d2.exited
      expect(replies).toEqual(['ack: first question', 'ack: second question'])
    } finally {
      clearInterval(keepAlive)
    }
  }, 90_000)
})
