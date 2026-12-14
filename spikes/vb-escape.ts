// Can a model escape a narrowed vb() handle with --as / --url / --scope, and can `refuse`
// name a subcommand (`inbox mark`)? Run: npx tsx spikes/vb-escape.ts
import { board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { vb } from '@vercel/board/cli'

const backend = local({ memory: true })
const team = board({ backend })
await team.as('owner').post('assistant/chat', 'hello')
const tool = team.as('assistant', { can: { 'assistant/': ['read', 'post'] } })
const run = async (argv: string[], refuse: string[] = []) => {
  const r = await vb(tool, argv, { refuse, signal: AbortSignal.timeout(5000) })
  console.log(`${JSON.stringify(argv)} refuse=${JSON.stringify(refuse)} -> ${r.code} ${JSON.stringify((r.stdout + r.stderr).slice(0, 160))}`)
}
await run(['post', 'assistant/chat', 'as someone else', '--as', 'owner'])
await run(['post', 'other/chat', 'outside can, as owner', '--as', 'owner'])
await run(['post', 'assistant/chat', 'as= form', '--as=clock'])
await run(['post', 'assistant/chat', 'via BOARD_URL', '--url', 'http://127.0.0.1:9/api/board'])
await run(['inbox', 'mark', '2'], ['inbox mark'])
await run(['inbox', 'mark', '2'], ['inbox'])
await run(['post', 'assistant/chat', 'x', '--json'])
const { messages } = await team.channel('assistant/chat').messages()
console.log('authors:', messages.map((m) => `${m.text} <- ${m.by.actor}`))
await backend.close()
