import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Typing, type TypingTarget } from './typing.ts'

type Call = { status?: string; lease?: number; done: boolean }

/** A typing target whose calls finish only when released, so a call can be in flight. */
function target(targets: string[] | Error = []) {
  const calls: Call[] = []
  const pending: (() => void)[] = []
  const to: TypingTarget = {
    typing: (_thread, status, o) => {
      const call: Call = { ...(status !== undefined ? { status } : {}), ...(o?.lease !== undefined ? { lease: o.lease } : {}), done: false }
      calls.push(call)
      return new Promise((resolve, reject) =>
        pending.push(() => {
          call.done = true
          if (targets instanceof Error) reject(targets)
          else resolve(targets)
        }),
      )
    },
  }
  const release = async () => {
    for (const r of pending.splice(0)) r()
    await vi.advanceTimersByTimeAsync(0)
  }
  return { to, calls, release }
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('Typing', () => {
  it('sets the status at once and renews it', async () => {
    const { to, calls, release } = target()
    const t = new Typing(to, '8', { everyMs: 1000 })
    expect(calls).toEqual([{ status: 'thinking…', done: false }])
    await release()
    await vi.advanceTimersByTimeAsync(2000)
    expect(calls.filter((c) => c.status)).toHaveLength(3)
    const s = t.stop()
    await release()
    await release()
    await s
  })

  it('stop waits for a call in flight, then ends it with a one-second lease (unmirrored), and nothing follows', async () => {
    const { to, calls, release } = target()
    const t = new Typing(to, '8', { everyMs: 1000 })
    let stopped = false
    const stopping = t.stop().then(() => (stopped = true))
    await vi.advanceTimersByTimeAsync(0)
    expect(stopped).toBe(false) // the first call is still in flight
    expect(calls).toHaveLength(1)
    await release() // the first call lands; the clear goes out
    expect(calls.at(-1)).toEqual({ lease: 1, done: false })
    await release()
    await stopping
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls).toHaveLength(2)
    await t.stop() // once only
    expect(calls).toHaveLength(2)
  })

  it('mirrored: no call at the end (any call would set the Slack status again)', async () => {
    const { to, calls, release } = target(['slack:C1:1.2'])
    const t = new Typing(to, '8', { everyMs: 1000 })
    await release()
    await vi.advanceTimersByTimeAsync(1000)
    await release()
    await t.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls.every((c) => c.status === 'thinking…')).toBe(true)
  })

  it('a failed call counts as mirrored: no call at the end', async () => {
    const { to, calls, release } = target(new Error('refused'))
    const t = new Typing(to, '8')
    await release()
    await t.stop()
    expect(calls).toHaveLength(1)
  })

  it('a send waits for a call in flight; no renewal during it or within the quiet time after it', async () => {
    const { to, calls, release } = target()
    const t = new Typing(to, '8', { everyMs: 1000, quietAfterSendMs: 5000 })
    let sendMayGo = false
    const before = t.aroundSend.before().then(() => (sendMayGo = true))
    await vi.advanceTimersByTimeAsync(0)
    expect(sendMayGo).toBe(false)
    await release()
    await before
    // The send takes 3 s: renewals skip it.
    await vi.advanceTimersByTimeAsync(3000)
    expect(calls).toHaveLength(1)
    t.aroundSend.after()
    // Within the quiet time: nothing.
    await vi.advanceTimersByTimeAsync(4000)
    expect(calls).toHaveLength(1)
    // Past it, while the turn still runs: shown again.
    await vi.advanceTimersByTimeAsync(1500)
    expect(calls).toHaveLength(2)
    const s = t.stop()
    await release()
    await release()
    await s
  })

  it('a reply at the end of the turn: nothing set between it and stop', async () => {
    const { to, calls, release } = target(['slack:C1:1.2'])
    const t = new Typing(to, '8', { everyMs: 1000 })
    await release()
    await vi.advanceTimersByTimeAsync(900)
    await t.aroundSend.before()
    t.aroundSend.after()
    await vi.advanceTimersByTimeAsync(500) // a renewal tick falls here
    await t.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls).toHaveLength(1)
  })
})
