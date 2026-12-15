// A scriptable mock ACP agent (stdio, ACP v1) for agentd's tests. Never calls a model.
//
//   node test/mock-agent.ts --state <file> --log <file> [--mode <mode>] [--fail <kind> --fail-file <file>]
//                           [--no-bypass] [--auth <state>]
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
//   dash             reply with markdown bullets ("- one\n- two") in `text`, and "-5" in args
//   refusal          read, then end the turn with stopReason refusal (max_tokens: the same)
//   no-mcp           end the turn without ever contacting the board MCP server
//   no-tool          contact the MCP server (list tools) but never call the tool
//   crash            read, reply, then exit mid-turn while --fail-file exists (the harness dies)
//   hang             also: after the cancel, ask for a permission and log the answer
//   unsent-text      read, then write "I'll reply once it finishes…" as its own message and end
//                    the turn; on agentd's follow-up prompt, reply (unless --follow-up-silent)
//   background       read, start a detached `sleep 300` in a session of its own (as Claude Code's
//                    run_in_background does) with a matching tool_call, and end the turn; on the
//                    follow-up, reply (unless --follow-up-silent)
//
// --fail <kind>: while --fail-file exists, each prompt fails before doing anything, as
// claude-agent-acp does: auth (-32000), quota (-32003), rate_limit / overloaded / invalid_request
// (-32603 with data.errorKind), crash (the process exits). Delete the file and it recovers.
// --no-bypass: offer no bypassPermissions mode (as Claude Code does for root).
// --follow-up-silent: on agentd's follow-up prompt, write text again and send nothing.
// --auth <state>: advertise auth status and answer auth/status with this state.
//
// Every prompt also sends tool_call, plan, usage and mode updates, and two permission requests:
// an ordinary one and one with claude-agent-acp's ExitPlanMode options.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { Readable, Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import * as acp from '@agentclientprotocol/sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const { values } = parseArgs({
  options: {
    state: { type: 'string' },
    log: { type: 'string' },
    mode: { type: 'string', default: 'reply' },
    fail: { type: 'string' },
    'fail-file': { type: 'string' },
    'no-bypass': { type: 'boolean', default: false },
    auth: { type: 'string' },
    'follow-up-silent': { type: 'boolean', default: false },
    /** Advertise no `systemPrompt` session capability (no appended system prompt). */
    'no-append': { type: 'boolean', default: false },
  },
})
const statePath = values.state!
const logPath = values.log!
const mode = values.mode!
const MODES = [
  { id: 'default', name: 'Default' },
  { id: 'acceptEdits', name: 'Accept Edits' },
  { id: 'plan', name: 'Plan Mode' },
  ...(values['no-bypass'] ? [] : [{ id: 'bypassPermissions', name: 'Bypass Permissions' }]),
]
const modeState = () => ({ currentModeId: 'default', availableModes: MODES })

type Store = Record<string, { cwd: string; turns: string[]; systemPrompt: string | null }>
const load = (): Store => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {})
const save = (s: Store) => writeFileSync(statePath, JSON.stringify(s, null, 2))
const record = (event: string, fields: Record<string, unknown> = {}) =>
  appendFileSync(logPath, JSON.stringify({ t: Date.now(), pid: process.pid, mode, event, ...fields }) + '\n')
const textOf = (blocks: acp.ContentBlock[]) => blocks.map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('')
const notFound = (id: string) => new acp.RequestError(-32002, `session ${id} not found`)

const servers = new Map<string, acp.McpServer[]>()
const cancels = new Map<string, AbortController>()
const env = {
  anthropic: 'ANTHROPIC_API_KEY' in process.env,
  boardToken: 'BOARD_TOKEN' in process.env,
  vercelToken: 'VERCEL_TOKEN' in process.env,
  claudecode: 'CLAUDECODE' in process.env,
  extra: process.env.AGENTD_TEST_EXTRA ?? null,
}
record('start', { env })

