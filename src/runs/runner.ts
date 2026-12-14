// One run: a thread's batch of unread messages, one harness turn, settled on the board.
//   wake → batch → acknowledge → open session → prompt (a pointer) → supervise → settle → mark
import type { InboxItemView } from '@vercel/board'
import type { AgentProfile } from '../board/gateway.ts'
import type { Limits } from '../config/index.ts'
import type { HarnessDriver, HarnessSession } from '../harness/index.ts'
import { allowAll, type StopReason } from '../harness/types.ts'
import { batchOf, runKey } from '../ingest/batch.ts'
import type { Logger } from '../log.ts'
import { errorText } from '../log.ts'
import { BoardTool } from '../toolkit/board-tool.ts'
import type { Toolkit } from '../toolkit/server.ts'
import { pointerPrompt } from './prompt.ts'
import type { RunRecords, RunStatus } from './records.ts'

export interface RunnerOptions {
  profile: AgentProfile
  records: RunRecords
  driver: HarnessDriver
  toolkit: Toolkit
  home: string
  systemPrompt: string
  limits: Limits
  log: Logger
  /** After a cancel, how long the turn may take to wind down before its process is killed. */
  cancelGraceMs?: number
  /** Test hook, called at named points after the turn: throwing there simulates a crash. */
  checkpoint?: (name: string) => void | Promise<void>
}

export type RunResult =
  | { status: Exclude<RunStatus, 'running' | 'interrupted'>; key: string; session: string; sends: number }
  | { status: 'nothing-new' | 'already-settled' | 'unsettled'; key?: string }

/** Replies read per thread: the newest this many. Longer threads are a known gap. */
const THREAD_PAGE = 200

type TurnEnd = { kind: 'done'; stopReason: StopReason } | { kind: 'error'; error: unknown } | { kind: 'timeout' } | { kind: 'shutdown' }

export class Runner {
  private readonly o: RunnerOptions

  constructor(options: RunnerOptions) {
    this.o = options
  }

