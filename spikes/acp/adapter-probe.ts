// S3 (partial): spawn claude-agent-acp with NO Claude login (scrubbed env, empty HOME), send
// initialize, record capabilities and auth methods, then try session/new and record the error.
// Run: npx tsx spikes/acp/adapter-probe.ts
// It never logs in and never prompts a model.
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'

const require = createRequire(import.meta.url)
const adapterBin = join(require.resolve('@agentclientprotocol/claude-agent-acp/package.json'), '..', 'dist', 'index.js')
const home = mkdtempSync(join(tmpdir(), 'acp-nologin-home-'))
const cwd = mkdtempSync(join(tmpdir(), 'acp-nologin-cwd-'))
// Only what a fresh, logged-out host would have. No ANTHROPIC_* / CLAUDE_* variables.
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_AGENT_LOGS: join(home, 'logs') }

const child = spawn(process.execPath, [adapterBin], { stdio: ['pipe', 'pipe', 'pipe'], env, cwd })
let stderr = ''
child.stderr!.on('data', (d) => (stderr += d))
const stream = acp.ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>)
const notes: string[] = []
const app = acp
  .client({ name: 'agentd-probe' })
  .onNotification('*', ({ method, params }) => void notes.push(`${method} ${JSON.stringify(params).slice(0, 400)}`))
  .onRequest('*', ({ method }) => {
    notes.push(`request from agent: ${method}`)
    throw acp.RequestError.methodNotFound(method)
  })

let sid: string | undefined
const fmt = (e: unknown) => (e instanceof acp.RequestError ? JSON.stringify({ code: e.code, message: e.message, data: e.data }) : String(e))
await app.connectWith(stream, async (ctx) => {
  console.log('adapter:', adapterBin)
  const init = await ctx.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: true } },
    clientInfo: { name: 'agentd', version: '0.0.0' },
  })
  console.log('initialize response:\n' + JSON.stringify(init, null, 2))
  const t0 = Date.now()
  const res = await ctx
    .request(acp.methods.agent.session.new, {
      cwd,
      mcpServers: [{ type: 'http', name: 'board', url: 'http://127.0.0.1:9/mcp', headers: [] }],
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'You are assistant.' }] },
    }, { cancellationSignal: AbortSignal.timeout(90_000), stopWaitingOnCancel: true })
    .then((r) => { sid = r.sessionId; return `OK ${JSON.stringify(r)}` }, fmt)
  console.log(`session/new without login (${Date.now() - t0}ms): ${res}`)
  const st = await ctx.request('auth/status', {}).then((r) => JSON.stringify(r), fmt)
  console.log('auth/status:', st)
  if (sid) console.log('session/close:', await ctx.request(acp.methods.agent.session.close, { sessionId: sid }).then((r) => JSON.stringify(r), fmt))
})
// End stdin and let the adapter exit by itself (killing it while it writes gives EPIPE noise).
child.stdin!.end()
const code = await Promise.race([new Promise((r) => child.on('exit', (c, sig) => r(`exit ${c} ${sig}`))), new Promise((r) => setTimeout(() => r('still running after 5s'), 5000))])
console.log('adapter after stdin end:', code)
child.kill()
console.log('notifications:\n' + notes.map((n) => '  ' + n).join('\n'))
console.log('stderr (first 1500 chars):\n' + stderr.slice(0, 1500))
