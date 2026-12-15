import { existsSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempDir } from '../../test/helpers.ts'
import { ConfigError, agentSettings, defineConfig, loadConfig, parseConfig } from './index.ts'

const valid = () =>
  defineConfig({
    board: { name: 'home', dir: '.board' },
    owner: { actor: 'vercel:user:u_nick', timezone: 'America/Chicago' },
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
    expect(c.harnesses['claude-code']).toEqual({ command: '/base/cfg/bin/acp', args: ['/base/cfg/node_modules/x/index.js', '/base/y.js', '--flag', 'plain'], env: {} })
    expect(parseConfig(valid(), '/base').harnesses['claude-code']!.command).toBe('claude-agent-acp')
  })

  it('board: at most one of dir and url; neither is a hosted board', () => {
    const hosted = parseConfig({ ...valid(), board: { name: 'x' } }).board
    expect(hosted).toMatchObject({ name: 'x', kind: 'hosted', private: true })
    expect(hosted.dir).toBeUndefined()
    expect(errorOf({ ...valid(), board: { name: 'x', dir: 'a', url: 'http://127.0.0.1:4100/api/board' } })).toMatch(/board: set at most one of `dir`/)
    expect(parseConfig({ ...valid(), board: { name: 'x', url: 'http://127.0.0.1:4100/api/board' } }).board).toMatchObject({ kind: 'url', private: false })
    expect(parseConfig({ ...valid(), board: { name: 'x', dir: 'a' } }).board).toMatchObject({ kind: 'dir', private: false })
  })

  it('board: team is hosted only; private defaults to true on hosted and can be turned off', () => {
    expect(parseConfig({ ...valid(), board: { name: 'x', team: 'acme' } }).board).toMatchObject({ kind: 'hosted', team: 'acme', private: true })
    expect(parseConfig({ ...valid(), board: { name: 'x', private: false } }).board.private).toBe(false)
    expect(parseConfig({ ...valid(), board: { name: 'x', url: 'http://127.0.0.1:4100/api/board', private: true } }).board.private).toBe(true)
    expect(errorOf({ ...valid(), board: { name: 'x', dir: 'a', team: 'acme' } })).toMatch(/board.team: `team` is for a hosted board only/)
    expect(errorOf({ ...valid(), board: { name: 'x', dir: 'a', private: true } })).toMatch(/board.private: a `dir` board/)
    expect(errorOf({ ...valid(), board: { name: 'x', id: 'b' } })).toMatch(/board: Unrecognized key/)
  })

  it('owner.actor is optional (defaults to the credentials\' person at startup)', () => {
    expect(parseConfig({ ...valid(), owner: { timezone: 'UTC' } }).owner.actor).toBeUndefined()
  })

  it('names the path of each problem', () => {
    const msg = errorOf({
      ...valid(),
      owner: { actor: 'vercel:user:u_nick', timezone: 'Mars/Olympus' },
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

  it('runs the adapter shipped with agentd when the harness has no command or args, or no harnesses are given', () => {
    const { harnesses: _h, defaults: _d, ...rest } = valid()
    for (const input of [{ ...valid(), harnesses: { 'claude-code': {} } }, { ...rest, defaults: { limits: { runMinutes: 10, sendsPerRun: 3 } } }]) {
      const h = parseConfig(input, '/base').harnesses['claude-code']!
      expect(h.command).toBe(process.execPath)
      expect(h.args).toHaveLength(1)
      expect(h.args[0]).toMatch(/claude-agent-acp[/\\]dist[/\\]index\.js$/)
      expect(existsSync(h.args[0]!)).toBe(true)
    }
    // args without a command run under this Node.
    expect(parseConfig({ ...valid(), harnesses: { 'claude-code': { args: ['./acp.js'] } } }, '/base').harnesses['claude-code']).toMatchObject({ command: process.execPath, args: ['/base/acp.js'] })
  })

  it('expands ~/ in home, board.dir and harness paths', () => {
    const c = parseConfig({ ...valid(), home: '~/agents', board: { name: 'home', dir: '~/.board' }, harnesses: { 'claude-code': { command: '~/bin/acp', args: ['~/x.js'] } } }, '/base')
    expect(c.home).toBe(join(homedir(), 'agents'))
    expect(c.board.dir).toBe(join(homedir(), '.board'))
    expect(c.harnesses['claude-code']).toMatchObject({ command: join(homedir(), 'bin/acp'), args: [join(homedir(), 'x.js')] })
  })

  it('caps runMinutes at a day', () => {
    expect(errorOf({ ...valid(), defaults: { harness: 'claude-code', limits: { runMinutes: 1441, sendsPerRun: 1 } } })).toContain('defaults.limits.runMinutes: at most 1440')
  })

  it('takes the permission mode from the agent, else the harness, else bypassPermissions; and env and settingSources', () => {
    const c = parseConfig({
      ...valid(),
      harnesses: { 'claude-code': { command: 'acp', permissionMode: 'acceptEdits', env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }, settingSources: ['project'] } },
      agents: { a: { instructions: 'x' }, b: { instructions: 'y', permissionMode: 'default' } },
    })
    expect(agentSettings(c, 'a').permissionMode).toBe('acceptEdits')
    expect(agentSettings(c, 'b').permissionMode).toBe('default')
    expect(agentSettings(c, 'a').harness).toMatchObject({ env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }, settingSources: ['project'] })
    expect(agentSettings(parseConfig(valid()), 'assistant').permissionMode).toBe('bypassPermissions')
    expect(errorOf({ ...valid(), agents: { a: { instructions: 'x', permissionMode: 'yolo' } } })).toContain('agents.a.permissionMode')
    expect(errorOf({ ...valid(), harnesses: { 'claude-code': { command: 'x', bogus: 1 } } })).toMatch(/harnesses.claude-code/)
  })

  it('per agent: visibility defaults from board.private, respondTo from visibility, sendsPerHour 10, notices on', () => {
    const hosted = { ...valid(), board: { name: 'agents' } }
    expect(agentSettings(parseConfig(hosted, '/b'), 'assistant')).toMatchObject({ visibility: 'private', respondTo: 'owner', allow: [], respondWhen: 'always', sendsPerHour: 10, linkNotice: true })
    expect(agentSettings(parseConfig(valid(), '/b'), 'assistant')).toMatchObject({ visibility: 'team', respondTo: 'team' })
    const mixed = parseConfig({ ...hosted, agents: { a: { instructions: 'x', visibility: 'team' }, b: { instructions: 'y', respondTo: 'anyone', allow: ['vercel:user:u_1'], respondWhen: 'mention', sendsPerHour: 3 } } }, '/b')
    expect(agentSettings(mixed, 'a')).toMatchObject({ visibility: 'team', respondTo: 'team' })
    expect(agentSettings(mixed, 'b')).toMatchObject({ visibility: 'private', respondTo: 'anyone', allow: ['vercel:user:u_1'], respondWhen: 'mention', sendsPerHour: 3 })
  })

  it('refuses a private agent on a dir board, and Slack for a private agent without acknowledgePublic', () => {
    expect(errorOf({ ...valid(), agents: { assistant: { instructions: 'x', visibility: 'private' } } })).toMatch(/agents\.assistant\.visibility: a `dir` board has no people/)
    const hosted = { ...valid(), board: { name: 'agents' } }
    expect(errorOf({ ...hosted, agents: { assistant: { instructions: 'x', slack: { channel: '#agents' } } } })).toMatch(/agents\.assistant\.slack: assistant is a private agent, but everyone in the Slack channel #agents will read/)
    expect(() => parseConfig({ ...hosted, agents: { assistant: { instructions: 'x', slack: { channel: '#agents', acknowledgePublic: true } } } })).not.toThrow()
    expect(() => parseConfig({ ...hosted, agents: { assistant: { instructions: 'x', visibility: 'team', slack: { channel: 'C0123ABCD' } } } })).not.toThrow()
    expect(errorOf({ ...hosted, agents: { assistant: { instructions: 'x', visibility: 'team', slack: { channel: 'agents' } } } })).toMatch(/slack\.channel: a Slack channel as #name/)
    expect(errorOf({ ...valid(), agents: { assistant: { instructions: 'x', sendsPerHour: 0 } } })).toMatch(/sendsPerHour/)
    expect(errorOf({ ...valid(), agents: { assistant: { instructions: 'x', respondTo: 'everyone' } } })).toMatch(/respondTo/)
  })
})
