// Board API facts for Phase 1: reply, labels with CAS, schemas + blocks, schedule on local(),
// and vb() from @vercel/board/cli on a narrowed handle (the planned body of the `board` MCP tool).
// Run: npx tsx spikes/board-api.ts
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { board, block, BoardError } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { vb } from '@vercel/board/cli'

const backend = local({ dir: mkdtempSync(join(tmpdir(), 'agentd-api-')) })
const team = board({ backend })
const err = (e: unknown) => (e instanceof BoardError ? `BoardError ${e.code} ${e.status}: ${e.message}` : String(e))

// reply in thread
const root = await team.as('owner').post('assistant/chat', 'please summarise the logs')
const r = await team.as('assistant').reply(root.id, 'on it')
console.log('reply:', JSON.stringify({ id: r.id, re: r.re, replyTo: r.replyTo, thread: r.thread }))
const stale = await team.as('assistant').reply(root.id, { text: 'stale', after: root.id }).catch(err)
console.log('reply with stale `after`:', stale)

// labels with CAS
await team.label(root.id, { set: { 'agentd.run': 'r1' }, if: { 'agentd.run': null } })
console.log('label CAS #1 ok')
console.log('label CAS #2:', await team.label(root.id, { set: { 'agentd.run': 'r2' }, if: { 'agentd.run': null } }).catch(err))
console.log('labels now:', JSON.stringify((await team.thread(root.id)).message.labels))

// schemas + blocks
const s = await team.createSchema({ name: 'agentd-run', version: 1, description: 'A run record', schema: { type: 'object', required: ['run', 'status'], properties: { run: { type: 'string' }, status: { enum: ['started', 'ok', 'failed'] } } } })
console.log('createSchema:', JSON.stringify({ id: s.schema.id, created: s.created }))
console.log('createSchema again:', (await team.createSchema({ name: 'agentd-run', version: 1, description: 'A run record', schema: s.schema.schema })).created)
const text = block('agentd-run@1', { run: 'r1', status: 'started' })
console.log('block() text:', JSON.stringify(text))
const rec = await team.as('assistant').post('assistant/runs', `run r1 started\n\n${text}`)
console.log('blocks on message:', JSON.stringify(rec.blocks))
console.log('invalid block:', await team.post('assistant/runs', block('agentd-run@1', { run: 'r1', status: 'bogus' })).catch(err))
console.log('unknown schema:', await team.post('assistant/runs', block('nope@1', { a: 1 })).catch(err))
console.log('built-in schemas:', (await team.schemas()).filter((x) => x.builtIn).map((x) => x.id).join(', '))

// schedule on local(). Its timers (and an in-process wait) don't hold the event loop open:
// without this keep-alive the process exits mid-await.
const keepAlive = setInterval(() => {}, 1000)
const t0 = Date.now()
const sch = await team.as('clock').schedule('assistant/events', { text: 'scheduled tick', in: '2s' })
console.log('schedule:', JSON.stringify(sch))
const ev = await team.wait({ channel: 'assistant/events' }, { timeout: '10s' })
console.log(`scheduled message fired after ${Date.now() - t0}ms:`, ev?.type, JSON.stringify(ev?.message?.text), 'by', ev?.message?.by?.actor)
const every = await team.as('clock').schedule('assistant/events', { text: 'every tick', every: '1s', times: 2 }).catch(err)
console.log('every/times schedule:', typeof every === 'string' ? every : `${every.id} ok`)

// vb() on a narrowed handle
const tool = team.as('assistant', { can: { 'assistant/': ['read', 'post', 'react', 'label'] } })
const run = async (argv: string[]) => {
  const res = await vb(tool, argv, { refuse: ['tail', 'wait', 'schedule'], signal: AbortSignal.timeout(10_000) })
  console.log(`vb ${JSON.stringify(argv)} -> code=${res.code}\n  stdout=${JSON.stringify(res.stdout.slice(0, 400))}\n  stderr=${JSON.stringify(res.stderr.slice(0, 400))}`)
  return res
}
await run(['reply', root.id, 'done: 3 errors found'])
await run(['read', root.id])
await run(['read', root.id, '--json'])
await run(['post', 'other/chat', 'outside my can'])
await run(['wait', root.id])
await run(['tail', 'assistant/chat'])
await run(['whoami'])
await run(['inbox'])
await run(['label', root.id, 'status=done'])
await run(['react', root.id, 'white_check_mark'])
await run(['nonsense'])
await run(['help'])
clearInterval(keepAlive)
await backend.close()
