// S7: ACP client (SDK 2.15 app API) that spawns an agent subprocess over stdio and round-trips
// initialize -> session/new -> session/prompt (streamed updates, permission) -> end_turn, then in a
// SECOND subprocess resumes the same session id and prompts again, then session/load replays history.
// Run: npx tsx spikes/acp/client.ts            (uses the mock agent)
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import * as acp from '@agentclientprotocol/sdk'

const here = dirname(fileURLToPath(import.meta.url))
const state = join(mkdtempSync(join(tmpdir(), 'mock-acp-')), 'state.json')

function spawnAgent() {
  const child = spawn(process.execPath, ['--import', 'tsx', join(here, 'mock-agent.ts')], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, MOCK_ACP_STATE: state },
  })
  const stream = acp.ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>)
  return { child, stream }
}

function makeClient(log: string[]) {
  return acp
    .client({ name: 'agentd-spike' })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      const u = params.update
      log.push(`update ${u.sessionUpdate}${'content' in u && u.content && !Array.isArray(u.content) && u.content.type === 'text' ? `: ${JSON.stringify(u.content.text)}` : ''}`)
    })
    .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
      log.push(`permission asked for ${params.toolCall.title} options=${params.options.map((o) => o.optionId)}`)
      const allow = params.options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always')
      return { outcome: allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } }
    })
}

const init = (ctx: acp.ClientContext) =>
  ctx.request(acp.methods.agent.initialize, { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 'agentd', version: '0.0.0' } })

// Process 1: new + prompt
const log1: string[] = []
const a1 = spawnAgent()
const sessionId = await makeClient(log1).connectWith(a1.stream, async (ctx) => {
  const init1 = await init(ctx)
  log1.push(`initialize -> protocolVersion=${init1.protocolVersion} caps=${JSON.stringify(init1.agentCapabilities)}`)
  const { sessionId } = await ctx.request(acp.methods.agent.session.new, {
    cwd: process.cwd(),
    mcpServers: [{ type: 'http', name: 'board', url: 'http://127.0.0.1:7777/mcp', headers: [] }],
    systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'You are assistant.' }] },
  })
  log1.push(`session/new -> ${sessionId}`)
  const res = await ctx.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: 'new event in assistant/chat #12' }] })
  log1.push(`session/prompt -> stopReason=${res.stopReason}`)
  return sessionId
})
a1.child.kill()
console.log('--- process 1 (new)\n' + log1.join('\n'))

// Process 2: resume the same session id in a fresh agent process, using the SessionBuilder-free path
const log2: string[] = []
const a2 = spawnAgent()
await makeClient(log2).connectWith(a2.stream, async (ctx) => {
  await init(ctx)
  const r = await ctx.request(acp.methods.agent.session.resume, { sessionId, cwd: process.cwd(), mcpServers: [] })
  log2.push(`session/resume ${sessionId} -> ${JSON.stringify(r)}`)
  const res = await ctx.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: 'second event #13' }] })
  log2.push(`session/prompt -> stopReason=${res.stopReason}`)
  const missing = await ctx.request(acp.methods.agent.session.resume, { sessionId: 'nope', cwd: process.cwd() }).catch((e: unknown) => (e instanceof acp.RequestError ? `RequestError code=${e.code} ${e.message}` : String(e)))
  log2.push(`session/resume unknown id -> ${missing}`)
  await ctx.request(acp.methods.agent.session.load, { sessionId, cwd: process.cwd(), mcpServers: [] })
  log2.push('session/load -> done (history replayed above as user_message_chunk)')
})
a2.child.kill()
console.log('--- process 2 (resume, load)\n' + log2.join('\n'))

// Same thing with the high-level SessionBuilder helper, in-process (agent app <-> client app)
const log3: string[] = []
const a3 = spawnAgent()
await makeClient(log3).connectWith(a3.stream, async (ctx) => {
  await init(ctx)
  await ctx.buildSession(process.cwd()).withSession(async (session) => {
    const textP = session.readText()
    await session.prompt('hello via SessionBuilder')
    log3.push(`SessionBuilder readText -> ${JSON.stringify(await textP)}`)
  })
})
a3.child.kill()
console.log('--- process 3 (SessionBuilder)\n' + log3.join('\n'))
