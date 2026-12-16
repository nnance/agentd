import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { claudeConfigDir, memoryDir, projectDirName } from './path.ts'

const dirs: string[] = []
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'agentd-mem-path-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('Claude Code memory folder', () => {
  it('project folder name: every character not a letter or digit becomes a dash (sdk.mjs)', () => {
    expect(projectDirName('/Users/nick/code/agentd')).toBe('-Users-nick-code-agentd')
    expect(projectDirName('/home/u/.agentd/agents/my-agent/home')).toBe('-home-u--agentd-agents-my-agent-home')
    expect(projectDirName('/a b/c_d.e')).toBe('-a-b-c-d-e')
  })

  it('config folder: CLAUDE_CONFIG_DIR, else ~/.claude', () => {
    expect(claudeConfigDir({})).toBe(join(homedir(), '.claude'))
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: '/c' })).toBe('/c')
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: '  ' })).toBe(join(homedir(), '.claude'))
  })

  it('default: <config>/projects/<name>/memory', () => {
    const config = temp()
    expect(memoryDir('/Users/nick/code/agentd', { env: { CLAUDE_CONFIG_DIR: config } })).toEqual({ dir: join(config, 'projects', '-Users-nick-code-agentd', 'memory'), from: 'default' })
  })

  it("memory.dir wins; then the user settings' autoMemoryDirectory (~/ expanded)", () => {
    const config = temp()
    expect(memoryDir('/x', { configured: '/mine', env: { CLAUDE_CONFIG_DIR: config } })).toEqual({ dir: '/mine', from: 'config' })
    writeFileSync(join(config, 'settings.json'), JSON.stringify({ autoMemoryDirectory: '~/notes/memory' }))
    expect(memoryDir('/x', { env: { CLAUDE_CONFIG_DIR: config } })).toEqual({ dir: join(homedir(), 'notes/memory'), from: 'settings' })
  })

  it('CLAUDE_CODE_PROJECT_DIR_NAME names the folder', () => {
    const config = temp()
    expect(memoryDir('/x', { env: { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_PROJECT_DIR_NAME: 'proj' } }).dir).toBe(join(config, 'projects', 'proj', 'memory'))
  })

  it('a name past 200 characters: the one folder with that prefix and a hash suffix', () => {
    const config = temp()
    const cwd = `/${'a'.repeat(250)}`
    const prefix = projectDirName(cwd).slice(0, 200)
    mkdirSync(join(config, 'projects', `${prefix}-k3j2h1`), { recursive: true })
    expect(memoryDir(cwd, { env: { CLAUDE_CONFIG_DIR: config } }).dir).toBe(join(config, 'projects', `${prefix}-k3j2h1`, 'memory'))
  })
})
