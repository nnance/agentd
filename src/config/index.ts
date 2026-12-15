// agentd configuration: `defineConfig` for `agentd.config.ts`, validation, and the loader.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'

const name = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'must be lowercase letters, digits and dashes, starting with a letter')

/**
 * How the harness is allowed to act. `bypassPermissions` (the default: full auto) asks nothing;
 * where the harness refuses it (Claude Code as root, or settings that disable it) agentd falls
 * back to the harness's default mode and approves every request itself. Names are Claude Code's.
 */
export const PERMISSION_MODES = ['bypassPermissions', 'acceptEdits', 'default', 'dontAsk', 'auto', 'plan'] as const
const permissionMode = z.enum(PERMISSION_MODES)

const harness = z
  .object({
    /** A program on PATH, or a path (relative to the config file's folder, or `~/`). Default: this Node. */
    command: z.string().min(1).optional(),
    /**
     * Arguments; ones starting with ./ or ../ are paths relative to the config file's folder.
     * For `claude-code`, leaving out both `command` and `args` runs the adapter agentd ships with.
     */
    args: z.array(z.string()).optional(),
    /** Added to the harness's environment after agentd strips credentials from it (see README). */
    env: z.record(z.string(), z.string()).default({}),
    /** Claude Code only: which settings files the session loads. Default: the harness's own (user, project, local). */
    settingSources: z.array(z.enum(['user', 'project', 'local'])).optional(),
    permissionMode: permissionMode.optional(),
  })
  .strict()

const limits = z.object({
  /** At most a day: a run is one turn, not a job. */
  runMinutes: z.number().positive().max(24 * 60, 'at most 1440 (24 hours)'),
  sendsPerRun: z.number().int().min(0),
})

const schema = z
  .object({
    board: z
      .object({ name: z.string().min(1), dir: z.string().min(1).optional(), url: z.url().optional() })
      .refine((b) => (b.dir === undefined) !== (b.url === undefined), 'set exactly one of `dir` (local board) or `url` (vb serve)'),
    owner: z.object({ actor: z.string().min(1), timezone: z.string().refine(isValidTimezone, 'unknown time zone (use an IANA name such as Europe/London)') }),
    harnesses: z.object({ 'claude-code': harness.optional() }).strict().default({ 'claude-code': { env: {} } }),
    defaults: z.object({ harness: z.enum(['claude-code']).default('claude-code'), limits }),
    agents: z.record(
      name,
      z.object({ instructions: z.string().min(1), harness: z.enum(['claude-code']).optional(), permissionMode: permissionMode.optional() }).strict(),
    ),
    /** Where agent homes live: `<home>/agents/<name>/home`. Default `~/.agentd`. */
    home: z.string().min(1).optional(),
    /** Quiet time before a batch runs, so a burst becomes one run. Default 3000 ms. */
    debounceMs: z.number().int().min(0).default(3000),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (Object.keys(c.agents).length === 0) ctx.addIssue({ code: 'custom', path: ['agents'], message: 'define at least one agent' })
    for (const [agent, a] of Object.entries(c.agents)) {
      const h = a.harness ?? c.defaults.harness
      if (!c.harnesses[h]) ctx.addIssue({ code: 'custom', path: ['agents', agent, 'harness'], message: `harness ${h} is not configured under \`harnesses\`` })
    }
  })

export type AgentdConfigInput = z.input<typeof schema>
type Parsed = z.output<typeof schema>
export type HarnessId = keyof Parsed['harnesses']
/** A harness's settings after `parseConfig`: command and args filled in, paths absolute. */
export type HarnessConfig = Omit<z.output<typeof harness>, 'command' | 'args'> & { command: string; args: string[] }
export type AgentdConfig = Omit<Parsed, 'harnesses'> & { home: string; harnesses: { [K in HarnessId]?: HarnessConfig } }
export type PermissionMode = (typeof PERMISSION_MODES)[number]
export type Limits = z.output<typeof limits>

