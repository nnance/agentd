// The per-agent inbox loop: the agent profile's Board inbox is its event queue. Unread = pending,
// `mark` = done. One worker per agent: batches run one at a time.
import type { Board, InboxItemView } from '@vercel/board'
import type { Logger } from '../log.ts'
import { isCursorGone } from '../board/access.ts'
import { errorText } from '../log.ts'
import { groupByThread, isWake } from './batch.ts'

/** `wait`'s answer when the board no longer knows the cursor (`cursor_expired`, `invalid_cursor`). */
const CURSOR_GONE = Symbol('cursor gone')

export interface InboxLoopOptions {
  handle: Board
  debounceMs: number
  log: Logger
  /** Runs one thread's pending item. Resolves when settled (or left unread on purpose). */
  onItem(item: InboxItemView, signal: AbortSignal): Promise<void>
  /** Called once at startup, before the inbox is first listed. */
  onStart?(): Promise<void>
  /** Called once the inbox has been listed and the loop is about to wait or run. */
  onListening?(): void
  /** How long one `inbox.wait` long-poll lasts before it is renewed. */
  waitTimeoutMs?: number
}

export class InboxLoop {
  private readonly o: InboxLoopOptions
  /** Items whose run threw, by thread, at the version that failed: skipped until the item changes. */
  private readonly failed = new Map<string, number>()

  constructor(options: InboxLoopOptions) {
    this.o = options
  }

  /** Runs until `signal` aborts. An in-flight run sees the same signal. */
  async run(signal: AbortSignal): Promise<void> {
    try {
      await this.loop(signal)
    } catch (e) {
      if (!signal.aborted) throw e
    }
  }

  private async loop(signal: AbortSignal): Promise<void> {
    const { log } = this.o
    // A new process's `wait` with no cursor starts from "now" (spike S1): list what is unread first.
    await this.o.onStart?.()
    let { items, cursor } = await this.unread()
    log.info('inbox loop started', { unread: items.length })
    this.o.onListening?.()
    while (!signal.aborted) {
      const work = items.filter((i) => this.failed.get(i.thread) !== i.version)
      if (work.length === 0) {
        const ev = await this.wait(cursor, this.o.waitTimeoutMs ?? 60_000, signal)
        if (ev === CURSOR_GONE) {
          // The board forgot the cursor (hosted keeps them for a while): the list is the truth.
          log.warn('inbox cursor expired; listing the inbox again')
          ;({ items, cursor } = await this.unread())
          continue
        }
        if (ev) cursor = ev.cursor
        if (!isWake(ev)) continue
        cursor = await this.settleDown(cursor, signal)
        ;({ items, cursor } = await this.unread())
        continue
      }
      for (const item of work) {
        if (signal.aborted) break
        try {
          await this.o.onItem(item, signal)
          this.failed.delete(item.thread)
        } catch (e) {
          if (signal.aborted) break
          this.failed.set(item.thread, item.version)
          log.error('run failed before settling; item stays unread until it changes', { thread: item.thread, error: errorText(e) })
        }
      }
      if (signal.aborted) break
      // The list is the truth; events are only wake-ups. Re-read after the runs.
      ;({ items, cursor } = await this.unread())
    }
  }

  /** Debounce: keep reading events until none has come for `debounceMs`. */
  private async settleDown(cursor: string, signal: AbortSignal): Promise<string> {
    if (this.o.debounceMs <= 0) return cursor
    for (;;) {
      const ev = await this.wait(cursor, this.o.debounceMs, signal)
      // A forgotten cursor ends the quiet time: the caller lists the inbox next anyway.
      if (!ev || ev === CURSOR_GONE) return cursor
      cursor = ev.cursor
    }
  }

  /**
   * One `inbox.wait`, on a signal of its own linked to the loop's. The board may leave a listener
   * on the signal it is given; on the loop's long-lived signal those would pile up, one per wait.
   * A wait longer than the hosted board's 25 s long-poll is split into polls by the SDK (0.81
   * `WAIT_MAX_S`). `CURSOR_GONE` when the board no longer knows `after`.
   */
  private async wait(after: string, timeout: number, signal: AbortSignal) {
    const own = new AbortController()
    const abort = () => own.abort()
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) own.abort()
    try {
      return await this.o.handle.inbox.wait({ after }, { timeout, signal: own.signal })
    } catch (e) {
      if (!signal.aborted && isCursorGone(e)) return CURSOR_GONE
      throw e
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  /** Every unread item, one per thread, oldest first, and the inbox cursor to wait from. */
  private async unread(): Promise<{ items: InboxItemView[]; cursor: string }> {
    const all: InboxItemView[] = []
    let before: string | undefined
    let cursor: string | undefined
    do {
      const page = await this.o.handle.inbox.items({ unread: true, limit: 500, ...(before ? { before } : {}) })
      cursor ??= page.cursor
      all.push(...page.items)
      before = page.older ?? undefined
    } while (before)
    return { items: groupByThread(all), cursor: cursor! }
  }
}
