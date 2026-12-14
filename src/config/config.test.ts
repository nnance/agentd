import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempDir } from '../../test/helpers.ts'
import { ConfigError, agentSettings, defineConfig, loadConfig, parseConfig } from './index.ts'

const valid = () =>
  defineConfig({
    board: { name: 'home', dir: '.board' },
    owner: { actor: 'nick', timezone: 'America/Chicago' },
    harnesses: { 'claude-code': { command: 'claude-agent-acp' } },
    defaults: { harness: 'claude-code', limits: { runMinutes: 10, sendsPerRun: 3 } },
    agents: { assistant: { instructions: 'Be useful.' } },
  })

const errorOf = (input: unknown) => {
  try {
    parseConfig(input, '/base')
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError)
    return (e as Error).message
  }
  throw new Error('expected a ConfigError')
}

describe('config', () => {
  it('accepts a valid config, applies defaults, resolves paths against the config folder', () => {
    const c = parseConfig(valid(), '/base')
    expect(c.board.dir).toBe('/base/.board')
    expect(c.debounceMs).toBe(3000)
    expect(c.home).toMatch(/\.agentd$/)
    expect(c.harnesses['claude-code']!.args).toEqual([])
    expect(agentSettings(c, 'assistant')).toMatchObject({ harnessId: 'claude-code', limits: { runMinutes: 10, sendsPerRun: 3 } })
  })

  it('resolves relative harness paths against the config folder (the harness runs in the agent home)', () => {
    const c = parseConfig({ ...valid(), harnesses: { 'claude-code': { command: 'bin/acp', args: ['./node_modules/x/index.js', '../y.js', '--flag', 'plain'] } } }, '/base/cfg')
    expect(c.harnesses['claude-code']).toEqual({ command: '/base/cfg/bin/acp', args: ['/base/cfg/node_modules/x/index.js', '/base/y.js', '--flag', 'plain'] })
    expect(parseConfig(valid(), '/base').harnesses['claude-code']!.command).toBe('claude-agent-acp')
  })

  it('requires exactly one of board.dir and board.url', () => {
    expect(errorOf({ ...valid(), board: { name: 'x' } })).toMatch(/board: set exactly one of `dir`/)
    expect(errorOf({ ...valid(), board: { name: 'x', dir: 'a', url: 'http://127.0.0.1:4100/api/board' } })).toMatch(/exactly one/)
    expect(parseConfig({ ...valid(), board: { name: 'x', url: 'http://127.0.0.1:4100/api/board' } }).board.url).toBeDefined()
  })

  it('names the path of each problem', () => {
    const msg = errorOf({
      ...valid(),
      owner: { actor: 'nick', timezone: 'Mars/Olympus' },
      defaults: { harness: 'claude-code', limits: { runMinutes: 0, sendsPerRun: 1.5 } },
      agents: { 'Bad Name': { instructions: 'x' } },
    })
    expect(msg).toContain('owner.timezone: unknown time zone')
    expect(msg).toContain('defaults.limits.runMinutes')
    expect(msg).toContain('defaults.limits.sendsPerRun')
    expect(msg).toContain('agents.Bad Name')
  })

  it('rejects unknown keys, unknown harnesses, unconfigured harnesses and empty agents', () => {
    expect(errorOf({ ...valid(), extra: 1 })).toMatch(/Unrecognized key/)
    expect(errorOf({ ...valid(), harnesses: { codex: { command: 'x' } } })).toMatch(/harnesses/)
    expect(errorOf({ ...valid(), harnesses: {} })).toContain('agents.assistant.harness: harness claude-code is not configured')
    expect(errorOf({ ...valid(), agents: {} })).toContain('agents: define at least one agent')
    expect(errorOf({ ...valid(), agents: { a: { instructions: '' } } })).toContain('agents.a.instructions')
  })

  it('loads agentd.config.ts from disk', async () => {
    const dir = tempDir('agentd-config-')
    const file = join(dir, 'agentd.config.ts')
    writeFileSync(file, `const c: Record<string, unknown> = ${JSON.stringify(valid())}\nexport default c\n`)
    const c = await loadConfig(file)
    expect(c.board.dir).toBe(join(dir, '.board'))
    writeFileSync(join(dir, 'none.ts'), 'export const x = 1\n')
    await expect(loadConfig(join(dir, 'none.ts'))).rejects.toThrow(/no default export/)
    await expect(loadConfig(join(dir, 'missing.ts'))).rejects.toThrow(/cannot load/)
  })
})
