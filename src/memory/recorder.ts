// Records Claude Code's auto-memory to the board, one way: one message per file in
// `<agent>/memory`, edited in place when the file changes, labelled deleted when it goes. agentd
// never writes the memory folder and never puts memory in a prompt: Claude Code manages it.
import { createHash } from 'node:crypto'
import type { Board, MessageView } from '@vercel/board'
import { boardErrorInfo } from '../board/access.ts'
import { errorText, type Logger } from '../log.ts'
import { DEFAULT_SCAN_LIMITS, scanMemory, type MemoryFile, type ScanLimits, type Skipped } from './scan.ts'

/** The board channel an agent's memory is recorded in: always closed to everyone but the owner. */
export function memoryChannel(agent: string): string {
  return `${agent}/memory`
}

/** Whether a board channel is a memory channel: never mirrored, never the model's. */
export function isMemoryChannel(channel: string): boolean {
  return /^[a-z][a-z0-9-]{0,39}\/memory(\/|$)/.test(channel)
}

/** The board's limit for a message's text (`text_too_long` past it). */
export const TEXT_MAX = 10_000

export const MEMORY_LABEL = {
  marker: 'agentd.memory',
  path: 'agentd.memory.path',
  sha256: 'agentd.memory.sha256',
  size: 'agentd.memory.size',
  mtime: 'agentd.memory.mtime',
  at: 'agentd.memory.at',
  shared: 'agentd.memory.shared',
  attached: 'agentd.memory.attached',
  deleted: 'agentd.memory.deleted',
} as const

/** The root's client ID: the same file of the same agent is always the same message. */
export function memoryId(agent: string, path: string): string {
  return `agentd-memory-${createHash('sha256').update(`${agent}\0${path}`).digest('hex').slice(0, 32)}`
}

