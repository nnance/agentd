// One run: a thread's batch of unread messages, one harness turn, settled on the board.
//   wake → batch → acknowledge → open session → prompt (a pointer) → supervise → settle → mark
import type { InboxItemView } from '@vercel/board'
import type { AgentProfile } from '../board/gateway.ts'
import type { Limits } from '../config/index.ts'
import { classifyError, isOutage, type FailureCategory } from '../harness/errors.ts'
import type { HarnessDriver, HarnessSession } from '../harness/index.ts'
import { allowAll, type SessionUpdate, type StopReason } from '../harness/types.ts'
import { batchOf, runKey } from '../ingest/batch.ts'
import type { Logger } from '../log.ts'
import { errorText } from '../log.ts'
import { BoardTool } from '../toolkit/board-tool.ts'
import type { Toolkit } from '../toolkit/server.ts'
import { followUpPrompt, pointerPrompt } from './prompt.ts'
import { isSettled, type RunRecord, type RunRecords, type RunStatus, type Settlement } from './records.ts'

export interface RunnerOptions {
  profile: AgentProfile
  records: RunRecords
  driver: HarnessDriver
  toolkit: Toolkit
  home: string
  systemPrompt: string
  limits: Limits
  /** The permission mode sessions are put in (see `OpenRequest.permissionMode`). */
  permissionMode?: string
  log: Logger
  /** After a cancel, how long the turn may take to wind down before its process is killed. */
  cancelGraceMs?: number
  /** Test hook, called at named points after the turn: throwing there simulates a crash. */
  checkpoint?: (name: string) => void | Promise<void>
}

export type RunResult =
  | { status: Exclude<RunStatus, 'running' | 'interrupted'>; key: string; session: string | undefined; sends: number; reason?: string }
  /** The agent could not run (auth, limit, harness): the batch stays unread and runs again later. */
  | { status: 'unavailable'; key: string; category: 'auth' | 'limit' | 'harness' }
  | { status: 'nothing-new' | 'already-settled' | 'unsettled'; key?: string }

/** Replies read per thread: the newest this many. Longer threads are a known gap. */
const THREAD_PAGE = 200

type TurnEnd = { kind: 'done'; stopReason: StopReason } | { kind: 'error'; error: unknown } | { kind: 'timeout' } | { kind: 'shutdown' }

