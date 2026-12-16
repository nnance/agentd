// Where Claude Code keeps an agent's auto-memory, for a session's working directory.
//
// Sources (installed versions: @anthropic-ai/claude-agent-sdk 0.3.341, the SDK the claude-agent-acp
// 0.117 adapter runs Claude Code through):
// - `sdk.d.ts`, setting `autoMemoryDirectory`: "Custom directory path for auto-memory storage.
//   Supports ~/ prefix for home directory expansion. Ignored if set in projectSettings (checked-in
//   .claude/settings.json) for security. When unset, defaults to
//   ~/.claude/projects/<sanitized-cwd>/memory/." Also `autoMemoryEnabled` ("When false, Claude
//   will not read from or write to the auto-memory directory").
// - `sdk.mjs`, the project folder name for a cwd: `e.replace(/[^a-zA-Z0-9]/g, "-")`, and past 200
//   characters the first 200 then `-<hash>` (a hash this module does not compute: a long name is
//   found by its prefix instead). An env override `CLAUDE_CODE_PROJECT_DIR_NAME` exists; on macOS
//   the path is Unicode-normalized first (the name is taken from the same string).
// - The adapter's `paths.js`: the configuration folder is `CLAUDE_CONFIG_DIR`, or `~/.claude`, and
//   sessions are under `<config>/projects`.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Claude Code's configuration folder: `CLAUDE_CONFIG_DIR`, or `~/.claude`. */
export function claudeConfigDir(env: Record<string, string | undefined> = process.env): string {
  const dir = env.CLAUDE_CONFIG_DIR?.trim()
  return dir ? dir : join(homedir(), '.claude')
}

const MAX_NAME = 200

/** The project folder's name Claude Code derives from a cwd: every character not a letter or digit becomes `-`. */
export function projectDirName(cwd: string): string {
  const p = process.platform === 'darwin' ? cwd.normalize('NFC') : cwd
  return p.replace(/[^a-zA-Z0-9]/g, '-')
}

export interface MemoryDirInfo {
  dir: string
  /** How it was found: the agent's `memory.dir`, the user settings' `autoMemoryDirectory`, or the default. */
  from: 'config' | 'settings' | 'default'
}

/**
 * The auto-memory folder for sessions run in `cwd`: `memory.dir` from agentd's config if given,
 * else `autoMemoryDirectory` from the user's Claude Code settings, else
 * `<config>/projects/<name>/memory`. A folder name past 200 characters gets a hash suffix agentd
 * can't compute: the one folder that starts with the first 200 is used, if exactly one does.
 */
export function memoryDir(cwd: string, o: { configured?: string; env?: Record<string, string | undefined> } = {}): MemoryDirInfo {
  if (o.configured) return { dir: o.configured, from: 'config' }
  const config = claudeConfigDir(o.env)
  const fromSettings = userSettingsMemoryDir(config)
  if (fromSettings) return { dir: fromSettings, from: 'settings' }
  const env = o.env ?? process.env
  const override = env.CLAUDE_CODE_PROJECT_DIR_NAME?.trim()
  let name = override || projectDirName(cwd)
  const projects = join(config, 'projects')
  if (!override && name.length > MAX_NAME) {
    const prefix = `${name.slice(0, MAX_NAME)}-`
    let hits: string[] = []
    try {
      hits = readdirSync(projects).filter((d) => d.startsWith(prefix))
    } catch {}
    name = hits.length === 1 ? hits[0]! : prefix
  }
  return { dir: join(projects, name, 'memory'), from: 'default' }
}

/** `autoMemoryDirectory` from `<config>/settings.json` (user settings), `~/` expanded. */
function userSettingsMemoryDir(config: string): string | undefined {
  const file = join(config, 'settings.json')
  if (!existsSync(file)) return undefined
  try {
    const v = (JSON.parse(readFileSync(file, 'utf8')) as { autoMemoryDirectory?: unknown }).autoMemoryDirectory
    if (typeof v !== 'string' || !v.trim()) return undefined
    return v === '~' ? homedir() : v.startsWith('~/') ? join(homedir(), v.slice(2)) : v
  } catch {
    return undefined
  }
}
