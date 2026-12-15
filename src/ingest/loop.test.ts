import { getEventListeners } from 'node:events'
import { describe, expect, it } from 'vitest'
import { board, BoardError } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { silentLogger } from '../log.ts'
import { InboxLoop } from './loop.ts'

describe('InboxLoop', () => {
  // Was a leak (code review): each inbox.wait left an abort listener on the daemon's signal.
  it('many waits leave no listeners behind on the loop signal', async () => {
    const backend = local({ memory: true })
    const team = board({ backend })
    const handle = team.as('assistant')
    await team.createChannel('assistant/chat')
    await handle.inbox.follow({ channel: 'assistant/chat' })
    const ac = new AbortController()
    let waits = 0
    const counting = new Proxy(handle, {
      get(t, p) {
        const v = Reflect.get(t, p)
        if (p !== 'inbox') return typeof v === 'function' && typeof p !== 'symbol' ? v.bind(t) : v
        return new Proxy(t.inbox, {
          get(i, q) {
            const w = Reflect.get(i, q)
            if (q === 'wait') return (...a: unknown[]) => (waits++, (w as (...x: unknown[]) => unknown).apply(i, a))
            return typeof w === 'function' ? w.bind(i) : w
          },
        })
      },
    })
    const loop = new InboxLoop({ handle: counting, debounceMs: 0, log: silentLogger, waitTimeoutMs: 10, onItem: async () => {} })
    const running = loop.run(ac.signal)
    const keep = setInterval(() => {}, 1000)
    try {
      // A local board's wait lasts at least about a second, whatever the timeout.
      for (let i = 0; i < 400 && waits < 6; i++) await new Promise((r) => setTimeout(r, 25))
      expect(waits).toBeGreaterThanOrEqual(6)
      expect(getEventListeners(ac.signal, 'abort').length).toBeLessThanOrEqual(1)
    } finally {
      ac.abort()
      await running
      clearInterval(keep)
      await backend.close()
    }
  }, 20_000)

  // Hosted mode: a cursor the board forgot (`cursor_expired`) means listing the inbox again from
  // scratch, not an error that restarts the agent's loop.
  it('a cursor_expired from wait: lists again and handles what arrived', async () => {
    const backend = local({ memory: true })
    const team = board({ backend })
    const handle = team.as('assistant')
    await team.createChannel('assistant/chat')
    await handle.inbox.follow({ channel: 'assistant/chat' })
    await handle.post('assistant/runs', 'boot')
    const ac = new AbortController()
    let expired = false
    const forgetful = new Proxy(handle, {
      get(t, p) {
        const v = Reflect.get(t, p)
        if (p !== 'inbox') return typeof v === 'function' && typeof p !== 'symbol' ? v.bind(t) : v
        return new Proxy(t.inbox, {
          get(i, q) {
            const w = Reflect.get(i, q)
            if (q === 'wait' && !expired)
              return async () => {
                expired = true
                await team.as('owner').post('assistant/chat', 'while the cursor expired')
                throw new BoardError('cursor_expired', 'That cursor has expired.', 410)
              }
            return typeof w === 'function' ? w.bind(i) : w
          },
        })
      },
    })
    const seen: string[] = []
    const loop = new InboxLoop({
      handle: forgetful,
      debounceMs: 0,
      log: silentLogger,
      waitTimeoutMs: 50,
      onItem: async (item) => {
        seen.push(item.thread)
        await handle.inbox.mark(item.thread, { unread: false })
      },
    })
    const keep = setInterval(() => {}, 1000)
    const running = loop.run(ac.signal)
    try {
      for (let i = 0; i < 200 && seen.length === 0; i++) await new Promise((r) => setTimeout(r, 25))
      expect(expired).toBe(true)
      expect(seen).toHaveLength(1)
    } finally {
      ac.abort()
      await expect(running).resolves.toBeUndefined()
      clearInterval(keep)
      await backend.close()
    }
  }, 20_000)
})