/** Stop reasons that end a turn early. With nothing sent, the run failed rather than chose silence. */
const EARLY_STOPS = new Set<string>(['refusal', 'max_tokens', 'max_turn_requests'])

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
    // The key is the batch's: a run repeated after a crash or an outage with the same batch gets
    // the same key, so its sends dedupe against what it already sent. If the batch grew (a message
    // arrived mid-run or while the daemon was down), the key is new, so the new message gets an
    // answer of its own: a possible duplicate answer is preferred to a lost message.
    const key = runKey(profile.agent, batch.thread, batch.items)
    const log = this.o.log.child({ run: key.slice(0, 12), thread: batch.thread })
    const past = await records.forThread(batch.thread)
    const same = past.filter((r) => r.key === key)
    if (same.some(isSettled)) {
      // Settled, but the daemon stopped before the mark: finish the mark only.
      await this.markDone(batch.thread, batch.last)
      log.info('run already settled; marked read')
      return { status: 'already-settled', key }
    }
    for (const stale of past.filter((r) => r.status === 'running' && r.key !== key)) {
      // An interrupted run whose batch has since grown: this run covers its messages.
      await records.settle(stale, { status: 'interrupted', sends: 0, reason: 'superseded' })
      log.info('interrupted run superseded', { superseded: stale.key.slice(0, 12) })
    }
    const lastSession = sessionToContinue(past)
    // A record of this batch still `running` is this run, repeated after a crash: carry on with it.
    // Otherwise a new attempt (the batch ran before and the agent could not run, or it was interrupted).
    const record =
      same.find((r) => r.status === 'running') ??
      (await records.start({ key, thread: batch.thread, items: batch.items, attempt: same.length, ...(lastSession ? { session: lastSession } : {}) }))
    const sessionId = record.session ?? lastSession
    log.info('run started', { items: batch.items.length, resume: sessionId ?? null, ...(same.length ? { attempt: same.length } : {}) })
    await profile.handle.typing(batch.thread, 'thinking').catch(() => {}) // acknowledgement; best effort

    const tool = new BoardTool({ board: profile.toolHandle, runKey: key, sendsPerRun: this.o.limits.sendsPerRun, log })
    const reg = this.o.toolkit.register(tool)
    let session: HarnessSession | undefined
    const watch = new TurnWatch()
    const deadline = Date.now() + this.o.limits.runMinutes * 60_000
    try {
      try {
        session = await this.o.driver.open({
          ...(sessionId ? { sessionId } : {}),
          cwd: this.o.home,
          systemPrompt: this.o.systemPrompt,
          mcpServers: [reg.mcpServer],
          ...(this.o.permissionMode ? { permissionMode: this.o.permissionMode } : {}),
          signal,
          onUpdate: (u) => {
            watch.see(u)
            onUpdate(log, u)
          },
          onPermission: async (r) => {
            const decision = allowAll(r)
            const meta = r.toolCall._meta as { claudeCode?: { toolName?: unknown } } | undefined
            const name = typeof meta?.claudeCode?.toolName === 'string' ? meta.claudeCode.toolName : undefined
            const option = decision.outcome.outcome === 'selected' ? decision.outcome.optionId : 'cancelled'
            // Titles can hold whole shell commands: kind and tool name only, the title at debug.
            log.info('permission auto-approved', { kind: r.toolCall.kind ?? null, ...(name ? { tool: name } : {}), option })
            log.debug('permission request', { title: truncate(r.toolCall.title ?? '', 80) })
            return decision
          },
        })
      } catch (e) {
        if (signal.aborted) {
          log.info('run interrupted by shutdown while opening; items stay unread')
          return { status: 'unsettled', key }
        }
        const category = classifyError(e, 'open')
        if (isOutage(category)) return await this.unavailable(record, batch.items, category, tool.sends, e, log)
        throw e
      }
      if (session.sessionId !== record.session) await records.setSession(record, session.sessionId)
      log.info('session open', { session: session.sessionId, resumed: session.resumed, mode: session.mode ?? null })
      let end = await this.supervise(session, pointerPrompt(batch), signal, deadline)
      // A turn that ended with nothing sent, but with text the model wrote to nobody, or with
      // work left in a background task (which ends with the session): one follow-up in the same
      // session, within the same time and send limits, before settling.
      let unanswered: Unanswered | undefined
      if (end.kind === 'done' && tool.sends === 0 && !EARLY_STOPS.has(end.stopReason) && reg.requests > 0) {
        unanswered = watch.unanswered()
        if (unanswered) {
          log.warn('turn ended without sending; asking once more', { reason: unanswered, textChars: watch.textChars })
          watch.reset()
          end = await this.supervise(session, followUpPrompt(batch, unanswered), signal, deadline)
          log.info('follow-up turn ended', { sends: tool.sends, ...(end.kind === 'done' ? { stopReason: end.stopReason } : { end: end.kind }) })
        }
      }
      if (end.kind === 'shutdown') {
        log.info('run interrupted by shutdown; items stay unread', { sends: tool.sends })
        return { status: 'unsettled', key }
      }
      if (end.kind === 'error') {
        const category = classifyError(end.error, 'turn')
        if (isOutage(category)) return await this.unavailable(record, batch.items, category, tool.sends, end.error, log)
      }
      // A turn that ended normally without the harness ever reaching the board server: the
      // session started without its MCP server. That is the harness's fault, not the model's.
      if (end.kind === 'done' && reg.requests === 0 && tool.sends === 0) {
        return await this.unavailable(record, batch.items, 'harness', 0, new Error('the session never reached the board tool server'), log)
      }
      await this.checkpoint('turn-ended')
      const outcome = this.outcome(end, tool, unanswered)
      // Order matters for crashes: marks first, the status label last. Until the label says
      // otherwise the record is `running`, and startup repeats the run.
      await this.markDone(batch.thread, batch.last)
      await records.writeOutcome(record, { ...outcome, session: session.sessionId })
      await this.checkpoint('outcome-written')
      await records.setStatus(record, outcome.status, outcome.reason)
      const fields = { status: outcome.status, sends: tool.sends, ...(outcome.reason ? { reason: outcome.reason } : {}), ...(outcome.error ? { error: outcome.error } : {}) }
      if (end.kind === 'error') log.error('harness failed mid-turn; run settled as failed and its messages marked read', fields)
      else if (outcome.status === 'failed' || outcome.reason) log.warn('run settled without an answer', fields)
      else log.info('run settled', fields)
      return { status: outcome.status, key, session: session.sessionId, sends: tool.sends, ...(outcome.reason ? { reason: outcome.reason } : {}) }
    } finally {
      reg.dispose()
      await session?.close()
    }
  }

  private outcome(end: Exclude<TurnEnd, { kind: 'shutdown' }>, tool: BoardTool, unanswered?: Unanswered): Settlement & { status: 'sent' | 'silent' | 'failed' } {
    const sends = tool.sends
    if (end.kind === 'timeout') return { status: 'failed', sends, reason: 'timeout', error: `timed out after ${this.o.limits.runMinutes} min` }
    if (end.kind === 'error') return { status: 'failed', sends, reason: 'error', error: errorText(end.error, 200) }
    const stopReason = end.stopReason
    if (sends > 0) return { status: 'sent', sends, stopReason }
    if (EARLY_STOPS.has(stopReason)) return { status: 'failed', sends, stopReason, reason: `stop:${stopReason}` }
    if (tool.calls === 0) return { status: 'silent', sends, stopReason, reason: 'no-tool-call' }
    // Asked once more and still nothing sent: the promised or written answer never went out.
    if (unanswered) return { status: 'silent', sends, stopReason, reason: unanswered }
    return { status: 'silent', sends, stopReason }
  }

  /**
   * The agent could not run. The batch stays unread: its first message is marked unread again
   * (a reply sent before the failure marked the thread read). The record is closed as `failed`
   * with the category, which does not count as settled, so the batch runs again later.
   */
  private async unavailable(record: RunRecord, items: string[], category: 'auth' | 'limit' | 'harness', sends: number, e: unknown, log: Logger): Promise<RunResult> {
    await this.o.profile.handle.inbox.mark(items[0]!, { unread: true })
    await this.o.records.settle(record, { status: 'failed', sends, reason: category, error: describe(category) })
    log.warn('agent cannot run; items stay unread', { category, sends, error: errorText(e, 200) })
    return { status: 'unavailable', key: record.key, category }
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

  /** Prompts and waits for the turn, the run's deadline (`runMinutes` from its start), or shutdown, whichever comes first. */
  private async supervise(session: HarnessSession, text: string, signal: AbortSignal, deadline: number): Promise<TurnEnd> {
    const turn: Promise<TurnEnd> = session.prompt(text).then(
      (r) => ({ kind: 'done', stopReason: r.stopReason }),
      (error: unknown) => ({ kind: 'error', error }),
    )
    let timer: NodeJS.Timeout | undefined
    let onAbort: (() => void) | undefined
    const stop = new Promise<TurnEnd>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), Math.max(0, deadline - Date.now()))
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

