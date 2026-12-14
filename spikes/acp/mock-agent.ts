// A tiny mock ACP agent over stdio (ACP v1, SDK 2.15 app API). Sessions persist to a JSON file
// (MOCK_ACP_STATE) so a second process can `session/resume` or `session/load` them.
// Each prompt: asks the client for permission, streams two agent_message_chunk updates, ends the turn.
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'

type Store = Record<string, { cwd: string; turns: string[]; systemPrompt: string | null }>
const statePath = process.env.MOCK_ACP_STATE ?? '/tmp/mock-acp-state.json'
const load = (): Store => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {})
const save = (s: Store) => writeFileSync(statePath, JSON.stringify(s, null, 2))
const textOf = (blocks: acp.ContentBlock[]) => blocks.map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('')
const notFound = (id: string) => new acp.RequestError(-32002, `session ${id} not found`)

const app = acp
  .agent({ name: 'mock-agent' })
  .onRequest(acp.methods.agent.initialize, ({ params }) => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentInfo: { name: 'mock-agent', version: '0.0.0' },
    agentCapabilities: {
      loadSession: true,
      mcpCapabilities: { http: true, sse: false },
      sessionCapabilities: { resume: {}, close: {}, systemPrompt: {} },
    },
    authMethods: [],
    _meta: { clientAskedFor: params.protocolVersion },
  }))
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    const s = load()
    const sessionId = randomUUID()
    s[sessionId] = { cwd: params.cwd, turns: [], systemPrompt: params.systemPrompt ? textOf(params.systemPrompt.content) : null }
    save(s)
    return { sessionId }
  })
  .onRequest(acp.methods.agent.session.resume, ({ params }) => {
    if (!load()[params.sessionId]) throw notFound(params.sessionId)
    return {}
  })
  .onRequest(acp.methods.agent.session.load, async ({ params, client }) => {
    const sess = load()[params.sessionId]
    if (!sess) throw notFound(params.sessionId)
    // load replays history as session/update before answering
    for (const t of sess.turns)
      await client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: t } } })
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client, signal }) => {
    const s = load()
    const sess = s[params.sessionId]
    if (!sess) throw notFound(params.sessionId)
    const text = textOf(params.prompt)
    sess.turns.push(text)
    save(s)
    const perm = await client.request(acp.methods.client.session.requestPermission, {
      sessionId: params.sessionId,
      toolCall: { toolCallId: 'tc1', title: 'board.reply', kind: 'other', status: 'pending' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })
    const chunks = [`turn ${sess.turns.length} heard: ${text}`, ` (permission: ${perm.outcome.outcome === 'selected' ? perm.outcome.optionId : 'cancelled'})`]
    for (const c of chunks) {
      if (signal.aborted) return { stopReason: 'cancelled' }
      await client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: c } } })
    }
    return { stopReason: 'end_turn' }
  })
  .onRequest(acp.methods.agent.session.close, () => {})
  .onNotification(acp.methods.agent.session.cancel, () => {})

const conn = app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>))
await conn.closed
