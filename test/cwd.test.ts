// Agents that run in a project checkout (`cwd`): the session's folder, nothing written there,
// instructions through the system prompt (or the first prompt), and a cwd change between runs.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { board, type Board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { ConfigError, parseConfig } from '../src/config/index.ts'
import { Daemon } from '../src/daemon.ts'
import { createLogger } from '../src/log.ts'
import { mockLog, repliesBy, runRecords, tempDir, testConfig, waitFor, type TestConfigOptions } from './helpers.ts'

const AGENT = 'board:client:assistant'
let cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanup.reverse()) await c()
  cleanup = []
})

function setup() {
  const dir = tempDir()
  const project = join(dir, 'checkout')
  mkdirSync(join(project, '.claude'), { recursive: true })
  writeFileSync(join(project, 'CLAUDE.md'), '# The project\'s own instructions\n')
  writeFileSync(join(project, '.claude', 'settings.json'), '{}\n')
  const backend = local({ dir: join(dir, 'board') })
  const team: Board = board({ backend })
  const keepAlive = setInterval(() => {}, 1000)
  const daemons: Daemon[] = []
  const logs: Record<string, unknown>[] = []
  cleanup.push(async () => {
    for (const d of daemons) await d.stop()
    clearInterval(keepAlive)
    await backend.close()
  })
  const start = async (config: TestConfigOptions = {}) => {
    const d = new Daemon(parseConfig(testConfig(dir, config)), {
      log: createLogger({}, { write: (l) => logs.push(JSON.parse(l) as Record<string, unknown>) }),
      board: { team, close: async () => {} },
      cancelGraceMs: 500,
    })
    daemons.push(d)
    await d.start()
    return d
  }
  const stopAll = async () => {
    for (const d of daemons.splice(0)) await d.stop()
  }
  const listing = () => readdirSync(project, { recursive: true }).map(String).sort()
  return { dir, project, team, owner: team.as('owner'), start, stopAll, logs, listing }
}

describe('agent cwd', () => {
  it('runs the session in the checkout, writes nothing there, and carries the instructions in the system prompt', async () => {
    const { dir, project, team, owner, start, logs, listing } = setup()
    const before = listing()
    await start({ agent: { cwd: project } })
    const root = await owner.post('assistant/chat', 'what does this repo do?')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'reply')
    const created = mockLog(dir).find((e) => e.event === 'new')!
    expect(created.cwd).toBe(project)
    expect(created.processCwd).toBe(realpathSync(project)) // macOS: /var is /private/var
    expect(created.systemPrompt).toContain('You are assistant, a helpful test agent.')
    expect(created.systemPrompt).toContain('## How agentd runs you')
    expect(created.systemPrompt).toContain(`Your working directory is a project checkout, ${project}`)
    expect(listing()).toEqual(before)
    expect(readFileSync(join(project, 'CLAUDE.md'), 'utf8')).toBe('# The project\'s own instructions\n')
    expect(existsSync(join(dir, 'agentd-home', 'agents', 'assistant'))).toBe(true)
    expect(existsSync(join(dir, 'agentd-home', 'agents', 'assistant', 'home', 'CLAUDE.md'))).toBe(false)
    expect(logs.find((l) => l.msg === 'agent profile ready')).toMatchObject({ cwd: project })
  })

  it('a harness with no appended system prompt gets it at the start of a new session\'s first prompt only', async () => {
    const { dir, project, team, owner, start } = setup()
    await start({ agent: { cwd: project }, flags: ['--no-append'] })
    const root = await owner.post('assistant/chat', 'first')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'first reply')
    await owner.reply(root.id, 'second')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 2, 'second reply')
    const prompts = mockLog(dir).filter((e) => e.event === 'prompt')
    expect(prompts[0]!.text).toMatch(/^You are assistant, an always-on agent run by agentd\./)
    expect(prompts[0]!.text).toContain('You are assistant, a helpful test agent.')
    expect(prompts[0]!.text).toContain('---\n\nNew activity on the board for you.')
    expect(prompts[1]!.text).toMatch(/^New activity on the board for you\./)
    expect(mockLog(dir).filter((e) => e.event === 'resume')).toHaveLength(1)
  })

  it('a cwd change between runs: the thread starts a new session, warned once, no failed run', async () => {
    const { dir, project, team, owner, start, stopAll, logs } = setup()
    await start()
    const root = await owner.post('assistant/chat', 'before the move')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 1, 'first reply')
    await waitFor(async () => (await runRecords(team, 'assistant')).some((l) => l['agentd.status'] === 'sent'), 'first run settled')
    await stopAll()
    await start({ agent: { cwd: project } })
    await owner.reply(root.id, 'after the move')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 2, 'second reply')
    await owner.reply(root.id, 'and again')
    await waitFor(async () => (await repliesBy(team, root.id, AGENT)).length === 3, 'third reply')
    const events = mockLog(dir)
    expect(events.filter((e) => e.event === 'new').map((e) => e.cwd)).toEqual([join(dir, 'agentd-home', 'agents', 'assistant', 'home'), project])
    expect(events.filter((e) => e.event === 'resume')).toHaveLength(1) // the third run, in the new folder
    expect(logs.filter((l) => l.msg === 'the agent\'s cwd changed since this thread\'s session: starting a new session')).toHaveLength(1)
    expect(logs.filter((l) => String(l.msg).startsWith('session/'))).toEqual([])
    await waitFor(async () => (await runRecords(team, 'assistant')).filter((l) => l['agentd.status'] === 'sent').length === 3, 'three sent')
    expect((await runRecords(team, 'assistant')).map((l) => l['agentd.status'])).not.toContain('failed')
  })

  it('two agents can share a checkout', async () => {
    const { project, team, owner, start, logs } = setup()
    await start({ agents: ['assistant', 'reviewer'], agent: { cwd: project } })
    const a = await owner.post('assistant/chat', 'hi a')
    const b = await owner.post('reviewer/chat', 'hi b')
    // On a timeout, say what the daemon logged above info (a flake seen once on macOS CI).
    const explain = (e: unknown) => {
      throw new Error(`${String(e)}\n${JSON.stringify(logs.filter((l) => l.level !== 'info'), null, 1)}`)
    }
    await waitFor(async () => (await repliesBy(team, a.id, AGENT)).length === 1, 'assistant reply').catch(explain)
    await waitFor(async () => (await repliesBy(team, b.id, 'board:client:reviewer')).length === 1, 'reviewer reply').catch(explain)
  })

  it('a missing folder or a file is a config error naming the agent', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'file'), 'x')
    const err = (cwd: string) => {
      try {
        parseConfig(testConfig(dir, { agent: { cwd } }), dir)
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError)
        return (e as Error).message
      }
      throw new Error('expected a ConfigError')
    }
    expect(err('nope')).toContain(`agents.assistant.cwd: ${join(dir, 'nope')} does not exist`)
    expect(err('./file')).toContain(`agents.assistant.cwd: ${join(dir, 'file')} is not a directory`)
    expect(parseConfig(testConfig(dir, { agent: { cwd: '.' } }), dir).agents.assistant!.cwd).toBe(dir)
  })
}, 60_000)
