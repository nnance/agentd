// Run records in `<agent>/runs`: one root message per run key, labelled so the daemon can find
// a thread's runs (and its harness session) after a restart. The board is the durable state.
import { createHash } from 'node:crypto'
import { block, type Board, type MessageView } from '@vercel/board'
import { isOutage } from '../harness/errors.ts'

export type RunStatus = 'running' | 'sent' | 'silent' | 'failed' | 'interrupted'
const statuses: RunStatus[] = ['running', 'sent', 'silent', 'failed', 'interrupted']

/**
 * The run block's schema. A board keeps every version it was given for good (on a hosted board,
 * team-wide), and refuses the same version with another definition. So a definition never
 * changes: a change is a new version, added to `RUN_SCHEMA_VERSIONS`, and the old ones stay
 * here as they were. `schema-versions.test.ts` holds each version's fingerprint and fails when a
 * definition changes under its version. Records are read by the schema's name, whatever version
 * wrote them.
 */
export const RUN_SCHEMA_NAME = 'agentd-run'

const runSchemaV1 = {
  name: RUN_SCHEMA_NAME,
  version: 1,
  description: 'An agentd run: one harness turn on a batch of inbox items in one thread',
  schema: {
    type: 'object',
    required: ['run', 'agent', 'thread', 'status'],
    properties: {
      run: { type: 'string' },
      agent: { type: 'string' },
      thread: { type: 'string' },
      status: { enum: statuses },
      items: { type: 'array', items: { type: 'string' } },
      session: { type: 'string' },
      sends: { type: 'integer' },
      stopReason: { type: 'string' },
      error: { type: 'string' },
    },
  },
}

/** v2 adds `reason` (why a run failed or was silent). */
const runSchemaV2 = {
  name: RUN_SCHEMA_NAME,
  version: 2,
  description: 'An agentd run: one harness turn on a batch of inbox items in one thread',
  schema: {
    type: 'object',
    required: ['run', 'agent', 'thread', 'status'],
    properties: {
      run: { type: 'string' },
      agent: { type: 'string' },
      thread: { type: 'string' },
      status: { enum: statuses },
      items: { type: 'array', items: { type: 'string' } },
      session: { type: 'string' },
      sends: { type: 'integer' },
      stopReason: { type: 'string' },
      reason: { type: 'string' },
      error: { type: 'string' },
    },
  },
}

/** Every version agentd has ever registered, oldest first. Never edit one; add a version. */
export const RUN_SCHEMA_VERSIONS = [runSchemaV1, runSchemaV2] as const

/** The version agentd registers and writes now: the last one. */
export const runSchemaDefinition = RUN_SCHEMA_VERSIONS[RUN_SCHEMA_VERSIONS.length - 1]!
export const RUN_SCHEMA = `${runSchemaDefinition.name}@${runSchemaDefinition.version}`

export const LABEL = {
  thread: 'agentd.thread',
  key: 'agentd.run',
  status: 'agentd.status',
  session: 'agentd.session',
  /** Why a run is `failed` or `silent` (see `Settlement.reason`). */
  reason: 'agentd.reason',
  /** Which folder the session ran in (`cwdKey`): a session resumes only in the folder it was made in. */
  cwd: 'agentd.cwd',
} as const

/** A folder as a run-record label: a short hash, so the path itself isn't on the board. */
export function cwdKey(dir: string): string {
  return createHash('sha256').update(dir).digest('hex').slice(0, 16)
}

export interface RunRecord {
  /** The record's message ID in `<agent>/runs`. */
  id: string
  key: string
  thread: string
  status: RunStatus
  session: string | undefined
  /** The batch's message IDs, from the record's block. */
  items: string[]
  reason: string | undefined
  /** `cwdKey` of the folder its session ran in; absent on records from before agents had `cwd`. */
  cwd: string | undefined
  /** When the record was written (ISO time). */
  createdAt: string
}

/**
 * Whether a record closes its batch for good. A failure because the agent could not run (auth,
 * limit, harness) and an interrupted run do not: the batch runs again.
 */
export function isSettled(r: RunRecord): boolean {
  if (r.status === 'sent' || r.status === 'silent') return true
  if (r.status === 'failed') return !isOutage(r.reason)
  return false
}

export interface Settlement {
  status: Exclude<RunStatus, 'running'>
  sends: number
  session?: string
  stopReason?: string
  /**
   * For `failed`: the failure category (auth, limit, harness, error, timeout) or `stop:<reason>`
   * for a turn that ended on refusal, max_tokens or max_turn_requests without sending.
   * For `silent`: `no-tool-call` when the model never called the board tool.
   */
  reason?: string
  error?: string
}

