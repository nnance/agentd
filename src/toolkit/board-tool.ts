// The body of the `board` tool for one run: `vb()` on the agent's narrowed handle, with guards.
import type { Board } from '@vercel/board'
import { vb } from '@vercel/board/cli'
import { sendId } from '../ingest/batch.ts'
import type { Logger } from '../log.ts'
import { prepareArgv, REFUSED_COMMANDS, withIdempotencyKey } from './argv.ts'

/** A board message's most characters (the board answers `text_too_long` past it). */
export const MESSAGE_MAX_CHARS = 10_000

export interface ToolResult {
  text: string
  isError: boolean
}

export interface BoardToolOptions {
  board: Board
  runKey: string
  sendsPerRun: number
  /** Sends left in the agent's rolling hour (`sendsPerHour` less what it sent in the last hour), when it has a cap. */
  hourlyLeft?: number
  log: Logger
  callTimeoutMs?: number
  /** Runs one vb call; `vb` itself unless a test stands in for it. */
  vb?: typeof vb
  /** Awaited before each send (the run's typing status waits on it), and called after it, sent or not. */
  aroundSend?: { before(): Promise<void>; after(): void }
}

/** Reactions one run may add or remove. */
export const REACTIONS_PER_RUN = 20

export class BoardTool {
  /** Sends that went through this run (posts and replies). */
  sends = 0
  /** Edits and deletes that went through; they count against `sendsPerRun` with the sends. */
  changes = 0
  reactions = 0
  /** Every call, allowed or not: a run whose model never called the tool is worth a warning. */
  calls = 0
  /**
   * Idempotency ordinals used. Normally `sends`; a send whose outcome is unknown (it timed out,
   * maybe after the board wrote it) uses one up too, so the next send gets a key of its own.
   */
  private ordinals = 0
  private readonly o: BoardToolOptions
  /** Calls run one at a time per run, so the send count and idempotency ordinal can't race. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(options: BoardToolOptions) {
    this.o = options
  }

  /** One tool call: `args` for vb, and the message text of post/reply/edit in `text`. */
  call(args: unknown, text?: unknown): Promise<ToolResult> {
    this.calls++
    const result = this.queue.then(() => this.callNow(args, text))
    this.queue = result.catch(() => {})
    return result
  }

  private async callNow(args: unknown, text: unknown): Promise<ToolResult> {
    const prepared = prepareArgv(args, text)
    if (!prepared.ok) {
      this.o.log.warn('board tool call rejected', { reason: prepared.error })
      return { text: `error: ${prepared.error}`, isError: true }
    }
    let { argv } = prepared
    const { kind, command } = prepared
    if (kind === 'send' || kind === 'change') {
      const used = this.sends + this.changes
      if (used >= this.o.sendsPerRun) {
        this.o.log.warn('send limit reached', { limit: this.o.sendsPerRun })
        return { text: `error: you have sent or changed ${used} message(s) this run, the most allowed (${this.o.sendsPerRun}). Nothing was done.`, isError: true }
      }
    }
    if (kind === 'send' && this.o.hourlyLeft !== undefined && this.sends >= this.o.hourlyLeft) {
      this.o.log.warn('hourly send limit reached', { sends: this.sends })
      return { text: 'error: this agent has sent as many messages in the last hour as its owner allows (sendsPerHour). Nothing was sent; end your turn.', isError: true }
    }
    if (kind === 'send' || kind === 'change') {
      const dash = argv.indexOf('--')
      const chars = dash < 0 ? 0 : argv.slice(dash + 1).join(' ').length
      if (chars > MESSAGE_MAX_CHARS)
        return { text: `error: the text is ${chars} characters; a message holds at most ${MESSAGE_MAX_CHARS}. Nothing was sent: split it into several replies.`, isError: true }
    }
    if (kind === 'react' && this.reactions >= REACTIONS_PER_RUN) return { text: `error: at most ${REACTIONS_PER_RUN} reactions per run`, isError: true }
    if (kind === 'send') {
      // Ordinal = this send's place among the run's sends, so a repeated run's n-th send carries
      // the same key as the first run's and the board returns the first message.
      argv = withIdempotencyKey(argv, sendId(this.o.runKey, this.ordinals + 1))
    }
    // vb() runs one call at a time per process (its docs): bound each so none holds the rest.
    if (kind === 'send') await this.o.aroundSend?.before()
    const timeout = AbortSignal.timeout(this.o.callTimeoutMs ?? 30_000)
    const res = await (this.o.vb ?? vb)(this.o.board, argv, { refuse: REFUSED_COMMANDS, signal: timeout }).finally(() => {
      if (kind === 'send') this.o.aroundSend?.after()
    })
    this.o.log.debug('board tool call', { command, code: res.code })
    if (res.code === 0) {
      // A send counts when a message came back (its ID, or `--json`'s message), not on help text.
      if (kind === 'send' && sentMessage(res.stdout)) {
        this.sends++
        this.ordinals++
      } else if (kind === 'change') this.changes++
      else if (kind === 'react') this.reactions++
      return { text: res.stdout, isError: false }
    }
    if (kind === 'send' && timeout.aborted) {
      this.ordinals++
      return { text: 'error: the board did not answer in time; the message may or may not have been sent. Read the thread before you send it again.', isError: true }
    }
    return { text: res.stderr || res.stdout || `exit ${res.code}`, isError: true }
  }
}

function sentMessage(stdout: string): boolean {
  const out = stdout.trim()
  if (/^\d+$/.test(out)) return true
  try {
    return typeof (JSON.parse(out) as { message?: { id?: unknown } }).message?.id === 'string'
  } catch {
    return false
  }
}