/** A fence longer than any run of backticks in the text, so mentions in it don't count and it can't end early. */
export function fenced(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}\n${text}${text.endsWith('\n') ? '' : '\n'}${fence}`
}

export interface MemoryRecorderOptions {
  agent: string
  /** The daemon's handle for the agent's profile (never the model's), as it is now (a `vb serve` board can be re-opened). */
  handle: () => Board
  dir: string
  /** The memory is also the owner's own (a project checkout, or another agent's cwd). */
  shared: boolean
  log: Logger
  limits?: ScanLimits
  /** Backoff after a failed record: doubling from `initialMs` to `maxMs`. */
  retry?: { initialMs: number; maxMs: number }
  /** Clock (tests). */
  now?: () => number
}

export interface RecordSummary {
  exists: boolean
  recorded: number
  posted: number
  edited: number
  deleted: number
  skipped: Skipped[]
}

/**
 * One recorder per agent. `kick()` asks for a record soon and returns at once; records run one at
 * a time, and a failure is a warning with a backoff: it never touches a run.
 */
export class MemoryRecorder {
  private readonly o: MemoryRecorderOptions
  private readonly channel: string
  private running: Promise<void> | undefined
  private again = false
  private failures = 0
  private notBefore = 0
  private warnedSkips = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private stopped = false
  last: RecordSummary | undefined

  constructor(o: MemoryRecorderOptions) {
    this.o = o
    this.channel = memoryChannel(o.agent)
  }

  private now(): number {
    return this.o.now?.() ?? Date.now()
  }

  /** Records soon (after a settled run, or at startup). Never throws, never waits. */
  kick(): void {
    if (this.stopped) return
    if (this.running) {
      this.again = true
      return
    }
    const wait = this.notBefore - this.now()
    if (wait > 0) {
      if (!this.timer) {
        this.timer = setTimeout(() => {
          this.timer = undefined
          this.kick()
        }, wait)
        this.timer.unref?.()
      }
      return
    }
    this.running = this.recordSafely().finally(() => {
      this.running = undefined
      if (this.again) {
        this.again = false
        this.kick()
      }
    })
  }

  /** Waits for a record in progress (tests, and stop). */
  async idle(): Promise<void> {
    while (this.running) await this.running
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    await this.idle()
  }

  private async recordSafely(): Promise<void> {
    try {
      this.last = await this.record()
      this.failures = 0
      this.notBefore = 0
    } catch (e) {
      this.failures++
      const { initialMs, maxMs } = this.o.retry ?? { initialMs: 60_000, maxMs: 30 * 60_000 }
      const backoff = Math.min(initialMs * 2 ** (this.failures - 1), maxMs)
      this.notBefore = this.now() + backoff
      this.o.log.warn('could not record the agent\'s memory to the board; will try again', { channel: this.channel, error: errorText(e, 300), code: boardErrorInfo(e).code ?? null, retryInMs: backoff })
      this.kick() // schedules the retry after the backoff
    }
  }

  /** One pass: scan the folder, upsert each file, label the ones that went. */
  async record(): Promise<RecordSummary> {
    const scan = await scanMemory(this.o.dir, this.o.limits ?? DEFAULT_SCAN_LIMITS)
    const skipped = scan.skipped.filter((s) => {
      const fresh = !this.warnedSkips.has(`${s.path}\0${s.reason}`)
      this.warnedSkips.add(`${s.path}\0${s.reason}`)
      return fresh
    })
    // Who, never what: the path and why, no content.
    for (const s of skipped) this.o.log.warn('memory file not recorded', { channel: this.channel, path: s.path, reason: s.reason })
    const existing = await this.roots()
    const summary: RecordSummary = { exists: scan.exists, recorded: 0, posted: 0, edited: 0, deleted: 0, skipped: scan.skipped }
    const seen = new Set<string>()
    for (const f of scan.files) {
      if (Buffer.byteLength(f.path) > 200) {
        summary.skipped.push({ path: f.path.slice(0, 80), reason: 'path too long for a label' })
        continue
      }
      seen.add(f.path)
      const change = await this.upsert(f, existing.get(f.path))
      if (change === 'posted') summary.posted++
      else if (change === 'edited') summary.edited++
      summary.recorded++
    }
    // A file that went: its message stays, labelled deleted (board history is kept). Only when
    // the folder is there: a missing folder (moved, or a wrong path) deletes nothing.
    if (scan.exists)
      for (const [path, m] of existing) {
        if (seen.has(path) || m.labels?.[MEMORY_LABEL.deleted]) continue
        await this.o.handle().label(m.id, { set: { [MEMORY_LABEL.deleted]: new Date(this.now()).toISOString() } })
        summary.deleted++
      }
    if (summary.posted || summary.edited || summary.deleted)
      this.o.log.info('memory recorded', { channel: this.channel, files: summary.recorded, posted: summary.posted, edited: summary.edited, deleted: summary.deleted })
    return summary
  }

  /** The channel's file messages by path. */
  private async roots(): Promise<Map<string, MessageView>> {
    const byPath = new Map<string, MessageView>()
    let before: string | undefined
    for (let page = 0; page < 20; page++) {
      const p = await this.o.handle().threads({ channel: this.channel, limit: 100, ...(before ? { before } : {}) })
      for (const t of p.threads) {
        const path = t.message.labels?.[MEMORY_LABEL.path]
        if (path && t.message.labels?.[MEMORY_LABEL.marker] && !byPath.has(path)) byPath.set(path, t.message)
      }
      if (!p.older || p.threads.length === 0) break
      before = p.older
    }
    return byPath
  }

  private labels(f: MemoryFile, attached: boolean): Record<string, string> {
    return {
      [MEMORY_LABEL.marker]: '1',
      [MEMORY_LABEL.path]: f.path,
      [MEMORY_LABEL.sha256]: f.sha256,
      [MEMORY_LABEL.size]: String(f.bytes),
      [MEMORY_LABEL.mtime]: f.mtime,
      [MEMORY_LABEL.at]: new Date(this.now()).toISOString(),
      [MEMORY_LABEL.shared]: String(this.o.shared),
      [MEMORY_LABEL.attached]: String(attached),
    }
  }

  private text(f: MemoryFile): { text: string; attached: boolean } {
    const header = `agentd memory: ${this.o.agent}/${f.path}`
    const inline = `${header}\n\n${fenced(f.text)}`
    if (inline.length <= TEXT_MAX) return { text: inline, attached: false }
    return { text: `${header}\n\n${f.bytes} bytes (sha256 ${f.sha256.slice(0, 12)}…), more than a message holds: this version is attached to its reply in this thread.`, attached: true }
  }

  private async upsert(f: MemoryFile, m: MessageView | undefined): Promise<'posted' | 'edited' | 'same'> {
    const h = this.o.handle()
    const { text, attached } = this.text(f)
    const labels = this.labels(f, attached)
    if (!m) {
      const root = await h.post(this.channel, { text, labels, id: memoryId(this.o.agent, f.path), noSync: true })
      if (attached) await this.attach(root.id, f)
      // An idempotent post that found an older root (its listing missed it): bring it up to date.
      if (root.labels?.[MEMORY_LABEL.sha256] && root.labels[MEMORY_LABEL.sha256] !== f.sha256) return this.upsert(f, root)
      return 'posted'
    }
    const deleted = m.labels?.[MEMORY_LABEL.deleted]
    if (m.labels?.[MEMORY_LABEL.sha256] === f.sha256 && !deleted && m.labels?.[MEMORY_LABEL.shared] === String(this.o.shared)) return 'same'
    if (m.labels?.[MEMORY_LABEL.sha256] !== f.sha256) {
      // Compare-and-set on the revision read: a conflict throws and the next record retries.
      if (m.text !== text) await h.edit(m.id, text, { revision: m.revision })
      if (attached) await this.attach(m.id, f)
    }
    await h.label(m.id, { set: labels, ...(deleted ? { unset: [MEMORY_LABEL.deleted] } : {}) })
    return 'edited'
  }

  /** A version too long for a message: the file as an attachment on a reply (one per version). */
  private async attach(root: string, f: MemoryFile): Promise<void> {
    const h = this.o.handle()
    const name = f.path.split('/').pop() || 'memory.md'
    const file = await h.upload({ data: new Uint8Array(Buffer.from(f.text, 'utf8')), name, type: 'text/plain' })
    await h.reply(root, {
      text: `${this.o.agent}/${f.path} at sha256 ${f.sha256.slice(0, 12)}… (${f.bytes} bytes)`,
      attachments: [file],
      id: `${memoryId(this.o.agent, f.path)}-${f.sha256.slice(0, 16)}`,
      noSync: true,
    })
  }
}
