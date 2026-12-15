import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempDir } from '../../test/helpers.ts'
import { silentLogger } from '../log.ts'
import { AcpDriver } from './acp.ts'
import { allowAll, type OpenRequest } from './types.ts'

const mock = join(import.meta.dirname, '..', '..', 'test', 'mock-agent.ts')
const dir = tempDir('agentd-acp-')
const driver = new AcpDriver({
  id: 'mock',
  contextFile: 'CLAUDE.md',
  command: process.execPath,
  args: [mock, '--state', join(dir, 'state.json'), '--log', join(dir, 'mock.log'), '--mode', 'silent'],
  log: silentLogger,
})
type Ev = { event: string; pid: number; sessionId?: string; systemPrompt?: string; modeId?: string; outcome?: unknown; meta?: unknown; env?: Record<string, unknown> }
const events = (file = join(dir, 'mock.log')) => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Ev)
/** A driver on the mock with its own log, and extra mock flags. */
const mockDriver = (name: string, flags: string[] = [], extra: Partial<ConstructorParameters<typeof AcpDriver>[0]> = {}) => {
  const log = join(dir, `${name}.log`)
  const d = new AcpDriver({
    id: 'mock',
    contextFile: 'CLAUDE.md',
    command: process.execPath,
    args: [mock, '--state', join(dir, 'state.json'), '--log', log, ...flags],
    log: silentLogger,
    ...extra,
  })
  return { d, events: () => events(log) }
}
const req = (sessionId?: string): OpenRequest => ({ cwd: dir, systemPrompt: 'be brief', mcpServers: [], onUpdate() {}, onPermission: async (r) => allowAll(r), ...(sessionId ? { sessionId } : {}) })
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('AcpDriver (mock agent)', () => {
  it('opens a new session with the system prompt appended, prompts, and kills the process on close', async () => {
    const updates: string[] = []
    const s = await driver.open({ ...req(), onUpdate: (u) => updates.push(u.sessionUpdate) })
    expect(s.resumed).toBe(false)
    expect(await s.prompt('no thread here')).toEqual({ stopReason: 'end_turn' })
    expect(updates).toContain('agent_message_chunk')
    expect(events().find((e) => e.event === 'permission')).toMatchObject({ outcome: { outcome: 'selected', optionId: 'allow' } })
    // Leaving plan mode: the bypass option, never "manually approve edits".
    expect(events().find((e) => e.event === 'plan-permission')).toMatchObject({ outcome: { outcome: 'selected', optionId: 'exit-plan-bypass' } })
    expect(updates).toEqual(expect.arrayContaining(['tool_call', 'plan', 'usage_update', 'current_mode_update']))
    expect(s.mode).toBe('acceptEdits')
    await s.close()
    await s.close()
    expect(events().filter((e) => e.event === 'close').map((e) => e.sessionId)).toEqual([s.sessionId])
    const started = events().find((e) => e.event === 'new')!
    expect(started.systemPrompt).toBe('be brief')
    expect(alive(started.pid)).toBe(false)
  })

  it('resumes a known session in a new process, and falls back to a new one for an unknown id', async () => {
    const a = await driver.open(req())
    await a.close()
    const b = await driver.open(req(a.sessionId))
    expect(b).toMatchObject({ sessionId: a.sessionId, resumed: true })
    await b.close()
    const c = await driver.open(req('no-such-session'))
    expect(c.resumed).toBe(false)
    expect(c.sessionId).not.toBe('no-such-session')
    await c.close()
  })

  it('reports an unknown login state when the agent advertises no auth status', async () => {
    expect(await driver.checkLogin()).toBe('unknown')
  })

  it('reads the login state from auth/status when advertised', async () => {
    expect(await mockDriver('auth-out', ['--auth', 'unauthenticated']).d.checkLogin()).toBe('login_required')
    expect(await mockDriver('auth-in', ['--auth', 'authenticated']).d.checkLogin()).toBe('ok')
    expect(await mockDriver('auth-unk', ['--auth', 'unknown']).d.checkLogin()).toBe('unknown')
  })

  it('sets the permission mode after opening, and falls back to the default mode when it is not offered', async () => {
    const ok = mockDriver('mode-ok')
    const a = await ok.d.open({ ...req(), permissionMode: 'bypassPermissions' })
    expect(a.mode).toBe('bypassPermissions')
    await a.close()
    expect(ok.events().find((e) => e.event === 'set_mode')).toMatchObject({ modeId: 'bypassPermissions', sessionId: a.sessionId })
    const warnings: unknown[] = []
    const log = { ...silentLogger, warn: (msg: string, f?: unknown) => warnings.push({ msg, f }), child: () => log }
    const root = mockDriver('mode-root', ['--no-bypass'], { log })
    const b = await root.d.open({ ...req(), permissionMode: 'bypassPermissions' })
    expect(b.mode).toBe('default')
    expect(await b.prompt('no thread')).toEqual({ stopReason: 'end_turn' })
    await b.close()
    expect(root.events().some((e) => e.event === 'set_mode')).toBe(false)
    expect(warnings).toEqual([expect.objectContaining({ msg: expect.stringMatching(/permission mode not available/) })])
    // The responder still answers, so the turn goes through.
    expect(root.events().find((e) => e.event === 'permission')).toMatchObject({ outcome: { outcome: 'selected' } })
  })

  it('answers permission requests after a cancel with cancelled', async () => {
    const h = mockDriver('cancel', ['--mode', 'hang'])
    const s = await h.d.open(req())
    const turn = s.prompt('Thread: #1')
    for (let i = 0; i < 100 && !h.events().some((e) => e.event === 'hanging'); i++) await new Promise((r) => setTimeout(r, 20))
    await s.cancel()
    expect(await turn).toEqual({ stopReason: 'cancelled' })
    await s.close()
    expect(h.events().find((e) => e.event === 'late-permission')).toMatchObject({ outcome: { outcome: 'cancelled' } })
  })

  it('passes the harness env and session _meta, strips nesting variables, and keeps stderr in a log file', async () => {
    const logFile = join(dir, 'logs', 'harness.log')
    const saved = process.env.CLAUDECODE
    process.env.CLAUDECODE = '1'
    try {
      const h = mockDriver('meta', [], {
        extraEnv: { AGENTD_TEST_EXTRA: 'yes' },
        sessionMeta: { claudeCode: { options: { settingSources: ['project'] } } },
        logFile,
        logMaxBytes: 200,
        args: ['-e', "process.stderr.write('x'.repeat(300) + '\\n'); process.exit(1)"],
      })
      await expect(h.d.open(req())).rejects.toThrow()
      await expect(h.d.open(req())).rejects.toThrow()
      expect(existsSync(logFile)).toBe(true)
      expect(existsSync(`${logFile}.1`)).toBe(true)
      expect(readFileSync(`${logFile}.1`, 'utf8')).toMatch(/started: mock[\s\S]*xxxx/)
      const m = mockDriver('meta2', [], { extraEnv: { AGENTD_TEST_EXTRA: 'yes' }, sessionMeta: { claudeCode: { options: { settingSources: ['project'] } } } })
      const s = await m.d.open(req())
      await s.close()
      expect(m.events().find((e) => e.event === 'start')!.env).toMatchObject({ claudecode: false, extra: 'yes' })
      expect(m.events().find((e) => e.event === 'new')!.meta).toEqual({ claudeCode: { options: { settingSources: ['project'] } } })
    } finally {
      if (saved === undefined) delete process.env.CLAUDECODE
      else process.env.CLAUDECODE = saved
    }
  })

  it('fails to open when the command does not exist', async () => {
    const bad = new AcpDriver({ id: 'x', contextFile: 'AGENTS.md', command: join(dir, 'nope'), args: [], log: silentLogger })
    await expect(bad.open(req())).rejects.toThrow(/ENOENT/)
  })
})

