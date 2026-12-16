// Record-only memory, end to end on a local() board: Claude Code's memory folder is recorded to
// `<agent>/memory` at startup and after each settled run, never put in a prompt, never the model's,
// and a failure to record never touches a run.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { board, type Board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { parseConfig } from '../src/config/index.ts'
import { Daemon } from '../src/daemon.ts'
import { doctor } from '../src/doctor.ts'
import { toolCan } from '../src/board/gateway.ts'
import { createLogger } from '../src/log.ts'
import { MEMORY_LABEL } from '../src/memory/recorder.ts'
import { checkSync, type SyncApi } from '../src/slack/sync.ts'
import { mockLog, runRecords, tempDir, testConfig, waitFor, type TestConfigOptions } from './helpers.ts'

let cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanup.reverse()) await c()
  cleanup = []
})

const SECRET_NOTE = 'remember-this-7f3a: the owner prefers pnpm'

async function setup(o: { config?: TestConfigOptions; wrap?: (team: Board) => Board } = {}) {
  const dir = tempDir()
  const backend = local({ dir: join(dir, 'board') })
  const team: Board = board({ backend })
  const keepAlive = setInterval(() => {}, 1000)
  const mem = join(dir, 'memory', 'assistant')
  mkdirSync(mem, { recursive: true })
  writeFileSync(join(mem, 'MEMORY.md'), `- ${SECRET_NOTE}\n`)
  const logs: Record<string, unknown>[] = []
  const log = createLogger({}, { write: (l) => logs.push(JSON.parse(l) as Record<string, unknown>) })
  const d = new Daemon(parseConfig(testConfig(dir, o.config)), { log, board: { team: o.wrap ? o.wrap(team) : team, close: async () => {} }, cancelGraceMs: 500, memoryRetry: { initialMs: 60_000, maxMs: 60_000 } })
  cleanup.push(async () => {
    await d.stop()
    clearInterval(keepAlive)
    await backend.close()
  })
  await d.start()
  return { dir, team, mem, d, logs, owner: team.as('owner') }
}

const files = async (team: Board) =>
  (await team.threads({ channel: 'assistant/memory', limit: 100 })).threads.map((t) => t.message).filter((m) => m.labels?.[MEMORY_LABEL.marker])

describe('record-only memory', () => {
  it('recorded at startup and after a settled run; never in a prompt; not shared without a cwd', async () => {
    const { dir, team, mem, d, owner } = await setup()
    await waitFor(async () => (await files(team)).length === 1, 'recorded at startup')
    expect((await files(team))[0]!.labels).toMatchObject({ [MEMORY_LABEL.path]: 'MEMORY.md', [MEMORY_LABEL.shared]: 'false' })
    // Claude Code writes a new memory during the run; agentd records it after the run settles.
    writeFileSync(join(mem, 'build.md'), 'npm test runs vitest\n')
    await owner.post('assistant/chat', 'hello')
    await waitFor(async () => (await runRecords(team, 'assistant')).some((l) => l['agentd.status'] === 'sent'), 'sent')
    await waitFor(async () => (await files(team)).length === 2, 'recorded after the run')
    await d.memory.get('assistant')!.idle()
    // agentd adds no memory layer: nothing of the memory reaches the session.
    const events = mockLog(dir)
    const seen = JSON.stringify(events.filter((e) => e.event === 'new' || e.event === 'prompt'))
    expect(seen.length).toBeGreaterThan(100)
    expect(seen).not.toContain('remember-this-7f3a')
    expect(seen).not.toContain('npm test runs vitest')
  })

  it("the model's handle has no access to the memory channel", async () => {
    const { team } = await setup()
    await waitFor(async () => (await files(team)).length === 1, 'recorded')
    expect(Object.keys(toolCan('assistant'))).toEqual(['assistant/chat', 'assistant/events'])
    const model = team.as('assistant', { can: toolCan('assistant') })
    const page = await model.threads({ channel: 'assistant/memory', limit: 10 }).catch(() => ({ threads: [] }))
    expect(page.threads).toEqual([])
  })

  it('a failure to record never fails or delays a run: a warning, and the run settles sent', async () => {
    // The memory channel's reads fail; everything else works.
    const wrap = (team: Board): Board =>
      new Proxy(team, {
        get(target, prop) {
          const v = Reflect.get(target, prop) as unknown
          if (prop === 'as')
            return (name: string, o?: Parameters<Board['as']>[1]) => {
              // The model's handle (with `can`) as it is: vb() needs the real object.
              if (o) return target.as(name, o)
              return new Proxy(target.as(name), {
                get(t, p) {
                  const f = Reflect.get(t, p) as unknown
                  if (p === 'threads') return async (q: { channel?: string }) => (q?.channel === 'assistant/memory' ? Promise.reject(new Error('board down for memory')) : (f as Board['threads']).call(t, q as never))
                  return typeof f === 'function' ? (f as (...a: unknown[]) => unknown).bind(t) : f
                },
              })
            }
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v
        },
      })
    const { team, owner, logs } = await setup({ wrap })
    await owner.post('assistant/chat', 'hello')
    await waitFor(async () => (await runRecords(team, 'assistant')).some((l) => l['agentd.status'] === 'sent'), 'sent despite the memory failure')
    expect(logs.some((l) => l.msg === "could not record the agent's memory to the board; will try again" && l.level === 'warn')).toBe(true)
    expect(logs.filter((l) => l.level === 'error')).toEqual([])
  })

  it('memory.record false: no channel, nothing recorded', async () => {
    const { team, logs } = await setup({ config: { agent: { memory: { record: false } } } })
    expect((await team.channels({ prefix: 'assistant/', limit: 50 })).channels.map((c) => c.path)).not.toContain('assistant/memory')
    expect(logs.some((l) => l.msg === "not recording the agent's memory (memory.record: false)")).toBe(true)
  })

  it('an agent in a project checkout: its memory is labelled shared', async () => {
    const project = tempDir()
    const { team } = await setup({ config: { agent: { cwd: project } } })
    await waitFor(async () => (await files(team)).length === 1, 'recorded')
    expect((await files(team))[0]!.labels?.[MEMORY_LABEL.shared]).toBe('true')
  })

  it('doctor: the memory folder, files and skipped there, and what the board holds', async () => {
    const { dir, team, mem } = await setup()
    writeFileSync(join(mem, '.env'), 'X=1')
    await waitFor(async () => (await files(team)).length === 1, 'recorded')
    const lines: string[] = []
    await doctor(parseConfig(testConfig(dir)), { board: { team, close: async () => {} }, out: (l) => lines.push(l) })
    const text = lines.join('\n')
    expect(text).toContain(`memory: ${mem} (memory.dir): 1 file(s), 1 skipped`)
    expect(text).toMatch(/memory on the board \(assistant\/memory\): 1 file\(s\) recorded, last \d{4}-/)
  })

  it('agentd refuses to mirror a memory channel with Slack', async () => {
    const api = { syncs: async () => [], createSync: async () => Promise.reject(new Error('should not be asked')) } as unknown as SyncApi
    await expect(checkSync(api, 'assistant/memory', { channel: '#x' }, { create: true, board: 'b' })).rejects.toThrow(/never mirrored/)
  })
}, 60_000)
