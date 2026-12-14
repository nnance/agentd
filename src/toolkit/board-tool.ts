// The body of the `board` tool for one run: `vb()` on the agent's narrowed handle, with guards.
import type { Board } from '@vercel/board'
import { vb } from '@vercel/board/cli'
import { sendId } from '../ingest/batch.ts'
import type { Logger } from '../log.ts'
import { checkArgv, REFUSED_COMMANDS, withIdempotencyKey } from './argv.ts'

export interface ToolResult {
  text: string
  isError: boolean
}

export interface BoardToolOptions {
  board: Board
  runKey: string
  sendsPerRun: number
  log: Logger
  callTimeoutMs?: number
}

/** Reactions one run may add or remove. */
export const REACTIONS_PER_RUN = 20

export class BoardTool {
  /** Sends that went through this run (posts and replies). */
  sends = 0
  /** Edits and deletes that went through; they count against `sendsPerRun` with the sends. */
  changes = 0
  reactions = 0
  private readonly o: BoardToolOptions
  /** Calls run one at a time per run, so the send count and idempotency ordinal can't race. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(options: BoardToolOptions) {
    this.o = options
  }

  call(args: unknown): Promise<ToolResult> {
    const result = this.queue.then(() => this.callNow(args))
    this.queue = result.catch(() => {})
    return result
  }

  private async callNow(args: unknown): Promise<ToolResult> {
    const checked = checkArgv(args)
    if (!checked.ok) {
      this.o.log.warn('board tool call rejected', { reason: checked.error })
      return { text: `error: ${checked.error}`, isError: true }
    }
    let argv = args as string[]
    const { kind } = checked
    if (kind === 'send' || kind === 'change') {
      const used = this.sends + this.changes
      if (used >= this.o.sendsPerRun) {
        this.o.log.warn('send limit reached', { limit: this.o.sendsPerRun })
        return { text: `error: you have sent or changed ${used} message(s) this run, the most allowed (${this.o.sendsPerRun}). Nothing was done.`, isError: true }
      }
    }
    if (kind === 'react' && this.reactions >= REACTIONS_PER_RUN) return { text: `error: at most ${REACTIONS_PER_RUN} reactions per run`, isError: true }
    if (kind === 'send') {
      // Ordinal = this send's place among the run's successful sends, so a repeated run's n-th
      // send carries the same key as the first run's and the board returns the first message.
      argv = withIdempotencyKey(argv, sendId(this.o.runKey, this.sends + 1))
    }
    // vb() runs one call at a time per process (its docs): bound each so none holds the rest.
    const res = await vb(this.o.board, argv, { refuse: REFUSED_COMMANDS, signal: AbortSignal.timeout(this.o.callTimeoutMs ?? 30_000) })
    if (res.code === 0) {
      if (kind === 'send') this.sends++
      else if (kind === 'change') this.changes++
      else if (kind === 'react') this.reactions++
    }
    this.o.log.debug('board tool call', { command: checked.command, code: res.code })
    if (res.code !== 0) return { text: res.stderr || res.stdout || `exit ${res.code}`, isError: true }
    return { text: res.stdout, isError: false }
  }
}
