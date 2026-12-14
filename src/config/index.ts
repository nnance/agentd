// agentd configuration: `defineConfig` for `agentd.config.ts`, validation, and the loader.
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'

const name = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'must be lowercase letters, digits and dashes, starting with a letter')

const harness = z.object({
  /** A program on PATH, or a path (relative to the config file's folder). */
  command: z.string().min(1),
  /** Arguments; ones starting with ./ or ../ are paths relative to the config file's folder. */
  args: z.array(z.string()).default([]),
})

const limits = z.object({
  runMinutes: z.number().positive(),
  sendsPerRun: z.number().int().min(0),
})

const schema = z
  .object({
    board: z
      .object({ name: z.string().min(1), dir: z.string().min(1).optional(), url: z.url().optional() })
      .refine((b) => (b.dir === undefined) !== (b.url === undefined), 'set exactly one of `dir` (local board) or `url` (vb serve)'),
    owner: z.object({ actor: z.string().min(1), timezone: z.string().refine(isValidTimezone, 'unknown time zone (use an IANA name such as Europe/London)') }),
    harnesses: z.object({ 'claude-code': harness.optional() }).strict(),
    defaults: z.object({ harness: z.enum(['claude-code']), limits }),
    agents: z.record(name, z.object({ instructions: z.string().min(1), harness: z.enum(['claude-code']).optional() })),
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
export type AgentdConfig = z.output<typeof schema> & { home: string }
export type HarnessId = keyof AgentdConfig['harnesses']
export type HarnessConfig = z.output<typeof harness>
export type Limits = z.output<typeof limits>

/** Identity helper for `agentd.config.ts`: gives the config object its type. */
export function defineConfig(config: AgentdConfigInput): AgentdConfigInput {
  return config
}

export class ConfigError extends Error {
  override name = 'ConfigError'
}

/** Validates a config object. Relative paths resolve against `baseDir` (the config file's folder). */
export function parseConfig(input: unknown, baseDir = process.cwd()): AgentdConfig {
  const r = schema.safeParse(input)
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  ${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`)
    throw new ConfigError(`invalid agentd config:\n${lines.join('\n')}`)
  }
  const c = r.data
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(baseDir, p))
  // The harness runs in the agent's home, so a relative path in its command line must be made
  // absolute here: the command when it names a path, and args that start with ./ or ../.
  const relPath = (p: string) => p.startsWith('./') || p.startsWith('../')
  const harnesses = Object.fromEntries(
    Object.entries(c.harnesses).map(([id, h]) => [
      id,
      h && {
        command: h.command.includes('/') && !isAbsolute(h.command) ? abs(h.command) : h.command,
        args: h.args.map((a) => (relPath(a) ? abs(a) : a)),
      },
    ]),
  ) as typeof c.harnesses
  return {
    ...c,
    harnesses,
    board: { ...c.board, ...(c.board.dir ? { dir: abs(c.board.dir) } : {}) },
    home: c.home ? abs(c.home) : join(homedir(), '.agentd'),
  }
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
  return { name: agent, instructions: a.instructions, harnessId, harness: config.harnesses[harnessId]!, limits: config.defaults.limits }
}

function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz })
    return true
  } catch {
    return false
  }
}
