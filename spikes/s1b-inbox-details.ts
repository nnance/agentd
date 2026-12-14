// S1b: mentions of profiles, whether the agent's own mark wakes inbox.wait, and durability of
// marks across a process restart on local(). Run twice on the same dir:
//   npx tsx spikes/s1b-inbox-details.ts <dir> first
//   npx tsx spikes/s1b-inbox-details.ts <dir> second
import { board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'

const [dir = '.board-s1b', phase = 'first'] = process.argv.slice(2)
const backend = local({ dir })
const team = board({ backend })
const assistant = team.as('assistant')
const clock = team.as('clock')
const summary = async (label: string) => {
  const p = await assistant.inbox.items()
  console.log(label, 'unread=', p.unread, 'cursor=', p.cursor, p.items.map((i) => `${i.thread}:${i.first.channel}:u${i.unread}:${i.reasons}`).join(' '))
  return p
}

if (phase === 'first') {
  const actors = await team.actors().catch((e: unknown) => String(e))
  console.log('actors before:', JSON.stringify(actors))
  const m0 = await clock.post('elsewhere', 'mention before assistant exists: @assistant')
  console.log('mention before:', JSON.stringify(m0.mentions))
  await assistant.post('assistant/runs', 'assistant boot')
  console.log('actors after:', JSON.stringify(await team.actors()))
  for (const h of ['@assistant', '@client/assistant', '@board:client:assistant']) {
    const m = await clock.post('elsewhere', `ping ${h} please`)
    console.log(`mention ${h}:`, JSON.stringify(m.mentions), '->', JSON.stringify(m.text))
  }
  await summary('after mentions:')
  await assistant.inbox.follow({ channel: 'assistant/events' })
  const t = await clock.post('assistant/events', 'tick A')
  const p = await summary('after tick A:')
  // Does my own mark wake a wait from the current cursor?
  const t0 = Date.now()
  const waiting = assistant.inbox.wait({ after: p.cursor }, { timeout: '1500ms' })
  await assistant.inbox.mark(t.id)
  const ev = await waiting
  console.log('own mark during wait ->', ev ? `${ev.type}/${'change' in ev ? ev.change : ''} thread=${'item' in ev ? ev.item.thread : ''}` : 'null', `${Date.now() - t0}ms`)
  // A second mark of an already-read item
  const p2 = await assistant.inbox.items()
  const w2 = assistant.inbox.wait({ after: p2.cursor }, { timeout: '1500ms' })
  await assistant.inbox.mark(t.id)
  const ev2 = await w2
  console.log('re-mark of read item during wait ->', ev2 ? `${ev2.type}/${'change' in ev2 ? ev2.change : ''}` : 'null (timeout)')
  // reply in thread by clock re-raises the item
  await clock.reply(t.id, 'tick A follow-up in thread')
  await summary('after clock reply in thread:')
  // leave one unread for the restart check
  await clock.post('assistant/events', 'tick B (left unread across restart)')
  await summary('end of first process:')
  await backend.close()
} else {
  await summary('second process start:')
  const t0 = Date.now()
  const ev = await assistant.inbox.wait({}, { timeout: '1s' })
  console.log('wait({}) with no cursor in new process ->', ev ? ev.type : 'null', `${Date.now() - t0}ms`)
  await backend.close()
}
