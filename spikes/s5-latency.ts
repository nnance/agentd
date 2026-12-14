// S5 (local only): latency of post -> arrival in the assistant's inbox via inbox.wait, plus a
// burst to look for limits. In-process local() by default; with BOARD_URL set (vb serve), over HTTP.
// Run: npx tsx spikes/s5-latency.ts [n]
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'

const n = Number(process.argv[2] ?? 50)
const viaHttp = Boolean(process.env.BOARD_URL)
const backend = viaHttp ? undefined : local({ dir: mkdtempSync(join(tmpdir(), 'agentd-s5-')) })
const team = backend ? board({ backend }) : board()
const ch = `s5-${Date.now()}/events`
const assistant = team.as('assistant')
const clock = team.as('clock')
await assistant.post(`${ch.split('/')[0]}/runs`, 'boot')
await assistant.inbox.follow({ channel: ch })
let cursor = (await assistant.inbox.items()).cursor

const lat: number[] = []
for (let i = 0; i < n; i++) {
  const waiting = assistant.inbox.wait({ after: cursor }, { timeout: '10s' })
  const t0 = performance.now()
  await clock.post(ch, `tick ${i}`)
  const ev = await waiting
  lat.push(performance.now() - t0)
  if (!ev) throw new Error('timeout')
  cursor = ev.cursor
}
lat.sort((a, b) => a - b)
const q = (p: number) => lat[Math.min(lat.length - 1, Math.floor(p * lat.length))]!.toFixed(1)
console.log(`${viaHttp ? 'HTTP (vb serve)' : 'in-process local()'}: post->inbox.wait wake over ${n}: p50=${q(0.5)}ms p90=${q(0.9)}ms max=${q(1)}ms`)

// Burst: 500 posts as fast as possible, then one items() read
const t1 = performance.now()
let errors = 0
const results = await Promise.allSettled(Array.from({ length: 500 }, (_, i) => clock.post(ch, `burst ${i}`)))
for (const r of results) if (r.status === 'rejected') { errors++; if (errors < 3) console.log('burst error:', (r.reason as any)?.code, (r.reason as any)?.status, String(r.reason).slice(0, 200)) }
const t2 = performance.now()
const page = await assistant.inbox.items({ unread: true })
const t3 = performance.now()
console.log(`burst of 500 posts: ${(t2 - t1).toFixed(0)}ms, errors=${errors}; inbox.items after burst: ${(t3 - t2).toFixed(0)}ms, items=${page.items.length}, unread=${page.unread}`)
await backend?.close()
