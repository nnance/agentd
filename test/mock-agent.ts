// A scriptable mock ACP agent (stdio, ACP v1) for agentd's tests. Never calls a model.
//
//   node test/mock-agent.ts --state <file> --log <file> [--mode <mode>]
//
// Sessions persist in --state so another process can resume or load them. Every event goes to
// --log as one JSON line, for assertions. On a prompt it finds `Thread: #<id>` in the text, then
// calls the `board` MCP tool the session was given, per --mode:
//   reply            read the thread, reply "ack: <newest text>"  (default)
//   silent           read the thread, send nothing
//   hang             hang before any tool call, until cancelled
//   reply-then-hang  reply, then hang until cancelled (a kill mid-run leaves one reply behind)
//   impersonate      try to post with --as owner and --as=owner, then reply
//   spam             reply three times
//   slow             read, wait 1.5 s (so a test can post mid-run), then reply
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { Readable, Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import * as acp from '@agentclientprotocol/sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const { values } = parseArgs({ options: { state: { type: 'string' }, log: { type: 'string' }, mode: { type: 'string', default: 'reply' } } })
const statePath = values.state!
const logPath = values.log!
const mode = values.mode!

type Store = Record<string, { cwd: string; turns: string[]; systemPrompt: string | null }>
const load = (): Store => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {})
const save = (s: Store) => writeFileSync(statePath, JSON.stringify(s, null, 2))
const record = (event: string, fields: Record<string, unknown> = {}) =>
  appendFileSync(logPath, JSON.stringify({ t: Date.now(), pid: process.pid, mode, event, ...fields }) + '\n')
const textOf = (blocks: acp.ContentBlock[]) => blocks.map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('')
const notFound = (id: string) => new acp.RequestError(-32002, `session ${id} not found`)

const servers = new Map<string, acp.McpServer[]>()
const cancels = new Map<string, AbortController>()
const env = { anthropic: 'ANTHROPIC_API_KEY' in process.env, boardToken: 'BOARD_TOKEN' in process.env, vercelToken: 'VERCEL_TOKEN' in process.env }
record('start', { env })

async function boardTool(sessionId: string) {
  const s = servers.get(sessionId)?.find((m) => 'type' in m && m.type === 'http' && m.name === 'board')
  if (!s || !('url' in s)) throw new Error('no board MCP server for this session')
  const headers = Object.fromEntries(s.headers.map((h) => [h.name, h.value]))
  const client = new Client({ name: 'mock-agent', version: '0.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(s.url), { requestInit: { headers } }))
  const call = async (args: string[]) => {
    const r = (await client.callTool({ name: 'board', arguments: { args } })) as { content: { type: string; text?: string }[]; isError?: boolean }
    const text = r.content.map((c) => c.text ?? '').join('')
    record('tool', { sessionId, args, isError: Boolean(r.isError), text: text.slice(0, 2000) })
    return { text, isError: Boolean(r.isError) }
  }
  return { call, close: () => client.close() }
}

function untilCancelled(sessionId: string, signal: AbortSignal): Promise<void> {
  const c = cancels.get(sessionId)!
  return new Promise((resolve) => {
    if (c.signal.aborted || signal.aborted) return resolve()
    c.signal.addEventListener('abort', () => resolve(), { once: true })
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

async function act(sessionId: string, prompt: string, signal: AbortSignal): Promise<acp.StopReason> {
  const thread = /Thread: #(\S+)/.exec(prompt)?.[1]
  if (!thread) return 'end_turn'
  if (mode === 'hang') {
    record('hanging', { sessionId })
    await untilCancelled(sessionId, signal)
    return 'cancelled'
  }
  const tool = await boardTool(sessionId)
  try {
    const read = await tool.call(['read', thread, '--json'])
    const parsed = JSON.parse(read.text) as { message: { text: string }; replies: { text: string }[] }
    // The newest message that isn't one of this mock's own replies.
    const newest = [parsed.message, ...parsed.replies].map((m) => m.text).filter((t) => !t.startsWith('ack: ')).at(-1)
    if (mode === 'silent') return 'end_turn'
    if (mode === 'slow') await new Promise((r) => setTimeout(r, 1500))
    if (mode === 'impersonate') {
      await tool.call(['post', thread, 'impersonated', '--as', 'owner'])
      await tool.call(['post', thread, 'impersonated', '--as=owner'])
    }
    const n = mode === 'spam' ? 3 : 1
    for (let i = 0; i < n; i++) await tool.call(['reply', thread, `ack: ${newest}${n > 1 ? ` (${i + 1})` : ''}`])
    if (mode === 'reply-then-hang') {
      record('hanging', { sessionId })
      await untilCancelled(sessionId, signal)
      return 'cancelled'
    }
    return 'end_turn'
  } finally {
    await tool.close()
  }
}

const app = acp
  .agent({ name: 'mock-agent' })
  .onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentInfo: { name: 'mock-agent', version: '0.0.0' },
    agentCapabilities: {
      loadSession: true,
      mcpCapabilities: { http: true, sse: false },
      sessionCapabilities: { resume: {}, close: {}, systemPrompt: {} },
    },
    authMethods: [],
  }))
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    const s = load()
    const sessionId = randomUUID()
    s[sessionId] = { cwd: params.cwd, turns: [], systemPrompt: params.systemPrompt ? textOf(params.systemPrompt.content) : null }
    save(s)
    servers.set(sessionId, params.mcpServers)
    cancels.set(sessionId, new AbortController())
    record('new', { sessionId, cwd: params.cwd, systemPrompt: s[sessionId]!.systemPrompt })
    return { sessionId }
  })
  .onRequest(acp.methods.agent.session.resume, ({ params }) => {
    if (!load()[params.sessionId]) throw notFound(params.sessionId)
    servers.set(params.sessionId, params.mcpServers ?? [])
    cancels.set(params.sessionId, new AbortController())
    record('resume', { sessionId: params.sessionId })
    return {}
  })
  .onRequest(acp.methods.agent.session.load, async ({ params, client }) => {
    const sess = load()[params.sessionId]
    if (!sess) throw notFound(params.sessionId)
    servers.set(params.sessionId, params.mcpServers)
    cancels.set(params.sessionId, new AbortController())
    for (const t of sess.turns)
      await client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: t } } })
    record('load', { sessionId: params.sessionId })
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client, signal }) => {
    const s = load()
    const sess = s[params.sessionId]
    if (!sess) throw notFound(params.sessionId)
    const text = textOf(params.prompt)
    sess.turns.push(text)
    save(s)
    record('prompt', { sessionId: params.sessionId, text })
    const perm = await client.request(acp.methods.client.session.requestPermission, {
      sessionId: params.sessionId,
      toolCall: { toolCallId: 'tc1', title: 'board', kind: 'other', status: 'pending' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })
    record('permission', { sessionId: params.sessionId, outcome: perm.outcome })
    await client.notify(acp.methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } } })
    const stopReason = await act(params.sessionId, text, signal).catch((e: unknown) => {
      record('error', { sessionId: params.sessionId, error: String(e) })
      throw e
    })
    record('end', { sessionId: params.sessionId, stopReason })
    return { stopReason }
  })
  .onRequest(acp.methods.agent.session.close, ({ params }) => {
    record('close', { sessionId: params.sessionId })
    return {}
  })
  .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
    record('cancel', { sessionId: params.sessionId })
    cancels.get(params.sessionId)?.abort()
  })

const conn = app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>))
await conn.closed
record('exit')
process.exit(0)
