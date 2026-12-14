import { readFileSync } from 'node:fs'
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
const events = () => readFileSync(join(dir, 'mock.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { event: string; pid: number; sessionId?: string; systemPrompt?: string })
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
    await s.close()
    await s.close()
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
