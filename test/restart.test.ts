// The daemon as a real child process: SIGKILL mid-run, restart, and resume across restarts.
// The test and the daemon open the same local() board folder (SQLite); a post from this process
// reaches the daemon's inbox.wait within a few seconds (checked in Phase 1).
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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

  it('board.url: a daemon on `vb serve` answers its owner\'s own (unprofiled) posts; stderr is JSON lines only', async () => {
    const dir = tempDir()
    dirs.push(dir)
    const vb = await vbServe(dir)
    try {
      const path = join(dir, 'agentd.config.ts')
      writeFileSync(path, `export default ${JSON.stringify(testConfig(dir, { board: { name: 'test', url: vb.url } }), null, 2)}\n`)
      const d = await startDaemon(path, vb.env)
      const team = vb.client()
      // The owner posts as themselves, no profile: on a hosted board that is the same person the
      // daemon's credentials are (`vercel board post`), and the agent must still take it as theirs.
      const root = await team.post('assistant/chat', 'over http')
      expect(root.by.profile).toBeNull()
      // Over vb serve, profiles are the serving user's: by.actor is `local:user:<user>+assistant`.
      const agentReplies = async () => (await team.thread(root.id)).replies.filter((m) => m.by.profile === 'assistant')
      await waitFor(async () => (await agentReplies()).length === 1, 'reply over vb serve', 30_000)
      expect((await agentReplies()).map((m) => m.text)).toEqual(['ack: over http'])
      expect((await agentReplies())[0]!.by.principal).toBe(root.by.principal)
      expect(d.stderr()).toMatch(/"msg":"on the board".*"kind":"url".*"actor":"local:user:[^"+]+","principal":"local:user:/)
      expect(d.stderr()).toMatch(/"msg":"agent profile ready".*"actor":"local:user:[^"]+\+assistant"/)
      d.child.kill('SIGTERM')
      expect(await d.exited).toEqual({ code: 0, signal: null })
      const lines = d.stderr().trim().split('\n')
      expect(lines.filter((l) => !isJson(l))).toEqual([])
    } finally {
      await vb.stop()
    }
  }, 90_000)

  // board.private, checked against vb serve's real grants (the same protocol as Vercel's; a
  // person principal, `local:user:<user>`, as `vercel login` gives `vercel:user:<id>`).
  it('board.private: the agent\'s channels are closed to everyone else; a restart writes nothing; open channels are refused; a private agent is never opened', async () => {
    const dir = tempDir()
    dirs.push(dir)
    const vb = await vbServe(dir)
    try {
      const path = join(dir, 'agentd.config.ts')
      writeFileSync(path, `export default ${JSON.stringify(testConfig(dir, { board: { name: 'test', url: vb.url, private: true } }), null, 2)}\n`)
      const env = vb.env
      const d1 = await startDaemon(path, env)
      expect(d1.stderr()).toContain('"msg":"made the agent\'s channels private"')
      const team = vb.client()
      const reaching = (await team.grants()).filter((g) => Object.keys(g.can).some((at) => at.startsWith('assistant')))
      expect(reaching.map((g) => [g.principals.map((p) => p.kind), g.can])).toEqual([
        [['user'], { 'assistant/': 'all' }],
        [['everyone'], { 'assistant/': [] }],
      ])
      for (const c of ['assistant/chat', 'assistant/events', 'assistant/runs']) {
        expect((await team.explain(c, { user: 'someone-else' })).can).toEqual([])
        expect((await team.explain(c)).can).toContain('read')
      }
      const root = await team.post('assistant/chat', 'private hello')
      await waitFor(async () => (await team.thread(root.id)).replies.some((m) => m.by.profile === 'assistant'), 'reply in the private channel', 30_000)
      d1.child.kill('SIGTERM')
      expect(await d1.exited).toEqual({ code: 0, signal: null })

      const d2 = await startDaemon(path, env)
      expect(d2.stderr()).toContain('"msg":"the agent\'s channels are private"')
      expect((await team.grants()).length).toBe(5) // g1-g3, and the pair from the first start
      d2.child.kill('SIGTERM')
      expect(await d2.exited).toEqual({ code: 0, signal: null })

      // The same agent configured `visibility: 'team'`: agentd won't open it by itself.
      const pathTeam = join(dir, 'agentd-team.config.ts')
      writeFileSync(pathTeam, `export default ${JSON.stringify(testConfig(dir, { agent: { visibility: 'team' }, board: { name: 'test', url: vb.url, private: true } }), null, 2)}\n`)
      const rt = await runToExit(pathTeam, env)
      expect(rt.code).toBe(1)
      const refused = rt.stderr.split('\n').filter(isJson).map((l) => JSON.parse(l) as { msg: string; error?: string; fix?: string }).find((l) => l.msg === 'startup failed')
      expect(refused?.error).toMatch(/assistant's channels are private on the board \(grant \S+ closes assistant\/ to everyone\), but the config says visibility: 'team'; agentd won't open them/)
      expect(refused?.fix).toMatch(/npx vb grants revoke \S+/)
      expect((await team.grants()).length).toBe(5)

      // A channel someone made open before agentd's first start: refused, with the fix, exit 1.
      await team.createChannel('helper/chat')
      const path2 = join(dir, 'agentd-helper.config.ts')
      writeFileSync(path2, `export default ${JSON.stringify(testConfig(dir, { agents: ['helper'], board: { name: 'test', url: vb.url, private: true } }), null, 2)}\n`)
      const r = await runToExit(path2, env)
      expect(r.code).toBe(1)
      const failed = r.stderr.split('\n').filter(isJson).map((l) => JSON.parse(l) as { msg: string; error?: string; fix?: string }).find((l) => l.msg === 'startup failed')
      expect(failed?.error).toMatch(/helper\/chat is already on the board and open to everyone on the team/)
      expect(failed?.fix).toContain("npx vb grants create --everyone --can 'helper/=none'")
      expect((await team.grants()).length).toBe(5)
    } finally {
      await vb.stop()
    }
  }, 120_000)

  // Record-only memory under a team agent, against vb serve's real grants: grants combine by the
  // most specific pattern first, so a lock at `assistant/memory/` closes the memory under an
  // `assistant/` the team can read.
  it('memory: a team agent\'s <agent>/memory is closed to everyone but the owner; its chat stays open; a restart writes no grant', async () => {
    const dir = tempDir()
    dirs.push(dir)
    const vb = await vbServe(dir)
    try {
      mkdirSync(join(dir, 'memory', 'assistant'), { recursive: true })
      writeFileSync(join(dir, 'memory', 'assistant', 'MEMORY.md'), '- the owner prefers pnpm\n')
      const path = join(dir, 'agentd.config.ts')
      writeFileSync(path, `export default ${JSON.stringify(testConfig(dir, { board: { name: 'test', url: vb.url } }), null, 2)}\n`)
      const d1 = await startDaemon(path, vb.env)
      const team = vb.client()
      const memoryMessages = async () => (await team.threads({ channel: 'assistant/memory', limit: 10 })).threads
      await waitFor(async () => (await memoryMessages()).length === 1, 'memory recorded', 30_000)
      expect(d1.stderr()).toMatch(/"msg":"recording the agent's memory".*"privacy":"made private"/)
      const reaching = (await team.grants()).filter((g) => Object.keys(g.can).some((at) => at.startsWith('assistant')))
      expect(reaching.map((g) => [g.principals.map((p) => p.kind), g.can])).toEqual([
        [['user'], { 'assistant/memory/': 'all' }],
        [['everyone'], { 'assistant/memory/': [] }],
      ])
      expect((await team.explain('assistant/memory', { user: 'someone-else' })).can).toEqual([])
      expect((await team.explain('assistant/memory')).can).toContain('read')
      expect((await team.explain('assistant/chat', { user: 'someone-else' })).can).toContain('read')
      d1.child.kill('SIGTERM')
      expect(await d1.exited).toEqual({ code: 0, signal: null })
      const before = (await team.grants()).length
      const d2 = await startDaemon(path, vb.env)
      await waitFor(() => /"msg":"recording the agent's memory".*"privacy":"private \(lock /.test(d2.stderr()), 'lock found on restart', 30_000)
      expect((await team.grants()).length).toBe(before)
      d2.child.kill('SIGTERM')
      expect(await d2.exited).toEqual({ code: 0, signal: null })
    } finally {
      await vb.stop()
    }
  }, 120_000)

  // Hosted mode with no credentials. Nothing reaches the network: the SDK finds no login first.
  it('hosted, not logged in: exits 1 at startup, naming vercel login, BOARD_TOKEN and where the team comes from', async () => {
    const dir = tempDir()
    dirs.push(dir)
    const home = join(dir, 'home')
    mkdirSync(home)
    const path = join(dir, 'agentd.config.ts')
    writeFileSync(path, `export default ${JSON.stringify(testConfig(dir, { board: { name: 'agents' } }), null, 2)}\n`)
    const r = await runToExit(path, {
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      BOARD_URL: 'http://127.0.0.1:9/api/board', // stale: hosted mode must not use it
      BOARD_TOKEN: undefined,
      VERCEL_AUTH_TOKEN: undefined,
      VERCEL_OIDC_TOKEN: undefined,
      VERCEL: undefined,
      VERCEL_ORG_ID: undefined,
    })
    expect(r.code).toBe(1)
    const lines = r.stderr.trim().split('\n')
    expect(lines.filter((l) => !isJson(l))).toEqual([])
    const logs = lines.map((l) => JSON.parse(l) as { msg: string; error?: string; fix?: string; cleared?: string[] })
    expect(logs.find((l) => l.msg.startsWith('ignoring board variables'))?.cleared).toEqual(['BOARD_URL'])
    const failed = logs.find((l) => l.msg === 'startup failed')!
    expect(failed.error).toMatch(/can't sign in to the hosted board: .*not_logged_in/)
    expect(failed.fix).toMatch(/vercel login/)
    expect(failed.fix).toMatch(/BOARD_TOKEN/)
    expect(failed.fix).toMatch(/board\.team .*VERCEL_ORG_ID .*\.vercel\/project\.json/)
  }, 60_000)
})