describe('AcpDriver: a harness that never answers', () => {
  // A mute "agent" that starts a grandchild, writes both pids, and never reads stdin.
  const pidFile = join(dir, 'mute-pids.json')
  const script = `const { spawn } = require('node:child_process');
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, g.pid]));
setInterval(() => {}, 1000);`
  const mute = (openTimeoutMs: number) =>
    new AcpDriver({ id: 'mute', contextFile: 'CLAUDE.md', command: process.execPath, args: ['-e', script], log: silentLogger, openTimeoutMs, closeTimeoutMs: 200 })
  const pids = () => JSON.parse(readFileSync(pidFile, 'utf8')) as number[]
  const gone = async (ps: number[]) => {
    for (let i = 0; i < 50 && ps.some(alive); i++) await new Promise((r) => setTimeout(r, 50))
    return !ps.some(alive)
  }

  it('gives up after openTimeoutMs and kills the process and what it started', async () => {
    const t0 = Date.now()
    await expect(mute(700).open(req())).rejects.toThrow(/did not open a session within 700 ms/)
    expect(Date.now() - t0).toBeLessThan(3000)
    expect(await gone(pids())).toBe(true)
  })

  it('gives up when the signal aborts', async () => {
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 500)
    await expect(mute(60_000).open({ ...req(), signal: ac.signal })).rejects.toThrow(/cancelled/)
    expect(await gone(pids())).toBe(true)
  })
})