async function boardTool(sessionId: string) {
  const s = servers.get(sessionId)?.find((m) => 'type' in m && m.type === 'http' && m.name === 'board')
  if (!s || !('url' in s)) throw new Error('no board MCP server for this session')
  const headers = Object.fromEntries(s.headers.map((h) => [h.name, h.value]))
  const client = new Client({ name: 'mock-agent', version: '0.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(s.url), { requestInit: { headers } }))
  const call = async (args: string[], text?: string) => {
    const r = (await client.callTool({ name: 'board', arguments: { args, ...(text !== undefined ? { text } : {}) } })) as { content: { type: string; text?: string }[]; isError?: boolean }
    const out = r.content.map((c) => c.text ?? '').join('')
    record('tool', { sessionId, args, ...(text !== undefined ? { textArg: text } : {}), isError: Boolean(r.isError), text: out.slice(0, 2000) })
    return { text: out, isError: Boolean(r.isError) }
  }
  return { call, list: () => client.listTools(), close: () => client.close() }
}

function untilCancelled(sessionId: string, signal: AbortSignal): Promise<void> {
  const c = cancels.get(sessionId)!
  return new Promise((resolve) => {
    if (c.signal.aborted || signal.aborted) return resolve()
    c.signal.addEventListener('abort', () => resolve(), { once: true })
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

async function act(sessionId: string, prompt: string, signal: AbortSignal, client: acp.AgentContext): Promise<acp.StopReason> {
  const thread = /Thread: #(\S+)/.exec(prompt)?.[1]
  if (!thread) return 'end_turn'
  if (mode === 'hang') {
    record('hanging', { sessionId })
    await untilCancelled(sessionId, signal)
    // A tool that asks after the cancel: the client should answer `cancelled`.
    const late = await client.request(acp.methods.client.session.requestPermission, {
      sessionId,
      toolCall: { toolCallId: 'late', title: 'late', kind: 'execute', status: 'pending' },
      options: [{ optionId: 'allow-once', name: 'Allow', kind: 'allow_once' }],
    })
    record('late-permission', { sessionId, outcome: late.outcome })
    return 'cancelled'
  }
  if (mode === 'no-mcp') return 'end_turn'
  const tool = await boardTool(sessionId)
  try {
    if (mode === 'no-tool') {
      await tool.list()
      return 'end_turn'
    }
    const read = await tool.call(['read', thread, '--json'])
    const parsed = JSON.parse(read.text) as { message: { text: string }; replies: { text: string }[] }
    // The newest message that isn't one of this mock's own replies.
    const newest = [parsed.message, ...parsed.replies].map((m) => m.text).filter((t) => !t.startsWith('ack: ')).at(-1)
    if (mode === 'silent') return 'end_turn'
    if (mode === 'unsent-text' || mode === 'background') {
      const say = (text: string) => client.notify(acp.methods.client.session.update, { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
      if (prompt.startsWith('agentd follow-up:')) {
        record('follow-up', { sessionId })
        if (values['follow-up-silent']) {
          await say('Still waiting on it; I will reply when it is done.')
          return 'end_turn'
        }
        await tool.call(['reply', thread, `ack: ${newest}`])
        return 'end_turn'
      }
      if (mode === 'background') {
        const bg = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' })
        bg.unref()
        record('background', { sessionId, bgPid: bg.pid })
        const rawInput = { command: 'sleep 300', run_in_background: true }
        const meta = { claudeCode: { toolName: 'Bash' } }
        await client.notify(acp.methods.client.session.update, { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'bg1', title: 'sleep 300', kind: 'execute', status: 'pending', rawInput, _meta: meta } })
        await client.notify(acp.methods.client.session.update, { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'bg1', status: 'completed', rawInput, _meta: meta } })
        return 'end_turn'
      }
      await say("I'll reply once it finishes, give me a minute.")
      return 'end_turn'
    }
    if (mode === 'refusal' || mode === 'max_tokens') return mode
    if (mode === 'slow') await new Promise((r) => setTimeout(r, 1500))
    if (mode === 'dash') {
      await tool.call(['reply', thread], '- one\n- two')
      await tool.call(['reply', thread, '-5'])
      await tool.call(['reply', '--help'])
      return 'end_turn'
    }
    if (mode === 'impersonate') {
      await tool.call(['post', thread, 'impersonated', '--as', 'owner'])
      await tool.call(['post', thread, 'impersonated', '--as=owner'])
    }
    const n = mode === 'spam' ? 3 : 1
    for (let i = 0; i < n; i++) await tool.call(['reply', thread, `ack: ${newest}${n > 1 ? ` (${i + 1})` : ''}`])
    if (mode === 'crash' && values['fail-file'] && existsSync(values['fail-file'])) {
      record('crashing', { sessionId })
      process.exit(3)
    }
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
      sessionCapabilities: { resume: {}, close: {}, ...(values['no-append'] ? {} : { systemPrompt: {} }) },
      ...(values.auth ? { auth: { status: {} } } : {}),
    },
    authMethods: [],
  }))
  .onRequest('auth/status', () => {
    record('auth-status')
    return { state: values.auth ?? 'unknown' }
  })
  .onRequest(acp.methods.agent.session.setMode, ({ params }) => {
    if (!MODES.some((m) => m.id === params.modeId)) throw acp.RequestError.invalidParams(undefined, `Mode ${params.modeId} is not available in this session`)
    record('set_mode', { sessionId: params.sessionId, modeId: params.modeId })
    return {}
  })
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    const s = load()
    const sessionId = randomUUID()
    s[sessionId] = { cwd: params.cwd, turns: [], systemPrompt: params.systemPrompt ? textOf(params.systemPrompt.content) : null }
    save(s)
    servers.set(sessionId, params.mcpServers)
    cancels.set(sessionId, new AbortController())
    record('new', { sessionId, cwd: params.cwd, processCwd: process.cwd(), systemPrompt: s[sessionId]!.systemPrompt, meta: params._meta ?? null })
    return { sessionId, modes: modeState() }
  })
  .onRequest(acp.methods.agent.session.resume, ({ params }) => {
    const found = load()[params.sessionId]
    // Like Claude Code, which keeps sessions per project folder: another cwd doesn't find it.
    if (!found || found.cwd !== params.cwd) throw notFound(params.sessionId)
    servers.set(params.sessionId, params.mcpServers ?? [])
    cancels.set(params.sessionId, new AbortController())
    record('resume', { sessionId: params.sessionId, meta: params._meta ?? null })
    return { modes: modeState() }
  })
  .onRequest(acp.methods.agent.session.load, async ({ params, client }) => {
    const sess = load()[params.sessionId]
    if (!sess || sess.cwd !== params.cwd) throw notFound(params.sessionId)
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
    const sessionId = params.sessionId
    if (values.fail && values['fail-file'] && existsSync(values['fail-file'])) {
      record('failing', { sessionId, kind: values.fail })
      switch (values.fail) {
        case 'auth':
          throw acp.RequestError.authRequired()
        case 'quota':
          throw new acp.RequestError(-32003, 'Quota exceeded', { errorKind: 'rate_limit' })
        case 'crash':
          process.exit(4)
        default:
          throw acp.RequestError.internalError({ errorKind: values.fail })
      }
    }
    const update = (u: acp.SessionUpdate) => client.notify(acp.methods.client.session.update, { sessionId, update: u })
    const perm = await client.request(acp.methods.client.session.requestPermission, {
      sessionId,
      toolCall: { toolCallId: 'tc1', title: 'board', kind: 'other', status: 'pending' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })
    record('permission', { sessionId, outcome: perm.outcome })
    // claude-agent-acp's ExitPlanMode options, in its order (permissions/options/tools.js).
    const plan = await client.request(acp.methods.client.session.requestPermission, {
      sessionId,
      toolCall: { toolCallId: 'tc-plan', title: 'Ready to code?', kind: 'switch_mode', status: 'pending', _meta: { claudeCode: { toolName: 'ExitPlanMode' } } },
      options: [
        { optionId: 'exit-plan-default', name: 'Yes, manually approve edits', kind: 'allow_once' },
        { optionId: 'exit-plan-accept-edits', name: 'Yes, auto-accept edits', kind: 'allow_always' },
        { optionId: 'exit-plan-bypass', name: 'Yes, bypass permissions', kind: 'allow_always' },
        { optionId: 'reject', name: 'No, keep planning', kind: 'reject_once' },
      ],
    })
    record('plan-permission', { sessionId, outcome: plan.outcome })
    await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } })
    await update({ sessionUpdate: 'tool_call', toolCallId: 'tc2', title: 'rm -rf /secret/path && echo token=abc', kind: 'execute', status: 'pending' })
    await update({ sessionUpdate: 'plan', entries: [{ content: 'answer', priority: 'high', status: 'in_progress' }] })
    await update({ sessionUpdate: 'usage_update', used: 1000, size: 200000 })
    await update({ sessionUpdate: 'current_mode_update', currentModeId: 'acceptEdits' })
    const stopReason = await act(sessionId, text, signal, client).catch((e: unknown) => {
      record('error', { sessionId, error: String(e) })
      throw e
    })
    record('end', { sessionId, stopReason })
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
