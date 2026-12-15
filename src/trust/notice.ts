// The short notice to a Slack user Board's mirror could not tie to a Vercel account: at most one per
// author per day (an idempotent message ID the board refuses a second time), and a few per hour.
import { createHash } from 'node:crypto'
import type { Board } from '@vercel/board'
import type { RespondTo } from '../config/index.ts'
import { errorText, type Logger } from '../log.ts'
import type { Author } from './author.ts'

/** Notices per agent per hour at most, whoever they are for. */
export const NOTICES_PER_HOUR = 5

export function noticeText(respondTo: RespondTo): string {
  return respondTo === 'owner'
    ? 'agentd: I only act for my owner, and only once their Slack account is linked to Vercel: run /vercel login in Slack.'
    : 'agentd: I can only act for linked members of the Vercel team. Run /vercel login in Slack to link your account.'
}

/** The notice's message ID: the same author on the same UTC day always gets the same one. */
export function noticeId(agent: string, author: string, now: Date): string {
  const day = now.toISOString().slice(0, 10).replace(/-/g, '')
  return `agentd-link-${agent}-${createHash('sha256').update(author).digest('hex').slice(0, 16)}-${day}`
}

export class LinkNotices {
  private readonly sent = new Set<string>()
  private recent: number[] = []

  private readonly handle: Board
  private readonly agent: string
  private readonly respondTo: RespondTo
  private readonly log: Logger
  private readonly now: () => Date

  constructor(handle: Board, agent: string, respondTo: RespondTo, log: Logger, now: () => Date = () => new Date()) {
    this.handle = handle
    this.agent = agent
    this.respondTo = respondTo
    this.log = log
    this.now = now
  }

  /** Replies once in `thread` for this author today, unless the day's notice is already on the board. */
  async maybe(thread: string, author: Author): Promise<'posted' | 'already' | 'rate-limited' | 'failed'> {
    const now = this.now()
    const id = noticeId(this.agent, author.actor, now)
    if (this.sent.has(id)) return 'already'
    this.recent = this.recent.filter((t) => t > now.getTime() - 60 * 60_000)
    if (this.recent.length >= NOTICES_PER_HOUR) {
      this.log.info('link notice skipped: hourly notice limit', { limit: NOTICES_PER_HOUR })
      return 'rate-limited'
    }
    try {
      const m = await this.handle.reply(thread, { id, text: noticeText(this.respondTo) })
      this.sent.add(id)
      // The board answers the first message for an ID already used in this thread: not a new notice.
      if (Date.parse(m.createdAt) < Date.now() - 5_000) return 'already'
      this.recent.push(now.getTime())
      this.log.info('told an unlinked Slack user to link their account', { thread })
      return 'posted'
    } catch (e) {
      if ((e as { code?: unknown }).code === 'duplicate_id') {
        // Already told today, in another thread.
        this.sent.add(id)
        return 'already'
      }
      this.log.warn('could not post the link notice', { error: errorText(e) })
      return 'failed'
    }
  }
}
