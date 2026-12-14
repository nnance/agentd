// Pure helpers for the inbox loop: which events wake it, and what a thread's batch is.
import { createHash } from 'node:crypto'
import type { InboxEventView, InboxItemView, MessageView } from '@vercel/board'

/**
 * Only something arriving (or a snooze ending) is work. The agent's own `mark` also wakes
 * `inbox.wait` on `local()` (spike S1), with `change: 'read'`: that is not work.
 */
export function isWake(ev: InboxEventView | null): boolean {
  return ev !== null && ev.type === 'inbox.item' && (ev.change === 'arrived' || ev.change === 'woke')
}

/** Pending work, one entry per thread (an inbox item is a thread), oldest activity first. */
export function groupByThread(items: InboxItemView[]): InboxItemView[] {
  const byThread = new Map<string, InboxItemView>()
  for (const i of items) {
    const prev = byThread.get(i.thread)
    if (!prev || i.version > prev.version) byThread.set(i.thread, i)
  }
  return [...byThread.values()].sort((a, b) => a.at.localeCompare(b.at))
}

export interface Batch {
  thread: string
  channel: string
  /** IDs of the messages this run answers: from the first unread on, not the agent's own. */
  items: string[]
  /** The newest of them: what `inbox.mark` reads up to. */
  last: string
}

/**
 * A thread's batch: every message from `unreadFrom` on, in thread order, minus the agent's own
 * (and deleted ones).
 * The agent's own replies are left out so a run repeated after a crash (when its first reply may
 * already be on the board) gets the same batch, and so the same run key.
 */
export function batchOf(thread: { message: MessageView; replies: MessageView[] }, unreadFrom: string | null, ownActor: string): Batch | null {
  if (unreadFrom === null) return null
  const all = [thread.message, ...thread.replies]
  // Not in the page read: the thread is longer than the page, so the batch is the whole page.
  const start = Math.max(0, all.findIndex((m) => m.id === unreadFrom))
  const items = all.slice(start).filter((m) => m.by.actor !== ownActor && !m.deleted).map((m) => m.id)
  if (items.length === 0) return null
  return { thread: thread.message.id, channel: thread.message.channel, items, last: items[items.length - 1]! }
}

/** A stable key for a run: the same agent, thread and batch always give the same key. */
export function runKey(agent: string, thread: string, items: string[]): string {
  const h = createHash('sha256').update(JSON.stringify([agent, thread, [...items].sort()])).digest('hex')
  return h.slice(0, 32)
}

/** The idempotency id of the run's n-th send (from 1): a repeated run's sends dedupe against the first's. */
export function sendId(key: string, ordinal: number): string {
  return `agentd-${key}-${ordinal}`
}
