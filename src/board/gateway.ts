// Opens the board and prepares each agent's profile on it: channels, schemas, boot record, follow.
import { board, type Board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import type { AgentdConfig } from '../config/index.ts'
import { RUN_SCHEMA_VERSIONS, runSchemaDefinition } from '../runs/records.ts'

export interface OpenBoard {
  team: Board
  close(): Promise<void>
  /** Variables removed from the daemon's environment so they can't retarget the board (logged at startup). */
  cleared?: string[]
}

/**
 * Variables the board SDK reads that would override the config: `BOARD_URL` (any board, instead
 * of the hosted one), `BOARD_PROFILE`/`BOARD_AVATAR` (the base handle would write as a profile).
 * Credentials (`BOARD_TOKEN`, `vercel login`) and the team (`VERCEL_ORG_ID`) stay: the daemon
 * needs them. The harness gets none of them (src/harness/env.ts).
 */
const RETARGETING_ENV = ['BOARD_URL', 'BOARD_PROFILE', 'BOARD_AVATAR'] as const

/**
 * `dir`: an in-process `local()` board (SQLite in that folder; another process can open the same
 * folder). `url`: a board served elsewhere (`vb serve`), reached through `BOARD_URL`, which is how
 * `board()` finds one in this version. Neither: the team's board on Vercel (`board({ name, team })`,
 * made on first use), with the SDK's credentials (0.81: a deployment's OIDC token, `BOARD_TOKEN`,
 * `VERCEL_AUTH_TOKEN`, then `vercel login`; never `VERCEL_TOKEN`).
 */
export function openBoard(config: AgentdConfig['board'], env: NodeJS.ProcessEnv = process.env): OpenBoard {
  if (config.kind === 'dir') {
    const backend = local({ dir: config.dir! })
    return { team: board({ backend }), close: () => backend.close() }
  }
  const cleared = RETARGETING_ENV.filter((k) => env[k] !== undefined && !(k === 'BOARD_URL' && env[k] === config.url))
  for (const k of RETARGETING_ENV) delete env[k]
  if (config.kind === 'url') env.BOARD_URL = config.url
  // An HTTP client: nothing to close (its long-polls end with the daemon's signal).
  const team = board({ name: config.name, ...(config.kind === 'hosted' && config.team ? { team: config.team } : {}) })
  return { team, close: async () => {}, cleared }
}

/**
 * Every schema version agentd has ever registered on a board, by schema. A board never forgets a
 * version and refuses it with another definition, so these never change (see records.ts);
 * `schema-versions.test.ts` checks each against its fingerprint.
 */
export const SCHEMA_HISTORY = { [runSchemaDefinition.name]: RUN_SCHEMA_VERSIONS } as const

/** The schema versions agentd registers and writes now. */
export const CURRENT_SCHEMAS = [runSchemaDefinition] as const

/** Registers the schemas agentd writes. Idempotent; needs `manage`. */
export async function registerSchemas(team: Board): Promise<void> {
  for (const s of CURRENT_SCHEMAS) await team.createSchema(s)
}

export interface AgentChannels {
  chat: string
  events: string
  runs: string
}

export function channelsOf(agent: string): AgentChannels {
  return { chat: `${agent}/chat`, events: `${agent}/events`, runs: `${agent}/runs` }
}

export interface AgentProfile {
  agent: string
  /** The daemon's handle for the agent's profile: full rights, never handed to the model. */
  handle: Board
  /** The handle the model's `board` tool runs on: read, post and react in `<agent>/chat` and `<agent>/events` only. */
  toolHandle: Board
  channels: AgentChannels
  /** The profile's actor ID, as messages' `by.actor` show it. */
  actor: string
}

/** What the model's `board` tool may do: read, post and react in the agent's chat and events channels. */
export function toolCan(agent: string): Record<string, ('read' | 'post' | 'react')[]> {
  const { chat, events } = channelsOf(agent)
  return { [chat]: ['read', 'post', 'react'], [events]: ['read', 'post', 'react'] }
}

/**
 * Prepares an agent's profile. Order matters (spike S1): the follow must exist before anything is
 * posted for the agent, and the profile must have written once for `@agent` mentions to resolve.
 */
export async function prepareAgent(team: Board, agent: string): Promise<AgentProfile> {
  const channels = channelsOf(agent)
  const handle = team.as(agent)
  // With board.private, `<agent>` was made private before this (access.ts): these are made under its lock.
  for (const c of [channels.chat, channels.events, channels.runs]) await team.createChannel(c)
  // Follow only what should wake the agent: not `<agent>/runs`, where the daemon keeps its records.
  // (Phase 1 builds followed the whole `<agent>/` subtree; drop that follow.)
  await handle.inbox.unfollow({ channel: `${agent}/` })
  for (const c of [channels.chat, channels.events]) await handle.inbox.follow({ channel: c })
  // One boot record ever (idempotent id): enough for mentions to resolve, no noise per restart.
  const boot = await handle.post(channels.runs, { text: `agentd: ${agent} is on this board`, id: 'agentd-boot', noSync: true })
  // The model's handle: its own chat and events channels only. Not `<agent>/runs`, so it can't
  // edit or delete the daemon's run records (which are the agent profile's own messages).
  const toolHandle = team.as(agent, { can: toolCan(agent) })
  return { agent, handle, toolHandle, channels, actor: boot.by.actor }
}
