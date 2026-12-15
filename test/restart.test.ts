// The daemon as a real child process: SIGKILL mid-run, restart, and resume across restarts.
// The test and the daemon open the same local() board folder (SQLite); a post from this process
// reaches the daemon's inbox.wait within a few seconds (checked in Phase 1).
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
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

async function startDaemon(config: string, env: NodeJS.ProcessEnv = {}): Promise<Running> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, AGENTD_LOG_LEVEL: 'info', ...env }
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete childEnv[k]
  const child = spawn(process.execPath, [CLI, 'start', '--config', config], { stdio: ['ignore', 'ignore', 'pipe'], env: childEnv })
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
  // Was a bug (FU20): the repeated run reused the interrupted run's key even though its batch had
  // grown, so the answer to the new message deduped against the old reply.
  it('a message that arrives while the daemon is down after a crash mid-run gets an answer', async () => {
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

  it('an unknown option is a usage error, not a stack trace', async () => {
    const child = spawn(process.execPath, [CLI, 'start', '--bogus'], { stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    child.stderr!.on('data', (d: Buffer) => (err += d.toString()))
    const code = await new Promise((r) => child.once('exit', r))
    expect(code).toBe(2)
    expect(err).toMatch(/^agentd: Unknown option '--bogus'/)
    expect(err).toContain('usage: agentd')
    expect(err).not.toMatch(/at .*\.ts:\d+/)
  })

  it('board.url: a daemon on `vb serve` answers; stderr is JSON lines only', async () => {
    const dir = tempDir()
    dirs.push(dir)
    // vb serve keeps its token under $HOME/.config/board/local: a home of the test's own.
    const home = join(dir, 'home')
    mkdirSync(home)
    const port = await freePort()
    const serve = spawn(process.execPath, [VB, 'serve', '--dir', join(dir, 'served'), '--port', String(port), '--no-inspect', '--no-open'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HOME: home },
    })
    children.push(serve)
    const url = `http://127.0.0.1:${port}/api/board`
    const saved = { url: process.env.BOARD_URL, token: process.env.BOARD_TOKEN }
    const keepAlive = setInterval(() => {}, 1000)
    try {
      const tokenFile = await waitFor(() => {
        const d = join(home, '.config', 'board', 'local')
        const f = readdirSync(d).find((n) => n.endsWith('.json'))
        return f && join(d, f)
      }, 'vb serve token', 20_000)
      const path = join(dir, 'agentd.config.ts')
      writeFileSync(path, `export default ${JSON.stringify(testConfig(dir, { board: { name: 'test', url } }), null, 2)}\n`)
      const d = await startDaemon(path, { HOME: home, BOARD_URL: undefined, BOARD_TOKEN: undefined })
      process.env.BOARD_URL = url
      process.env.BOARD_TOKEN = (JSON.parse(readFileSync(tokenFile, 'utf8')) as { token: string }).token
      const team = board({ name: 'test' })
      const root = await team.as('owner').post('assistant/chat', 'over http')
      // Over vb serve, profiles are the serving user's: by.actor is `local:user:<user>+assistant`.
      const agentReplies = async () => (await team.thread(root.id)).replies.filter((m) => m.by.profile === 'assistant')
      await waitFor(async () => (await agentReplies()).length === 1, 'reply over vb serve', 30_000)
      expect((await agentReplies()).map((m) => m.text)).toEqual(['ack: over http'])
      d.child.kill('SIGTERM')
      expect(await d.exited).toEqual({ code: 0, signal: null })
      const lines = d.stderr().trim().split('\n')
      expect(lines.filter((l) => !isJson(l))).toEqual([])
    } finally {
      clearInterval(keepAlive)
      for (const [k, v] of [['BOARD_URL', saved.url], ['BOARD_TOKEN', saved.token]] as const) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      serve.kill('SIGTERM')
      await new Promise((r) => (serve.exitCode !== null || serve.signalCode !== null ? r(undefined) : serve.once('exit', r)))
    }
  }, 90_000)
})

const VB = join(import.meta.dirname, '..', 'node_modules', '@vercel', 'board', 'dist', 'cli.mjs')

function isJson(line: string): boolean {
  try {
    JSON.parse(line)
    return true
  } catch {
    return false
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number }
      srv.close(() => resolve(port))
    })
  })
}
