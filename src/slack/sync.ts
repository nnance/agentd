// Board's own Slack mirror for an agent's chat: find it, make it if it's missing, and say what the
// owner still has to do (accept it in Slack). @vercel/board 0.81 (`dist/client-BM5Hjw1K.d.mts`
// 320–335): `syncs({ channel })` lists the board's Board-run syncs, `createSync({ channel, source:
// 'slack', slack: { app: 'slack/vercel', channel: '#name', workspace? } })` asks for one, which
// stays `pending` until someone in the Slack channel accepts it. Only Vercel's board runs them
// (others answer `no_managed_sync`). `ManagedSyncView` (routes 2292): `{ id, channel, source,
// slack?: { app, workspace, channel (an ID), name? }, state: 'pending' | 'active' | 'paused', reason? }`.
import type { ManagedSyncView } from '@vercel/board'
import { boardErrorInfo } from '../board/access.ts'
import type { SlackConfig } from '../config/index.ts'
import { errorText, type Logger } from '../log.ts'
import { isMemoryChannel } from '../memory/recorder.ts'

/** The calls this module makes, so tests can stand in for Vercel's board. */
export interface SyncApi {
  /** Without a channel: every Board-run sync on the board. */
  syncs(query?: { channel?: string }): Promise<ManagedSyncView[]>
  createSync(input: { channel: string; source: 'slack'; slack: { app: string; channel: string; workspace?: string } }): Promise<ManagedSyncView>
}

/** The Vercel app for Slack, as Board names it (docs: `slack/vercel`). */
export const SLACK_APP = 'slack/vercel'

export type SyncState =
  | { state: 'active'; id: string }
  | { state: 'pending'; id: string; accept: string }
  | { state: 'paused'; id: string; reason: string | undefined }
  /** No sync, and agentd could not make one: the owner runs `command`. */
  | { state: 'missing'; command: string; error: string }
  /** The board channel is mirrored with another Slack channel: the owner decides. */
  | { state: 'elsewhere'; id: string; slackChannel: string; command: string }
  /** No sync, and agentd did not try to make one (`doctor`). */
  | { state: 'none'; command: string }
  /**
   * The Slack channel already mirrors another board channel (a Slack channel is mirrored once,
   * `slack_channel_mirrored`): say which, and how to free it. agentd never removes a sync itself.
   */
  | { state: 'taken'; id: string | undefined; boardChannel: string | undefined; fix: string }

/** The `vercel board` command that makes the sync, for the owner to run. */
export function syncCommand(boardChannel: string, cfg: SlackConfig, board: string): string {
  return `vercel board sync ${boardChannel} ${SLACK_APP}:${cfg.channel}${cfg.workspace ? ` --workspace ${cfg.workspace}` : ''} --name ${board}`
}

/** The `vercel board` command that removes a sync (only ever printed, never run by agentd). */
export function removeCommand(id: string, board: string): string {
  return `vercel board sync remove ${id} --name ${board}`
}

/** The Slack command that accepts a pending sync (anyone in the Slack channel can run it). */
export function acceptCommand(id: string): string {
  return `/vercel board sync accept ${id}`
}

/**
 * Whether a sync is to the configured Slack channel: by ID, or by name. A view without a name
 * (`slack.name` is optional in 0.81) can't be told apart by a `#name` config: it is taken for the
 * configured channel, since a board channel normally has one Slack mirror (TRACKER FU).
 */
