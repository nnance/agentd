// The memory channel's privacy, and what `doctor` shows about recording.
//
// `<agent>/memory` is closed to everyone but the owner whatever the agent's visibility. Board's
// grants combine by the most specific pattern first: "an exact channel, then the longest subtree,
// then `*`" (0.81 docs, 01-board/09-access.md, "How grants combine"; `{ '*': 'all', 'security/': []
// }` hides one subtree). So a lock at `<agent>/memory/` closes it under a team agent's open
// `<agent>/`, and a private agent's `<agent>/` lock already covers it.
import type { Board, GrantView } from '@vercel/board'
import { ensurePrivate, findLock, type BoardIdentity, type Cli } from '../board/access.ts'
import type { AgentSettings, BoardKind } from '../config/index.ts'
import { agentHome } from '../harness/home.ts'
import { memoryDir, type MemoryDirInfo } from './path.ts'
import { MEMORY_LABEL, memoryChannel } from './recorder.ts'
import { DEFAULT_SCAN_LIMITS, scanMemory } from './scan.ts'

export type MemoryChannelState =
  | { state: 'local' }
  | { state: 'agent-lock' }
  | { state: 'made'; grants: string[] }
  | { state: 'private'; lock: string; alsoLetIn: { grant: string; at: string[]; principals: string[] }[] }

/**
 * Makes `<agent>/memory`, closed to everyone but the owner. On a `dir` board there are no people
 * to keep out: no locking. A private agent's lock covers it; a team agent's gets a lock of its own.
 * Throws when it can't be made private: the caller then records nothing for the agent.
 */
export async function ensureMemoryChannel(team: Board, agent: string, s: Pick<AgentSettings, 'visibility'>, kind: BoardKind, me: BoardIdentity | undefined, cli: Cli): Promise<MemoryChannelState> {
  const channel = memoryChannel(agent)
  if (kind === 'dir') {
    await team.createChannel(channel)
    return { state: 'local' }
  }
  if (s.visibility === 'private') {
    await team.createChannel(channel)
    return { state: 'agent-lock' }
  }
  if (!me) throw new Error('no identity to keep the memory channel private with')
  const p = await ensurePrivate(team, channel, me, cli, `Or set memory: { record: false } for ${agent} to record nothing.`)
  return p
}

/** The memory folder an agent's sessions use (see `path.ts`), from its settings. */
export function agentMemoryDir(s: Pick<AgentSettings, 'cwd' | 'memory' | 'harness' | 'name'>, home: string, env: NodeJS.ProcessEnv = process.env): MemoryDirInfo {
  return memoryDir(s.cwd ?? agentHome(home, s.name), { ...(s.memory.dir ? { configured: s.memory.dir } : {}), env: { ...env, ...s.harness.env } })
}

/**
 * The memory is also the owner's: the agent runs in a project checkout (`cwd`), where the owner's
 * own interactive sessions use the same memory folder, as does any other agent with that cwd.
 */
export function memoryShared(s: Pick<AgentSettings, 'cwd'>): boolean {
  return s.cwd !== undefined
}

export interface MemoryStatus {
  dir: string
  from: MemoryDirInfo['from']
  exists: boolean
  /** Files the folder has that would be recorded / skipped now. */
  files: number
  skipped: number
  /** On the board: file messages not labelled deleted, and the latest record time. */
  recorded?: number
  lastRecordedAt?: string
  boardError?: string
}

/** For `doctor`: the folder (read-only scan) and what the board holds. */
export async function memoryStatus(team: Board, agent: string, info: MemoryDirInfo): Promise<MemoryStatus> {
  const scan = await scanMemory(info.dir, DEFAULT_SCAN_LIMITS)
  const status: MemoryStatus = { dir: info.dir, from: info.from, exists: scan.exists, files: scan.files.length, skipped: scan.skipped.length }
  try {
    const page = await team.threads({ channel: memoryChannel(agent), limit: 100 })
    const files = page.threads.map((t) => t.message.labels ?? {}).filter((l) => l[MEMORY_LABEL.marker])
    status.recorded = files.filter((l) => !l[MEMORY_LABEL.deleted]).length
    const last = files.map((l) => l[MEMORY_LABEL.deleted] ?? l[MEMORY_LABEL.at] ?? '').sort().at(-1)
    if (last) status.lastRecordedAt = last
  } catch (e) {
    status.boardError = e instanceof Error ? e.message : String(e)
  }
  return status
}

/** Whether grants close `<agent>/memory/` to everyone (its own lock, or the agent's). */
export function memoryLocked(grants: GrantView[], agent: string): boolean {
  return findLock(grants, memoryChannel(agent)) !== undefined || findLock(grants, agent) !== undefined
}