  async run(item: InboxItemView, signal: AbortSignal): Promise<RunResult> {
    const { profile, records } = this.o
    if (item.first.channel === profile.channels.runs) {
      // The daemon's own records channel never starts a run (a mention there, say).
      await profile.handle.inbox.mark(item.last.id)
      return { status: 'nothing-new' }
    }
    const thread = await profile.handle.thread(item.thread, { limit: THREAD_PAGE })
    const batch = batchOf(thread, item.unreadFrom, profile.actor)
    if (!batch) {
      await profile.handle.inbox.mark(item.last.id)
      return { status: 'nothing-new' }
    }
    // The key is the batch's: a run repeated after a crash with the same batch gets the same key,
    // so its sends dedupe against what it already sent. If the batch grew (a message arrived
    // mid-run or while the daemon was down), the key is new, so the new message gets an answer of
    // its own: a possible duplicate answer to the old messages is preferred to a lost message.
    const key = runKey(profile.agent, batch.thread, batch.items)
    const log = this.o.log.child({ run: key.slice(0, 12), thread: batch.thread })
    const past = await records.forThread(batch.thread)
    if (past.some((r) => r.key === key && r.status !== 'running')) {
      // Settled, but the daemon stopped before the mark: finish the mark only.
      await this.markDone(batch.thread, batch.last)
      log.info('run already settled; marked read')
      return { status: 'already-settled', key }
    }
    for (const stale of past.filter((r) => r.status === 'running' && r.key !== key)) {
      // An interrupted run whose batch has since grown: this run covers its messages.
      await records.settle(stale, { status: 'interrupted', sends: 0, error: 'superseded by a larger batch' })
      log.info('interrupted run superseded', { superseded: stale.key.slice(0, 12) })
    }
    const lastSession = past.find((r) => r.session)?.session
    const record = await records.start({ key, thread: batch.thread, items: batch.items, ...(lastSession ? { session: lastSession } : {}) })
    const sessionId = record.session ?? lastSession
    log.info('run started', { items: batch.items.length, resume: sessionId ?? null })
    await profile.handle.typing(batch.thread, 'thinking').catch(() => {}) // acknowledgement; best effort

    const tool = new BoardTool({ board: profile.toolHandle, runKey: key, sendsPerRun: this.o.limits.sendsPerRun, log })
    const reg = this.o.toolkit.register(tool)
    let session: HarnessSession | undefined
    try {
      session = await this.o.driver.open({
        ...(sessionId ? { sessionId } : {}),
        cwd: this.o.home,
        systemPrompt: this.o.systemPrompt,
        mcpServers: [reg.mcpServer],
        signal,
        onUpdate: (u) => log.debug('session update', { kind: u.sessionUpdate }),
        onPermission: async (r) => {
          log.info('permission auto-approved', { tool: r.toolCall.title ?? r.toolCall.toolCallId })
          return allowAll(r)
        },
      })
      if (session.sessionId !== record.session) await records.setSession(record, session.sessionId)
      log.info('session open', { session: session.sessionId, resumed: session.resumed })
      const end = await this.supervise(session, pointerPrompt(batch), signal)
      if (end.kind === 'shutdown') {
        log.info('run interrupted by shutdown; items stay unread', { sends: tool.sends })
        return { status: 'unsettled', key }
      }
      await this.checkpoint('turn-ended')
      const status = end.kind === 'done' ? (tool.sends > 0 ? 'sent' : 'silent') : 'failed'
      const error =
        end.kind === 'timeout' ? `timed out after ${this.o.limits.runMinutes} min` : end.kind === 'error' ? errorText(end.error) : undefined
      // Order matters for crashes: marks first, the status label last. Until the label says
      // otherwise the record is `running`, and startup repeats the run.
      await this.markDone(batch.thread, batch.last)
      await records.writeOutcome(record, {
        status,
        sends: tool.sends,
        session: session.sessionId,
        ...(end.kind === 'done' ? { stopReason: end.stopReason } : {}),
        ...(error ? { error } : {}),
      })
      await this.checkpoint('outcome-written')
      await records.setStatus(record, status)
      if (end.kind === 'error') log.error('harness failed mid-turn; run settled as failed and its messages marked read', { sends: tool.sends, error })
      else log.info('run settled', { status, sends: tool.sends, ...(error ? { error } : {}) })
      return { status, key, session: session.sessionId, sends: tool.sends }
    } finally {
      reg.dispose()
      await session?.close()
    }
  }

  private async checkpoint(name: string) {
    await this.o.checkpoint?.(name)
  }

  /**
   * Reads the thread up to the batch's newest message. The agent's own reply also marks the thread
   * read, up to the reply, which swallows anything others wrote mid-run: make that unread again.
   */
  private async markDone(thread: string, last: string) {
    const { handle, actor } = this.o.profile
    await handle.inbox.mark(last)
    await this.checkpoint('marked')
    const t = await handle.thread(thread, { limit: THREAD_PAGE })
    const all = [t.message, ...t.replies]
    const i = all.findIndex((m) => m.id === last)
    const after = i < 0 ? undefined : all.slice(i + 1).find((m) => m.by.actor !== actor && !m.deleted)
    if (after) await handle.inbox.mark(after.id, { unread: true })
    await this.checkpoint('remarked')
  }

  /** Prompts and waits for the turn, the run's time limit, or shutdown, whichever comes first. */
  private async supervise(session: HarnessSession, text: string, signal: AbortSignal): Promise<TurnEnd> {
    const turn: Promise<TurnEnd> = session.prompt(text).then(
      (r) => ({ kind: 'done', stopReason: r.stopReason }),
      (error: unknown) => ({ kind: 'error', error }),
    )
    let timer: NodeJS.Timeout | undefined
    let onAbort: (() => void) | undefined
    const stop = new Promise<TurnEnd>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), this.o.limits.runMinutes * 60_000)
      onAbort = () => resolve({ kind: 'shutdown' })
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      const end = await Promise.race([turn, stop])
      if (end.kind === 'timeout' || end.kind === 'shutdown') {
        await session.cancel()
        // Give the turn a moment to end cleanly; `close()` kills the process after that.
        await Promise.race([turn, new Promise((r) => setTimeout(r, this.o.cancelGraceMs ?? 3000))])
      }
      return end
    } finally {
      clearTimeout(timer)
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }
}
