// Shared test helpers: temp dirs, a config that runs the mock agent, polling.
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Board, MessageView } from '@vercel/board'
import type { AgentdConfigInput } from '../src/config/index.ts'

export const MOCK_AGENT = join(import.meta.dirname, 'mock-agent.ts')
export const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts')

const created: string[] = []

/** A new temp dir, removed after the test file by `removeTempDirs` (registered in test/setup.ts). */
export function tempDir(prefix = 'agentd-test-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  created.push(d)
  return d
}

export function removeTempDirs(): void {
  for (const d of created.splice(0)) rmSync(d, { recursive: true, force: true })
}

export type MockMode =
  | 'reply'
  | 'silent'
  | 'unsent-text'
  | 'background'
  | 'hang'
  | 'reply-then-hang'
  | 'impersonate'
  | 'spam'
  | 'slow'
  | 'dash'
  | 'refusal'
  | 'max_tokens'
  | 'no-mcp'
  | 'no-tool'
  | 'crash'

export interface TestConfigOptions {
  mode?: MockMode
  runMinutes?: number
  sendsPerRun?: number
  debounceMs?: number
  /** More mock flags, e.g. ['--fail', 'quota', '--fail-file', path]. */
  flags?: string[]
  /** Agent names (default: just `assistant`). */
  agents?: string[]
  board?: AgentdConfigInput['board']
  /** `owner.actor`. Default: `board:client:owner` (what `team.as('owner')` writes as on `local()`) on a dir board, else none (the daemon's person). */
  owner?: string | null
  /** Per-agent settings merged into every agent's entry. */
  agent?: Partial<AgentdConfigInput['agents'][string]>
}

/** What `team.as('owner')` writes as on a `local()` board (its principal; no profile). */
export const LOCAL_OWNER = 'board:client:owner'

export function testConfig(dir: string, opts: TestConfigOptions = {}): AgentdConfigInput {
  const owner = opts.owner === undefined ? (opts.board && !('dir' in opts.board) ? undefined : LOCAL_OWNER) : opts.owner ?? undefined
  return {
    board: opts.board ?? { name: 'test', dir: join(dir, 'board') },
    owner: { ...(owner ? { actor: owner } : {}), timezone: 'UTC' },
    harnesses: {
      'claude-code': {
        command: process.execPath,
        args: [MOCK_AGENT, '--state', join(dir, 'mock-state.json'), '--log', join(dir, 'mock.log'), '--mode', opts.mode ?? 'reply', ...(opts.flags ?? [])],
      },
    },
    defaults: { harness: 'claude-code', limits: { runMinutes: opts.runMinutes ?? 1, sendsPerRun: opts.sendsPerRun ?? 5 } },
    agents: Object.fromEntries((opts.agents ?? ['assistant']).map((a) => [a, { instructions: `You are ${a}, a helpful test agent.`, memory: { dir: join(dir, 'memory', a) }, ...opts.agent }])),
    home: join(dir, 'agentd-home'),
    debounceMs: opts.debounceMs ?? 0,
  }
}

export interface MockEvent {
  pid: number
  event: string
  sessionId?: string
  text?: string
  args?: string[]
  isError?: boolean
  env?: Record<string, boolean>
  [k: string]: unknown
}

export function mockLog(dir: string): MockEvent[] {
  const p = join(dir, 'mock.log')
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as MockEvent)
}

export async function waitFor<T>(fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, label: string, timeoutMs = 20_000): Promise<T> {
  const until = Date.now() + timeoutMs
  let last: unknown
  for (;;) {
    try {
      const v = await fn()
      if (v) return v
    } catch (e) {
      last = e
    }
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}${last ? `: ${String(last)}` : ''}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

/** The thread's replies written by `actor`. */
export async function repliesBy(team: Board, thread: string, actor: string): Promise<MessageView[]> {
  const t = await team.thread(thread)
  return t.replies.filter((m) => m.by.actor === actor)
}

export async function unreadCount(team: Board, agent: string): Promise<number> {
  return (await team.as(agent).inbox.items({ unread: true })).unread
}

/** The run records' labels in `<agent>/runs` (roots only, boot record excluded). */
export async function runRecords(team: Board, agent: string): Promise<Record<string, string>[]> {
  const page = await team.threads({ channel: `${agent}/runs`, limit: 100 })
  return page.threads.map((t) => t.message.labels ?? {}).filter((l) => l['agentd.run'])
}
