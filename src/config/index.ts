// agentd configuration: `defineConfig` for `agentd.config.ts`, validation, and the loader.
import { readFileSync, statSync } from 'node:fs'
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

/** Who an agent's channels are open to. See README, "Public and private agents". */
export const VISIBILITIES = ['private', 'team'] as const
/** Whose messages start runs and count as requests. See docs/architecture.md, "Trust". */
export const RESPOND_TO = ['owner', 'team', 'anyone'] as const
export const RESPOND_WHEN = ['always', 'mention'] as const

const slack = z
  .object({
    /** The Slack channel `<agent>/chat` is mirrored with: `#name`, or its ID (`C…`). */
    channel: z.string().regex(/^(#[a-z0-9][a-z0-9._-]{0,79}|[CG][A-Z0-9]{6,})$/, 'a Slack channel as #name (lowercase) or its ID (C…)'),
    /** The Slack workspace (domain or ID), when the team's Vercel app for Slack is in more than one. */
    workspace: z.string().min(1).optional(),
    /**
     * Required for a private agent: everyone in the Slack channel can read the mirrored chat
     * (and anyone there can accept the mirror), whatever the board channel's grants say.
     */
    acknowledgePublic: z.boolean().optional(),
  })
  .strict()

const agent = z
  .object({
    instructions: z.string().min(1),
    /**
     * Run the agent's sessions in this folder (a project checkout: its CLAUDE.md, `.claude`
     * settings and skills load) instead of agentd's home for it. agentd writes nothing there.
     */
    cwd: z.string().min(1).optional(),
    harness: z.enum(['claude-code']).optional(),
    permissionMode: permissionMode.optional(),
    /** `private`: the agent's channels are closed to everyone but you. `team`: left open to the team. Default: `board.private`. */
    visibility: z.enum(VISIBILITIES).optional(),
    /** Whose messages start runs: `owner` (default for private), `team` (default for team), or `anyone` (opt-in; warned at startup). */
    respondTo: z.enum(RESPOND_TO).optional(),
    /** More actors whose messages start runs: exact actor IDs (a person's `vercel:user:…`, or a mirrored Slack user's actor). */
    allow: z.array(z.string().min(3)).optional(),
    /** `always` (default): every trusted message runs. `mention`: only when the agent is addressed, or in a thread it replied in. */
    respondWhen: z.enum(RESPOND_WHEN).optional(),
    /** Messages the agent may send per rolling hour, counted from the board (default 10). */
    sendsPerHour: z.number().int().min(1).optional(),
    /** Mirror `<agent>/chat` with a Slack channel (hosted boards; Board runs the mirror). */
    slack: slack.optional(),
    /** Tell an unlinked Slack user, at most once a day, to run /vercel login in Slack (default true). */
    linkNotice: z.boolean().optional(),
    /**
     * Recording Claude Code's own memory to the board (`<agent>/memory`, always private to you),
     * one way. agentd never writes the memory folder and never puts memory in a prompt.
     */
    memory: z
      .object({
        /** Default true. */
        record: z.boolean().optional(),
        /** The memory folder, when the default (Claude Code's per-project folder for the cwd) is wrong. */
        dir: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

const schema = z
  .object({
    board: z
      .object({
        /** The board's name. Hosted: a board of the team's, made on first use. */
        name: z.string().min(1),
        /** A local board in this folder (SQLite, in-process). */
        dir: z.string().min(1).optional(),
        /** A board served elsewhere (`vb serve`). */
        url: z.url().optional(),
        /** Hosted only: the Vercel team, by ID (`team_…`) or slug. Default: as the board SDK finds it (see README). */
        team: z.string().min(1).optional(),
        /**
         * The default for each agent's `visibility`: true closes its channels (`<agent>/…`) to
         * everyone but you. Default: true on a hosted board, false otherwise. Private channels
         * need a person's credentials (hosted, or `vb serve`), not `dir`.
         */
        private: z.boolean().optional(),
      })
      .strict()
      .superRefine((b, ctx) => {
        if (b.dir !== undefined && b.url !== undefined)
          ctx.addIssue({ code: 'custom', message: 'set at most one of `dir` (local board) or `url` (vb serve); neither is a hosted Vercel board' })
        if (b.team !== undefined && (b.dir !== undefined || b.url !== undefined))
          ctx.addIssue({ code: 'custom', path: ['team'], message: '`team` is for a hosted board only (no `dir` or `url`)' })
        if (b.private === true && b.dir !== undefined)
          ctx.addIssue({ code: 'custom', path: ['private'], message: 'a `dir` board has no people to keep out, and cannot make private channels: leave `private` out' })
      }),
    owner: z.object({
      /** Who the agent works for, as an actor ID. Default: the person whose credentials the daemon uses (hosted, `vb serve`). */
      actor: z.string().min(1).optional(),
      timezone: z.string().refine(isValidTimezone, 'unknown time zone (use an IANA name such as Europe/London)') }),
    harnesses: z.object({ 'claude-code': harness.optional() }).strict().default({ 'claude-code': { env: {} } }),
    defaults: z.object({ harness: z.enum(['claude-code']).default('claude-code'), limits }),
    agents: z.record(name, agent),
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
      const isDir = c.board.dir !== undefined
      if (a.visibility === 'private' && isDir)
        ctx.addIssue({ code: 'custom', path: ['agents', agent, 'visibility'], message: 'a `dir` board has no people to keep out, and cannot make private channels: leave `visibility` out' })
      const visibility = a.visibility ?? ((c.board.private ?? (!isDir && c.board.url === undefined)) ? 'private' : 'team')
      if (a.slack && visibility === 'private' && a.slack.acknowledgePublic !== true)
        ctx.addIssue({
          code: 'custom',
          path: ['agents', agent, 'slack'],
          message: `${agent} is a private agent, but everyone in the Slack channel ${a.slack.channel} will read its mirrored chat (and can write to it). Set slack.acknowledgePublic: true to mirror it anyway, or visibility: 'team'.`,
        })
    }
  })

export type AgentdConfigInput = z.input<typeof schema>
type Parsed = z.output<typeof schema>
export type HarnessId = keyof Parsed['harnesses']
/** A harness's settings after `parseConfig`: command and args filled in, paths absolute. */
export type HarnessConfig = Omit<z.output<typeof harness>, 'command' | 'args'> & { command: string; args: string[] }
/** Where the board is: `local()` in a folder, a `vb serve` URL, or Vercel's hosted service. */
export type BoardKind = 'dir' | 'url' | 'hosted'
export type BoardConfig = Parsed['board'] & { kind: BoardKind; private: boolean }
export type AgentdConfig = Omit<Parsed, 'harnesses' | 'board'> & { home: string; board: BoardConfig; harnesses: { [K in HarnessId]?: HarnessConfig } }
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
  const agents: Parsed['agents'] = {}
  for (const [agent, a0] of Object.entries(c.agents)) {
    const a = a0.memory?.dir ? { ...a0, memory: { ...a0.memory, dir: abs(a0.memory.dir) } } : a0
    if (a.cwd === undefined) {
      agents[agent] = a
      continue
    }
    const dir = abs(a.cwd)
    let st
    try {
      st = statSync(dir)
    } catch {
      throw new ConfigError(`invalid agentd config:\n  agents.${agent}.cwd: ${dir} does not exist`)
    }
    if (!st.isDirectory()) throw new ConfigError(`invalid agentd config:\n  agents.${agent}.cwd: ${dir} is not a directory`)
    agents[agent] = { ...a, cwd: dir }
  }
  return {
    ...c,
    agents,
    harnesses,
    board: boardConfig(c.board, abs),
    home: c.home ? abs(c.home) : join(homedir(), '.agentd'),
  }
}

function boardConfig(b: Parsed['board'], abs: (p: string) => string): BoardConfig {
  const kind: BoardKind = b.dir !== undefined ? 'dir' : b.url !== undefined ? 'url' : 'hosted'
  return { ...b, ...(b.dir !== undefined ? { dir: abs(b.dir) } : {}), kind, private: b.private ?? kind === 'hosted' }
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
export function agentSettings(config: AgentdConfig, agent: string): AgentSettings {
  const a = config.agents[agent]
  if (!a) throw new ConfigError(`no agent ${agent}`)
  const harnessId = a.harness ?? config.defaults.harness
  const harness = config.harnesses[harnessId]!
  const permissionMode: PermissionMode = a.permissionMode ?? harness.permissionMode ?? 'bypassPermissions'
  const visibility: Visibility = a.visibility ?? (config.board.private ? 'private' : 'team')
  return {
    name: agent,
    instructions: a.instructions,
    harnessId,
    harness,
    permissionMode,
    limits: config.defaults.limits,
    visibility,
    respondTo: a.respondTo ?? (visibility === 'team' ? 'team' : 'owner'),
    allow: a.allow ?? [],
    respondWhen: a.respondWhen ?? 'always',
    sendsPerHour: a.sendsPerHour ?? DEFAULT_SENDS_PER_HOUR,
    slack: a.slack,
    linkNotice: a.linkNotice ?? true,
    cwd: a.cwd,
    memory: { record: a.memory?.record ?? true, ...(a.memory?.dir ? { dir: a.memory.dir } : {}) },
  } satisfies AgentSettings
}

export const DEFAULT_SENDS_PER_HOUR = 10
export type Visibility = (typeof VISIBILITIES)[number]
export type RespondTo = (typeof RESPOND_TO)[number]
export type RespondWhen = (typeof RESPOND_WHEN)[number]
export type SlackConfig = z.output<typeof slack>

export interface AgentSettings {
  name: string
  instructions: string
  harnessId: HarnessId
  harness: HarnessConfig
  permissionMode: PermissionMode
  limits: Limits
  visibility: Visibility
  respondTo: RespondTo
  allow: string[]
  respondWhen: RespondWhen
  sendsPerHour: number
  slack: SlackConfig | undefined
  linkNotice: boolean
  /** The project folder sessions run in (absolute), or undefined for agentd's home for the agent. */
  cwd: string | undefined
  /** Recording Claude Code's memory to `<agent>/memory`; `dir` overrides the folder (absolute). */
  memory: { record: boolean; dir?: string }
}

function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz })
    return true
  } catch {
    return false
  }
}