/**
 * Identity helper for `agentd.config.ts`: gives the config object its type. Only for a config that
 * can import `agentd`; a plain `export default { ... }` works anywhere (see README).
 */
export function defineConfig(config: AgentdConfigInput): AgentdConfigInput {
  return config
}

export class ConfigError extends Error {
  override name = 'ConfigError'
}

/** Validates a config object. Relative paths resolve against `baseDir` (the config file's folder); `~/` is the user's home. */
export function parseConfig(input: unknown, baseDir = process.cwd()): AgentdConfig {
  const r = schema.safeParse(input)
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  ${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`)
    throw new ConfigError(`invalid agentd config:\n${lines.join('\n')}`)
  }
  const c = r.data
  const tilde = (p: string) => (p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p)
  const abs = (p: string) => {
    const t = tilde(p)
    return isAbsolute(t) ? t : resolve(baseDir, t)
  }
  // The harness runs in the agent's home, so a relative path in its command line must be made
  // absolute here: the command when it names a path, and args that start with ./ or ../ or ~/.
  const isPath = (p: string) => p.startsWith('./') || p.startsWith('../') || p.startsWith('~/')
  const harnesses: AgentdConfig['harnesses'] = {}
  for (const [id, h] of Object.entries(c.harnesses) as [HarnessId, z.output<typeof harness> | undefined][]) {
    if (!h) continue
    const { command, args, ...rest } = h
    let cmd = command === undefined ? process.execPath : command.includes('/') || command.startsWith('~') ? abs(command) : command
    let argv = (args ?? []).map((a) => (isPath(a) ? abs(a) : a))
    if (id === 'claude-code' && command === undefined && args === undefined) {
      cmd = process.execPath
      argv = [bundledAdapter()]
    }
    harnesses[id] = { ...rest, command: cmd, args: argv }
  }
  return {
    ...c,
    harnesses,
    board: { ...c.board, ...(c.board.dir ? { dir: abs(c.board.dir) } : {}) },
    home: c.home ? abs(c.home) : join(homedir(), '.agentd'),
  }
}

/** The entry of the claude-agent-acp adapter installed with agentd (its `bin`). */
export function bundledAdapter(): string {
  const require = createRequire(import.meta.url)
  let pkgFile: string
  try {
    pkgFile = require.resolve('@agentclientprotocol/claude-agent-acp/package.json')
  } catch {
    throw new ConfigError('harnesses.claude-code: no command given, and the claude-agent-acp adapter is not installed with agentd (npm install)')
  }
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as { bin?: string | Record<string, string> }
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.['claude-agent-acp']
  if (!bin) throw new ConfigError('harnesses.claude-code: the installed claude-agent-acp names no entry point; set command and args')
  return resolve(dirname(pkgFile), bin)
}

/** Loads `agentd.config.ts` (or .js/.mjs): its default export, validated. */
export async function loadConfig(path: string): Promise<AgentdConfig> {
  const file = resolve(path)
  let mod: { default?: unknown }
  try {
    mod = await import(pathToFileURL(file).href)
  } catch (e) {
    throw new ConfigError(`cannot load ${file}: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (mod.default === undefined) throw new ConfigError(`${file} has no default export`)
  return parseConfig(mod.default, dirname(file))
}

/** Settings an agent runs with: its own, else the defaults. */
export function agentSettings(config: AgentdConfig, agent: string) {
  const a = config.agents[agent]
  if (!a) throw new ConfigError(`no agent ${agent}`)
  const harnessId = a.harness ?? config.defaults.harness
  const harness = config.harnesses[harnessId]!
  const permissionMode: PermissionMode = a.permissionMode ?? harness.permissionMode ?? 'bypassPermissions'
  return { name: agent, instructions: a.instructions, harnessId, harness, permissionMode, limits: config.defaults.limits }
}

function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz })
    return true
  } catch {
    return false
  }
}
