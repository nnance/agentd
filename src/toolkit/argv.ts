// What the model may pass to `vb()` through the `board` tool.
import { commandWord } from '@vercel/board/cli'

/**
 * Global flags that change who or where a command runs as. `--as` switches the profile of a
 * narrowed handle (spike: board API facts), `--avatar` changes how the author shows, and the rest
 * pick another board or team. None has a short form in board 0.81.
 */
export const FORBIDDEN_FLAGS = ['as', 'avatar', 'url', 'scope', 'team', 'name', 'ensure'] as const

/**
 * Commands the tool never runs. `refuse` in `vb()` matches the top-level command word only.
 * Blocking ones (`tail`, `wait`), the daemon's own (`inbox`, schedules), admin and sync ones,
 * `tasks` (`tasks run` runs a program), and the ones about a machine or files.
 */
export const REFUSED_COMMANDS = [
  'tail', 'wait', 'inbox', 'schedule', 'schedules', 'grants', 'sync', 'syncs', 'sources',
  'serve', 'inspect', 'hooks', 'conformance', 'tasks', 'download', 'list', 'channels',
  'whoami', 'identity', 'login', 'logout',
]

/** Commands that put a message on the board: counted against `sendsPerRun`, made idempotent. */
export const SEND_COMMANDS = ['post', 'reply']
/** Commands that change messages already on the board: also counted against `sendsPerRun`. */
export const CHANGE_COMMANDS = ['edit', 'delete']

/** Commands whose text the tool's `text` field carries. */
export const TEXT_COMMANDS = ['post', 'reply', 'edit']

/**
 * Options of the text commands in board 0.81 (`vb post|reply|edit --help`, plus the globals the
 * tool allows). A dash-leading argument that is none of these is text ("- a bullet", "-5").
 */
const TEXT_COMMAND_OPTIONS = ['label', 'file', 'schema', 'attach', 'no-sync', 'idempotency-key', 'after', 'if-revision', 'json', 'help', 'h']

export type Kind = 'send' | 'change' | 'react' | 'other'
export type Checked = { ok: true; command: string | undefined; kind: Kind } | { ok: false; error: string }
export type Prepared = { ok: true; argv: string[]; command: string | undefined; kind: Kind } | { ok: false; error: string }

/** The arguments before `--`: the only ones vb reads as options. */
function optionPart(argv: string[]): string[] {
  const i = argv.indexOf('--')
  return i < 0 ? argv : argv.slice(0, i)
}

function isHelp(opts: string[]): boolean {
  return opts.some((a) => a === '--help' || a === '-h')
}

export function checkArgv(argv: unknown): Checked {
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === 'string'))
    return { ok: false, error: 'args must be a non-empty array of strings, e.g. ["read", "42"]' }
  const opts = optionPart(argv)
  for (const a of opts) {
    const flag = forbiddenFlag(a)
    if (flag) return { ok: false, error: `--${flag} is not allowed: this tool always acts as you, on this board` }
  }
  const command = commandWord([...opts])
  if (command && REFUSED_COMMANDS.includes(command)) return { ok: false, error: `${command} isn't available in this tool` }
  // `post --help` prints help and sends nothing.
  const kind: Kind =
    command === undefined || isHelp(opts)
      ? 'other'
      : SEND_COMMANDS.includes(command)
        ? 'send'
        : CHANGE_COMMANDS.includes(command)
          ? 'change'
          : command === 'react'
            ? 'react'
            : 'other'
  return { ok: true, command, kind }
}

/**
 * The argv to run for a tool call. Text goes after `--`, so text that starts with a dash (a
 * markdown list, "-5") is never read as an option: from the `text` field, or, when the model put
 * it in `args`, the one dash-leading argument that is no option of the command.
 */
export function prepareArgv(args: unknown, text: unknown): Prepared {
  const checked = checkArgv(args)
  if (!checked.ok) return checked
  if (text !== undefined && typeof text !== 'string') return { ok: false, error: 'text must be a string' }
  const argv = args as string[]
  const { command } = checked
  if (text !== undefined) {
    if (!command || !TEXT_COMMANDS.includes(command)) return { ok: false, error: `text is only for ${TEXT_COMMANDS.join(', ')}; put everything in args for ${command ?? 'this command'}` }
    if (argv.includes('--')) return { ok: false, error: 'give the text either in text or after "--" in args, not both' }
    return { ...checked, argv: [...argv, '--', text] }
  }
  if (!command || !TEXT_COMMANDS.includes(command) || argv.includes('--')) return { ...checked, argv }
  const at = argv.indexOf(command)
  const i = argv.findIndex((a, j) => j > at && a.length > 1 && a.startsWith('-') && !TEXT_COMMAND_OPTIONS.includes(a.replace(/^--?/, '').split('=')[0]!))
  if (i < 0) return { ...checked, argv }
  return { ...checked, argv: [...argv.slice(0, i), ...argv.slice(i + 1), '--', argv[i]!] }
}

function forbiddenFlag(arg: string): string | undefined {
  if (!arg.startsWith('--')) return undefined
  const name = arg.slice(2).split('=')[0]!
  return (FORBIDDEN_FLAGS as readonly string[]).includes(name) ? name : undefined
}

/** The argv with the daemon's idempotency key in place of any the model gave (before `--`). */
export function withIdempotencyKey(argv: string[], key: string): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === '--') {
      out.push(...argv.slice(i))
      break
    }
    if (a === '--idempotency-key') {
      i++
      continue
    }
    if (a.startsWith('--idempotency-key=')) continue
    out.push(a)
  }
  // At the front: flags before the command word parse the same, and it can't land after a `--`.
  return ['--idempotency-key', key, ...out]
}