/**
 * A `vb serve` of the test's own, with its token in a config dir of its own; `client()` is this
 * process's handle on it, and `env` is what a daemon child needs to find the same token.
 *
 * 0.81 keeps the token at `$XDG_CONFIG_HOME/board/local/<sha256(url)[0:32]>.json`, falling back to
 * `~/.config` (`localTokenFile` in dist/server-*.mjs; the same on macOS). GitHub's Linux runners
 * set XDG_CONFIG_HOME, so a HOME of our own is not enough: set both, for serve and the daemon.
 */
async function vbServe(dir: string) {
  const home = join(dir, 'home')
  mkdirSync(home)
  const configHome = join(home, '.config')
  const port = await freePort()
  const ownEnv = { HOME: home, XDG_CONFIG_HOME: configHome }
  const serve = spawn(process.execPath, [VB, 'serve', '--dir', join(dir, 'served'), '--port', String(port), '--no-inspect', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...ownEnv },
  })
  children.push(serve)
  let output = ''
  serve.stdout!.on('data', (d: Buffer) => (output += d.toString()))
  serve.stderr!.on('data', (d: Buffer) => (output += d.toString()))
  const url = `http://127.0.0.1:${port}/api/board`
  const tokenFile = join(configHome, 'board', 'local', `${createHash('sha256').update(url).digest('hex').slice(0, 32)}.json`)
  const saved = { url: process.env.BOARD_URL, token: process.env.BOARD_TOKEN }
  const keepAlive = setInterval(() => {}, 1000)
  try {
    await waitFor(() => {
      if (serve.exitCode !== null || serve.signalCode !== null) throw new Error(`vb serve exited: ${output.slice(-2000)}`)
      return existsSync(tokenFile)
    }, 'vb serve token', 60_000)
  } catch (e) {
    clearInterval(keepAlive)
    throw new Error(`${e instanceof Error ? e.message : String(e)}\nvb serve output: ${output.slice(-2000)}`)
  }
  const env = { ...ownEnv, BOARD_URL: undefined, BOARD_TOKEN: undefined }
  return {
    url,
    home,
    env,
    client(): Board {
      process.env.BOARD_URL = url
      process.env.BOARD_TOKEN = (JSON.parse(readFileSync(tokenFile, 'utf8')) as { token: string }).token
      return board({ name: 'test' })
    },
    async stop() {
      clearInterval(keepAlive)
      for (const [k, v] of [['BOARD_URL', saved.url], ['BOARD_TOKEN', saved.token]] as const) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      serve.kill('SIGTERM')
      await new Promise((r) => (serve.exitCode !== null || serve.signalCode !== null ? r(undefined) : serve.once('exit', r)))
    },
  }
}

/** Runs `agentd start` until it exits on its own (a startup failure). */
async function runToExit(config: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; stderr: string }> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, AGENTD_LOG_LEVEL: 'info', ...env }
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete childEnv[k]
  const child = spawn(process.execPath, [CLI, 'start', '--config', config], { stdio: ['ignore', 'ignore', 'pipe'], env: childEnv })
  children.push(child)
  let err = ''
  child.stderr!.on('data', (d: Buffer) => (err += d.toString()))
  const code = await new Promise<number | null>((r) => child.once('exit', (c) => r(c)))
  return { code, stderr: err }
}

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
