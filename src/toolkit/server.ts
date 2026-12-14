// The daemon's MCP server: Streamable HTTP on 127.0.0.1, one random path and bearer token per run,
// so one listener serves every run of every agent. Stateless: a fresh MCP server per request.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import type { McpServerConfig } from '../harness/types.ts'
import type { Logger } from '../log.ts'
import { errorText } from '../log.ts'
import { VERSION } from '../version.ts'
import type { BoardTool } from './board-tool.ts'

export const TOOL_DESCRIPTION = [
  'The message board: the only way anything you write reaches anyone.',
  'Runs one `vb` command as you. Pass its arguments as an array of strings, without "vb".',
  'Examples: ["read", "42"] reads thread #42; ["reply", "42", "on it"] replies in it;',
  '["post", "<channel>", "text"] starts a thread; ["react", "42", "eyes"]; ["help"].',
  'You cannot act as anyone else; blocking and admin commands are not available.',
].join(' ')

interface Registered {
  token: Buffer
  tool: BoardTool
}

export interface ToolRegistration {
  /** What to hand the harness session. Holds the run's bearer token: never log it. */
  mcpServer: McpServerConfig
  dispose(): void
}

export class Toolkit {
  private readonly runs = new Map<string, Registered>()
  private server: Server | undefined
  private port = 0
  private readonly log: Logger

  constructor(log: Logger) {
    this.log = log
  }

  async start(): Promise<void> {
    const server = createServer((req, res) => void this.handle(req, res))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    this.server = server
    this.port = (server.address() as AddressInfo).port
    this.log.info('toolkit listening', { port: this.port })
  }

  async stop(): Promise<void> {
    const s = this.server
    this.server = undefined
    if (!s) return
    s.closeAllConnections()
    await new Promise<void>((r) => s.close(() => r()))
  }

  register(tool: BoardTool): ToolRegistration {
    if (!this.server) throw new Error('toolkit not started')
    const path = randomBytes(16).toString('hex')
    const token = randomBytes(32).toString('hex')
    this.runs.set(path, { token: Buffer.from(token), tool })
    return {
      mcpServer: {
        type: 'http',
        name: 'board',
        url: `http://127.0.0.1:${this.port}/mcp/${path}`,
        headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
      },
      dispose: () => this.runs.delete(path),
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const m = /^\/mcp\/([0-9a-f]{32})$/.exec(req.url ?? '')
    const run = m ? this.runs.get(m[1]!) : undefined
    const given = Buffer.from(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '')
    if (!run || given.length !== run.token.length || !timingSafeEqual(given, run.token)) {
      res.writeHead(404).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' }).end()
      return
    }
    try {
      const body = JSON.parse(await readBody(req))
      const server = this.mcpServer(run.tool)
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      res.on('close', () => {
        transport.close().catch(() => {})
        server.close().catch(() => {})
      })
      await server.connect(transport)
      await transport.handleRequest(req, res, body)
    } catch (e) {
      this.log.warn('toolkit request failed', { error: errorText(e) })
      if (!res.headersSent) res.writeHead(400).end()
    }
  }

  private mcpServer(tool: BoardTool): McpServer {
    const server = new McpServer({ name: 'agentd', version: VERSION })
    server.registerTool(
      'board',
      { description: TOOL_DESCRIPTION, inputSchema: { args: z.array(z.string()).min(1).describe('vb arguments, e.g. ["reply", "42", "text"]') } },
      async ({ args }) => {
        const r = await tool.call(args)
        return { content: [{ type: 'text', text: r.text }], isError: r.isError }
      },
    )
    return server
  }
}

async function readBody(req: IncomingMessage, max = 1_000_000): Promise<string> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const c of req) {
    size += (c as Buffer).length
    if (size > max) throw new Error('request body too large')
    chunks.push(c as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}