/**
 * The session a new run of the thread continues: the newest record's. Not after a run that failed
 * other than for auth or a limit: that session may be what broke (a corrupt transcript, a context
 * it can't get past), so the thread starts a new one.
 */
function sessionToContinue(past: RunRecord[]): string | undefined {
  const last = past.find((r) => r.session)
  if (!last) return undefined
  if (last.status === 'failed' && last.reason !== 'auth' && last.reason !== 'limit') return undefined
  return last.session
}

/** Why a turn that sent nothing deserves one more prompt: see `TurnWatch`. */
export type Unanswered = 'background-task' | 'unsent-text'

/** Assistant text shorter than this (trimmed) is taken for narration, not an answer. */
const UNSENT_TEXT_MIN = 20

/**
 * What a turn did besides the board tool, from its session updates: how much text the model wrote
 * as its own message (which reaches nobody), and whether it started a background task (Claude
 * Code's `run_in_background`, on a Bash or Agent call: claude-agent-acp 0.117 passes the tool's
 * input as `rawInput` on `tool_call` / `tool_call_update`). Background work dies with the session.
 */
export class TurnWatch {
  textChars = 0
  background = false

  see(u: SessionUpdate): void {
    if (u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') this.textChars += u.content.text.trim().length
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      const input = u.rawInput as { run_in_background?: unknown } | null | undefined
      if (input && typeof input === 'object' && input.run_in_background === true) this.background = true
    }
  }

  unanswered(): Unanswered | undefined {
    if (this.background) return 'background-task'
    if (this.textChars >= UNSENT_TEXT_MIN) return 'unsent-text'
    return undefined
  }

  reset(): void {
    this.textChars = 0
    this.background = false
  }
}

function onUpdate(log: Logger, u: SessionUpdate): void {
  switch (u.sessionUpdate) {
    case 'tool_call':
      log.debug('tool call', { kind: u.kind ?? null, status: u.status ?? null })
      break
    case 'current_mode_update':
      log.info('permission mode changed', { mode: u.currentModeId })
      break
    default:
      log.debug('session update', { kind: u.sessionUpdate })
  }
}

function describe(c: FailureCategory): string {
  return c === 'auth' ? 'harness not logged in' : c === 'limit' ? 'usage or rate limit' : 'harness unavailable'
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}
