import { describe, expect, it } from 'vitest'
import type { InboxEventView, InboxItemView, MessageView } from '@vercel/board'
import { batchOf, groupByThread, isWake, runKey, sendId } from './batch.ts'

const msg = (id: string, actor: string, extra: Partial<MessageView> = {}) =>
  ({ id, channel: 'assistant/chat', by: { actor }, deleted: false, ...extra }) as unknown as MessageView
const item = (thread: string, version: number, at: string) => ({ thread, version, at }) as InboxItemView
const ev = (change: string) => ({ type: 'inbox.item', cursor: '1', change, item: item('1', 1, '') }) as InboxEventView

describe('isWake', () => {
  it('wakes only on arrivals and ended snoozes', () => {
    expect(isWake(ev('arrived'))).toBe(true)
    expect(isWake(ev('woke'))).toBe(true)
    for (const c of ['read', 'unread', 'added', 'snoozed']) expect(isWake(ev(c))).toBe(false)
    expect(isWake(null)).toBe(false)
    expect(isWake({ type: 'inbox.removed', cursor: '1', version: 1, thread: '1', message: null, reader: 'x' })).toBe(false)
  })
})

describe('groupByThread', () => {
  it('keeps one item per thread, the newest version, oldest activity first', () => {
    const out = groupByThread([item('7', 1, '2026-01-01T00:00:03Z'), item('3', 1, '2026-01-01T00:00:02Z'), item('7', 4, '2026-01-01T00:00:01Z')])
    expect(out.map((i) => [i.thread, i.version])).toEqual([
      ['7', 4],
      ['3', 1],
    ])
  })
})

describe('batchOf', () => {
  const thread = {
    message: msg('2', 'owner'),
    replies: [msg('4', 'me'), msg('5', 'owner'), msg('6', 'me'), msg('7', 'clock'), msg('8', 'owner', { deleted: true })],
  }

  it('takes messages from the first unread on, minus the agent own and deleted ones', () => {
    expect(batchOf(thread, '5', 'me')).toEqual({ thread: '2', channel: 'assistant/chat', items: ['5', '7'], last: '7' })
    expect(batchOf(thread, '2', 'me')!.items).toEqual(['2', '5', '7'])
  })

  it('has nothing when nothing is unread or only own messages are', () => {
    expect(batchOf(thread, null, 'me')).toBeNull()
    expect(batchOf({ message: msg('2', 'me'), replies: [] }, '2', 'me')).toBeNull()
  })

  it('takes the whole page when the first unread is older than the page read', () => {
    expect(batchOf(thread, '1', 'me')!.items).toEqual(['2', '5', '7'])
  })

  it('gives a repeated run the same batch after its own reply landed', () => {
    const before = batchOf({ message: msg('2', 'owner'), replies: [] }, '2', 'me')!
    const after = batchOf({ message: msg('2', 'owner'), replies: [msg('3', 'me')] }, '2', 'me')!
    expect(runKey('a', before.thread, before.items)).toBe(runKey('a', after.thread, after.items))
  })
})

describe('runKey and sendId', () => {
  it('is stable, order-independent, and specific to agent, thread and items', () => {
    const k = runKey('assistant', '2', ['5', '7'])
    expect(k).toMatch(/^[0-9a-f]{32}$/)
    expect(runKey('assistant', '2', ['7', '5'])).toBe(k)
    expect(runKey('other', '2', ['5', '7'])).not.toBe(k)
    expect(runKey('assistant', '3', ['5', '7'])).not.toBe(k)
    expect(runKey('assistant', '2', ['5'])).not.toBe(k)
    expect(sendId(k, 1)).toBe(`agentd-${k}-1`)
  })
})
