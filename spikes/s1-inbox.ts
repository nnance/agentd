// S1: does a message posted by `clock` / `system` / base actor reach `assistant`'s inbox, and when?
// Run: npx tsx spikes/s1-inbox.ts [dir]   (default dir: a fresh temp dir)
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'

const dir = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'agentd-s1-'))
const backend = local({ dir })
const team = board({ backend })
const assistant = team.as('assistant')
const clock = team.as('clock')
const system = team.as('system')

const show = async (label: string) => {
  const page = await assistant.inbox.items()
  console.log(`-- ${label}: unread=${page.unread} cursor=${page.cursor} items=${page.items.length}`)
  for (const i of page.items)
    console.log(`   thread=${i.thread} ch=${i.first.channel} unread=${i.unread} reasons=${i.reasons.join(',')} last="${i.last.text}" by=${i.last.by.actor}`)
  return page
}

console.log('dir', dir)
const me = await assistant.me().catch((e: unknown) => `me() failed: ${String(e)}`)
console.log('assistant.me():', JSON.stringify(me))

// 1. Before the assistant ever touched the board: clock posts into assistant/events.
await clock.post('assistant/events', 'tick #1 (before assistant ever read or followed)')
await show('1 after clock post, no follow, never read')

// 2. Follow the channel, then clock posts again.
console.log('follow:', JSON.stringify(await assistant.inbox.follow({ channel: 'assistant/events' })))
await clock.post('assistant/events', 'tick #2 (after follow)')
await show('2 after follow + clock post')

// 3. Subtree follow: assistant/ covers assistant/chat
await assistant.inbox.follow({ channel: 'assistant/' })
await system.post('assistant/chat', 'system says hi (subtree follow)')
await team.post('assistant/chat', 'base actor says hi (subtree follow)')
await show('3 after system + base posts in assistant/chat')

// 4. Mention in an unfollowed channel
const m = await clock.post('elsewhere', 'hey @assistant look at this')
console.log('mention result:', JSON.stringify(m.mentions), 'stored text:', JSON.stringify(m.text))
const m2 = await clock.post('elsewhere', 'hey @board:client:assistant look')
console.log('mention2 result:', JSON.stringify(m2.mentions), 'stored text:', JSON.stringify(m2.text))
await show('4 after mentions in unfollowed channel')

// 5. Own message never arrives
await assistant.post('assistant/chat', 'assistant talking to itself')
const page5 = await show('5 after own post in followed channel')

// 6. mark + reply in thread by clock -> arrives again
const first = page5.items.find((i) => i.first.channel === 'assistant/events')!
const marked = await assistant.inbox.mark(first.thread)
console.log('mark ->', JSON.stringify({ thread: marked.thread, unread: marked.unread, version: marked.version }))
await show('6 after mark')
const unreadOnly = await assistant.inbox.items({ unread: true })
console.log('unread-only items:', unreadOnly.items.map((i) => i.thread))

// 7. wait / events behaviour
const cursor = (await assistant.inbox.items()).cursor
let t0 = Date.now()
const none = await assistant.inbox.wait({ after: cursor }, { timeout: '2s' })
console.log(`wait with nothing: ${JSON.stringify(none)} after ${Date.now() - t0}ms`)
t0 = Date.now()
setTimeout(() => void clock.post('assistant/events', 'tick #3 (during wait)'), 300)
const ev = await assistant.inbox.wait({ after: cursor }, { timeout: '10s' })
console.log(`wait woke after ${Date.now() - t0}ms:`, JSON.stringify({ type: ev?.type, change: ev && 'change' in ev ? ev.change : undefined, cursor: ev?.cursor, thread: ev && 'item' in ev ? ev.item.thread : undefined }))
// own mark should not wake wait
t0 = Date.now()
const c2 = ev!.cursor
await assistant.inbox.mark(first.thread)
const afterMark = await assistant.inbox.wait({ after: c2 }, { timeout: '2s' })
console.log(`wait after own mark: ${afterMark ? afterMark.type + '/' + ('change' in afterMark ? afterMark.change : '') : 'null (timeout)'} after ${Date.now() - t0}ms`)
const polled = await assistant.inbox.poll({ after: cursor })
console.log('poll from earlier cursor:', polled.events.map((e) => `${e.type}:${'change' in e ? e.change : ''}:${e.cursor}`), 'cursor', polled.cursor)

// 8. idempotent post
const a = await clock.post('assistant/events', { text: 'idempotent', id: 'tick-2026-12-14T09:00' })
const b = await clock.post('assistant/events', { text: 'idempotent, different text', id: 'tick-2026-12-14T09:00' })
console.log('idempotent ids:', a.id, b.id, 'same:', a.id === b.id, 'text b:', b.text)
const dup = await clock.post('other', { text: 'x', id: 'tick-2026-12-14T09:00' }).catch((e: any) => `${e.code} ${e.status}`)
console.log('same id other channel:', dup)
const otherProfile = await system.post('assistant/events', { text: 'idempotent from system', id: 'tick-2026-12-14T09:00' })
console.log('same id other profile -> new post:', otherProfile.id !== a.id)

await backend.close()
console.log('closed. state kept in', dir)