function toRecord(m: MessageView): RunRecord | null {
  if (m.deleted) return null
  const l = m.labels ?? {}
  const key = l[LABEL.key]
  const thread = l[LABEL.thread]
  const status = l[LABEL.status] as RunStatus | undefined
  if (!key || !thread || !status || !statuses.includes(status)) return null
  // Any version's block: records written before an upgrade are read the same way.
  const data = m.blocks.find((b) => b.schema === RUN_SCHEMA_NAME)?.data
  const items = Array.isArray(data?.items) ? data.items.filter((i): i is string => typeof i === 'string') : []
  return { id: m.id, key, thread, status, session: l[LABEL.session] || undefined, items, reason: l[LABEL.reason] || undefined, cwd: l[LABEL.cwd] || undefined, createdAt: m.createdAt }
}

export class RunRecords {
  readonly handle: Board
  readonly channel: string
  readonly agent: string

  constructor(handle: Board, channel: string, agent: string) {
    this.handle = handle
    this.channel = channel
    this.agent = agent
  }

  /** A thread's run records, newest first (by when each was written; the board's order is not that). */
  async forThread(thread: string): Promise<RunRecord[]> {
    const page = await this.handle.threads({ channel: this.channel, label: { [LABEL.thread]: thread }, limit: 50 })
    return page.threads
      .map((t) => toRecord(t.message))
      .filter((r): r is RunRecord => r !== null)
      .sort((a, b) => (a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? 1 : -1) : Number(b.id) - Number(a.id) || 0))
  }

  /** Records still marked `running`: runs a crash or a shutdown interrupted. */
  async running(): Promise<RunRecord[]> {
    const page = await this.handle.threads({ channel: this.channel, label: { [LABEL.status]: 'running' }, limit: 200 })
    return page.threads.map((t) => toRecord(t.message)).filter((r): r is RunRecord => r !== null)
  }

  /**
   * Writes the `running` record before the harness is prompted. Idempotent per run key and
   * attempt: attempt n > 0 is the batch running again after an outage or an interruption.
   */
  async start(input: { key: string; thread: string; items: string[]; session?: string; attempt?: number }): Promise<RunRecord> {
    const data = { run: input.key, agent: this.agent, thread: input.thread, status: 'running', items: input.items }
    const m = await this.handle.post(this.channel, {
      id: input.attempt ? `run-${input.key}-${input.attempt}` : `run-${input.key}`,
      noSync: true,
      text: `run ${input.key.slice(0, 12)} on #${input.thread}: running\n\n${block(RUN_SCHEMA, data)}`,
      labels: {
        [LABEL.key]: input.key,
        [LABEL.thread]: input.thread,
        [LABEL.status]: 'running',
        ...(input.session ? { [LABEL.session]: input.session } : {}),
      },
    })
    const r = toRecord(m)
    if (!r) throw new Error(`run record #${m.id} has no agentd labels`)
    return r
  }

  async setSession(record: RunRecord, session: string, cwd?: string): Promise<void> {
    await this.handle.label(record.id, { set: { [LABEL.session]: session, ...(cwd ? { [LABEL.cwd]: cwd } : {}) } })
    record.session = session
    if (cwd) record.cwd = cwd
  }

  /**
   * The run's outcome as a reply carrying the final block. The record stays `running` (by its
   * label) until `setStatus`: the label is the last write of a run, so a crash before it makes the
   * run repeat rather than lose anything.
   */
  async writeOutcome(record: RunRecord, s: Settlement): Promise<void> {
    const data: Record<string, unknown> = { run: record.key, agent: this.agent, thread: record.thread, status: s.status, sends: s.sends }
    if (s.session ?? record.session) data.session = s.session ?? record.session
    if (s.stopReason) data.stopReason = s.stopReason
    if (s.reason) data.reason = s.reason
    if (s.error) data.error = s.error
    await this.handle.reply(record.id, {
      id: `settle-${record.id}`,
      noSync: true,
      text: `${s.status}${s.reason ? ` (${s.reason})` : ''}${s.error ? `: ${s.error}` : ''}\n\n${block(RUN_SCHEMA, data)}`,
    })
  }

  /** The status label, with the reason label in the same write: the last write of a run. */
  async setStatus(record: RunRecord, status: Settlement['status'], reason?: string): Promise<void> {
    await this.handle.label(record.id, { set: { [LABEL.status]: status, ...(reason ? { [LABEL.reason]: reason } : {}) } })
    record.status = status
    record.reason = reason
  }

  /** `writeOutcome` then `setStatus`. */
  async settle(record: RunRecord, s: Settlement): Promise<void> {
    await this.writeOutcome(record, s)
    await this.setStatus(record, s.status, s.reason)
  }
}