export function sameSlackChannel(s: ManagedSyncView, cfg: SlackConfig): boolean {
  if (s.source !== 'slack' || !s.slack) return false
  if (cfg.channel.startsWith('#')) return s.slack.name === undefined || s.slack.name.replace(/^#/, '') === cfg.channel.slice(1)
  return s.slack.channel === cfg.channel
}

/** Whether a sync is certainly to the configured Slack channel: by ID, or by a name the view has. */
function certainlySameSlackChannel(s: ManagedSyncView, cfg: SlackConfig): boolean {
  if (s.source !== 'slack' || !s.slack) return false
  if (cfg.channel.startsWith('#')) return s.slack.name !== undefined && s.slack.name.replace(/^#/, '') === cfg.channel.slice(1)
  return s.slack.channel === cfg.channel
}

/** The sync, on another board channel, that the configured Slack channel already mirrors, if the listing shows one. */
async function mirroredElsewhere(api: SyncApi, boardChannel: string, cfg: SlackConfig): Promise<ManagedSyncView | undefined> {
  try {
    return (await api.syncs()).find((s) => s.channel !== boardChannel && certainlySameSlackChannel(s, cfg))
  } catch {
    return undefined
  }
}

function taken(other: ManagedSyncView | undefined, cfg: SlackConfig, board: string): SyncState {
  return {
    state: 'taken',
    id: other?.id,
    boardChannel: other?.channel,
    fix: other
      ? `${cfg.channel} already mirrors ${other.channel} (${other.id}); a Slack channel is mirrored once. If that is an old agent's chat, remove it: \`${removeCommand(other.id, board)}\`, then restart agentd (it asks for the new mirror; accept it in Slack). agentd never removes a mirror itself.`
      : `${cfg.channel} already mirrors another channel on this board; find it with \`vercel board syncs --name ${board}\`, remove it with \`vercel board sync remove <syn_…> --name ${board}\`, then restart agentd.`,
  }
}

function stateOf(s: ManagedSyncView): SyncState {
  if (s.state === 'active') return { state: 'active', id: s.id }
  if (s.state === 'paused') return { state: 'paused', id: s.id, reason: s.reason }
  return { state: 'pending', id: s.id, accept: acceptCommand(s.id) }
}

/**
 * Where `<boardChannel>` stands with the configured Slack channel. With `create`, a missing sync
 * is asked for (it comes back pending); a failure to ask is not thrown: the state says what to run.
 */
export async function checkSync(api: SyncApi, boardChannel: string, cfg: SlackConfig, opts: { create: boolean; board: string }): Promise<SyncState> {
  // An agent's memory is the owner's only: never mirrored anywhere.
  if (isMemoryChannel(boardChannel)) throw new Error(`refusing to mirror ${boardChannel} with Slack: an agent's memory channel is never mirrored`)
  const command = syncCommand(boardChannel, cfg, opts.board)
  let existing: ManagedSyncView[]
  try {
    existing = (await api.syncs({ channel: boardChannel })).filter((s) => s.channel === boardChannel && s.source === 'slack')
  } catch (e) {
    return { state: 'missing', command, error: describe(e) }
  }
  const mine = existing.find((s) => sameSlackChannel(s, cfg))
  if (mine) return stateOf(mine)
  const other = existing[0]
  if (other) return { state: 'elsewhere', id: other.id, slackChannel: other.slack?.name ?? other.slack?.channel ?? '?', command }
  // The Slack channel may already mirror another board channel (an agent renamed, say).
  const elsewhere = await mirroredElsewhere(api, boardChannel, cfg)
  if (elsewhere) return taken(elsewhere, cfg, opts.board)
  if (!opts.create) return { state: 'none', command }
  try {
    const made = await api.createSync({ channel: boardChannel, source: 'slack', slack: { app: SLACK_APP, channel: cfg.channel, ...(cfg.workspace ? { workspace: cfg.workspace } : {}) } })
    return stateOf(made)
  } catch (e) {
    if (boardErrorInfo(e).code === 'slack_channel_mirrored') return taken(await mirroredElsewhere(api, boardChannel, cfg), cfg, opts.board)
    return { state: 'missing', command, error: describe(e) }
  }
}

function describe(e: unknown): string {
  const { code } = boardErrorInfo(e)
  return `${errorText(e, 300)}${code ? ` (${code})` : ''}`
}

/** Logs a sync state the way the owner needs it: what to run, where. */
export function logSync(log: Logger, agent: string, boardChannel: string, cfg: SlackConfig, s: SyncState, board: string): void {
  const base = { agent, channel: boardChannel, slack: cfg.channel }
  switch (s.state) {
    case 'active':
      log.info('Slack mirror active', { ...base, sync: s.id })
      break
    case 'pending':
      log.warn('Slack mirror waiting to be accepted: run this in the Slack channel', { ...base, sync: s.id, run: s.accept })
      break
    case 'paused':
      log.warn('Slack mirror paused', { ...base, sync: s.id, reason: s.reason ?? null, fix: `see \`vercel board syncs --name ${board}\`; stop it with /vercel board sync stop ${s.id} and start agentd again to make a new one` })
      break
    case 'elsewhere':
      log.warn('the agent\'s chat is mirrored with another Slack channel; agentd made no new mirror', { ...base, sync: s.id, mirroredWith: s.slackChannel, fix: `remove it (\`${removeCommand(s.id, board)}\`) or set slack.channel to ${s.slackChannel}` })
      break
    case 'taken':
      log.error('the Slack channel already mirrors another board channel: agentd made no mirror', { ...base, ...(s.id ? { sync: s.id } : {}), ...(s.boardChannel ? { mirrors: s.boardChannel } : {}), fix: s.fix })
      break
    case 'missing':
      log.error('could not set up the Slack mirror: make it yourself', { ...base, error: s.error, run: s.command, then: 'accept it in Slack with the command agentd logs next start' })
      break
    case 'none':
      log.warn('no Slack mirror', { ...base, run: s.command })
  }
}

/**
 * Checks again every `everyMs` until the sync is active (or stopped), logging each change, so a
 * pending sync accepted in Slack shows up in the log without a restart. Never blocks startup.
 */
export async function watchSync(api: SyncApi, boardChannel: string, cfg: SlackConfig, first: SyncState, o: { agent: string; board: string; log: Logger; everyMs: number; signal: AbortSignal }): Promise<SyncState> {
  let last = first
  while (!o.signal.aborted && last.state !== 'active') {
    await new Promise<void>((resolve) => {
      const t = setTimeout(done, o.everyMs)
      function done() {
        clearTimeout(t)
        o.signal.removeEventListener('abort', done)
        resolve()
      }
      o.signal.addEventListener('abort', done, { once: true })
    })
    if (o.signal.aborted) break
    // Make it only if it was missing or the Slack channel was taken (and is free now); never a
    // second one beside an existing one.
    const next = await checkSync(api, boardChannel, cfg, { create: last.state === 'missing' || last.state === 'taken', board: o.board })
    if (next.state !== last.state || ('id' in next && 'id' in last && next.id !== last.id)) logSync(o.log, o.agent, boardChannel, cfg, next, o.board)
    last = next
  }
  return last
}
