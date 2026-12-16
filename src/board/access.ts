// Who the daemon is on the board, whether it can get in, and keeping each agent's channels private.
// Hosted mode (Vercel's board) is built from @vercel/board 0.81's types and source; see README,
// "Run against a hosted Vercel Board", and TRACKER S2 for what is unverified against the service.
import type { Board, GrantView, Me } from '@vercel/board'
import type { BoardConfig } from '../config/index.ts'

/** A board error's fields, from `BoardError`/`HttpError` (`code`, `status`, `hint`, `retryAfter` in seconds). */
export interface BoardErrorInfo {
  code: string | undefined
  status: number | undefined
  hint: string | undefined
  retryAfter: number | undefined
}

export function boardErrorInfo(e: unknown): BoardErrorInfo {
  const o = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  return { code: str(o.code), status: num(o.status), hint: str(o.hint), retryAfter: num(o.retryAfter) }
}

/** Codes the SDK and Vercel's API use for missing or bad credentials (0.81 source). */
const AUTH_CODES = new Set(['not_logged_in', 'login_required', 'invalid_token', 'unauthorized', 'no_token', 'token_expired'])
/** Codes for a team or board the credentials can't find or use. */
const WHERE_CODES = new Set(['no_team', 'missing_team', 'team_not_found', 'no_board', 'board_not_found', 'no_access', 'forbidden'])

export type AccessProblem = 'auth' | 'where'

/** Whether an error says the credentials are missing or bad (`auth`), or the team/board can't be used (`where`). */
export function accessProblem(e: unknown): AccessProblem | undefined {
  const { code, status } = boardErrorInfo(e)
  if ((code && AUTH_CODES.has(code)) || status === 401) return 'auth'
  if ((code && WHERE_CODES.has(code)) || status === 403 || status === 404) return 'where'
  return undefined
}

/** How long to wait before trying the board again: the backoff, or longer when a 429 said so. */
export function retryDelayMs(e: unknown, backoffMs: number): number {
  const { retryAfter, status, code } = boardErrorInfo(e)
  if (retryAfter !== undefined && (status === 429 || code === 'rate_limited' || code === 'throttled')) return Math.max(backoffMs, Math.ceil(retryAfter * 1000))
  return backoffMs
}

/** An inbox cursor the board no longer knows (hosted keeps them for a while): list again from scratch. */
export function isCursorGone(e: unknown): boolean {
  const { code } = boardErrorInfo(e)
  return code === 'cursor_expired' || code === 'invalid_cursor'
}

/** The daemon cannot use the board: startup stops, with what to do in `fix`. */
export class BoardAccessError extends Error {
  override name = 'BoardAccessError'
  readonly fix: string
  constructor(message: string, fix: string) {
    super(message)
    this.fix = fix
  }
}

/** Where the board SDK finds the team when `board.team` is not set (0.81 `team()`, in order). */
export function teamSources(cwd: string): string {
  return `board.team in the config, else VERCEL_ORG_ID in the daemon's environment, else the nearest .vercel/project.json above the daemon's working directory (${cwd}), else your login's default team`
}

/** A clear startup error for a board error, or undefined when it is not about access. */
export function accessError(e: unknown, board: BoardConfig, cwd = process.cwd()): BoardAccessError | undefined {
  const problem = accessProblem(e)
  if (!problem) return undefined
  const info = boardErrorInfo(e)
  const said = `${e instanceof Error ? e.message : String(e)}${info.code ? ` (${info.code})` : ''}${info.hint ? ` ${info.hint}` : ''}`
  if (board.kind === 'hosted') {
    if (problem === 'auth')
      return new BoardAccessError(
        `agentd can't sign in to the hosted board: ${said}`,
        `Run \`vercel login\` as the user agentd runs as (\`npm i -g vercel\` first), or set BOARD_TOKEN to a Vercel access token in agentd's environment. The team is ${teamSources(cwd)}.`,
      )
    return new BoardAccessError(
      `agentd can't use board "${board.name}" on the team it found: ${said}`,
      `Check the team: ${teamSources(cwd)}. Set board.team to the team's slug or ID (team_…) to be sure. The team needs Board enabled, and your role there must allow Board (Owner, Member or Developer).`,
    )
  }
  if (board.kind === 'url')
    return new BoardAccessError(
      `agentd can't use the board at ${board.url}: ${said}`,
      'Check that `vb serve` is running and that its token is readable (or BOARD_TOKEN is set) for the user agentd runs as.',
    )
  return undefined
}

/** Who the daemon is on the board, for the startup log. No credentials. */
export interface BoardIdentity {
  /** The actor the daemon writes as without a profile: the owner's own, on a hosted board. */
  actor: string
  principal: string
  kind: Me['kind']
  /** The board's URL, team and name, as its discovery says (Vercel's API names its team). */
  url: string | undefined
  team: string | undefined
  name: string | undefined
}

export async function identify(team: Board): Promise<BoardIdentity> {
  const me = await team.me()
  const d = await team.discovery().catch(() => undefined)
  return { actor: me.actor, principal: me.principal, kind: me.kind, url: d?.url, team: d?.team_id ?? undefined, name: d?.name }
}

/**
 * Which credential the SDK will send to Vercel's API, as its 0.81 `token()` picks one (never the
 * token itself): a deployment's OIDC token, `BOARD_TOKEN`, `VERCEL_AUTH_TOKEN`, then `vercel login`.
 */
export function credentialSource(env: NodeJS.ProcessEnv = process.env): string {
  if (env.VERCEL === '1' || env.VERCEL_OIDC_TOKEN) return 'Vercel OIDC (acts as a project deployment, not as you)'
  if (env.BOARD_TOKEN) return 'BOARD_TOKEN'
  if (env.VERCEL_AUTH_TOKEN) return 'VERCEL_AUTH_TOKEN'
  return 'vercel login'
}

/** Prints a board CLI command for the owner: `vercel board … --name <board>` on hosted, `npx vb …` on `vb serve`. */
export type Cli = (args: string) => string

export function boardCli(board: BoardConfig): Cli {
  return board.kind === 'hosted' ? (args) => `vercel board ${args} --name ${board.name}` : (args) => `npx vb ${args}`
}

/** What `ensurePrivate` found or did. */
export type PrivacyState =
  | { state: 'made'; grants: string[] }
  | { state: 'private'; lock: string; alsoLetIn: { grant: string; at: string[]; principals: string[] }[] }

/**
 * Keeps `<agent>/…` closed to everyone but the daemon's person. A private channel `<agent>` (the
 * SDK's `createChannel(path, { private: true })`, 0.81 `client.d.mts`) makes two grants: one
 * letting its creator's person in at `<agent>/`, one closing `<agent>/` to `everyone`. The chat,
 * events and runs channels made under it after that are closed too. Every profile of that person
 * (the agent's, the owner's own) gets in; other people, project deployments (`g2`) and apps
 * (`g3`) don't.
 *
 * On a later start the lock is found in the board's grants and nothing is written. A channel
 * under `<agent>/` that is already there without the lock is refused, not closed: what was
 * posted there was readable by the team, and closing it is the owner's call (the error says how).
 */
export async function ensurePrivate(team: Board, agent: string, me: BoardIdentity, cli: Cli, alternative?: string): Promise<PrivacyState> {
  const pattern = `${agent}/`
  const turnOff = alternative ?? `Or set visibility: 'team' for ${agent} in the config (or board.private: false for every agent) to run with the channels open to everyone on the team.`
  let grants: GrantView[]
  try {
    grants = await team.grants()
  } catch (e) {
    if (!accessProblem(e)) throw e
    throw new BoardAccessError(
      `agentd can't read the board's grants to keep ${pattern} private: ${e instanceof Error ? e.message : String(e)}`,
      `Listing grants takes manage at * (a team Owner, or a Member under the starting grants), and closing a channel to everyone takes a team Owner. Ask a team Owner to run \`${cli(`channels create ${agent} --private`)}\` and then \`${cli(`grants update <the grant it made> --add-user <your email>`)}\` before agentd's first start. ${turnOff}`,
    )
  }
  const reaching = grants.filter((g) => Object.keys(g.can).some((at) => at === agent || at.startsWith(pattern)))
  const lock = findLock(reaching, agent)
  const myUser = userIdOf(me.principal)
  if (lock) {
    const alsoLetIn = reaching
      .filter((g) => g !== lock && g.principals.some((p) => !(p.kind === 'user' && p.userId === myUser)))
      .map((g) => ({
        grant: g.id,
        at: Object.keys(g.can).filter((at) => at === agent || at.startsWith(pattern)),
        principals: g.principals.filter((p) => !(p.kind === 'user' && p.userId === myUser)).map((p) => p.kind),
      }))
    return { state: 'private', lock: lock.id, alsoLetIn }
  }
  const closeCmds = `\`${cli(`grants create --user <your email> --can '${pattern}=all'`)}\`, then \`${cli(`grants create --everyone --can '${pattern}=none'`)}\` (in that order: closing first locks you out too; closing to everyone takes a team Owner)`
  if (reaching.length > 0)
    throw new BoardAccessError(
      `grants ${reaching.map((g) => g.id).join(', ')} already reach ${pattern}, but none closes it to everyone, so agentd can't make ${agent}'s channels private`,
      `See them with \`${cli(`grants`)}\`. If one is left from an earlier try, revoke it (\`${cli(`grants revoke <id>`)}\`) and start again; or close ${pattern} yourself: ${closeCmds}. ${turnOff}`,
    )
  const existing = await firstChannel(team, agent)
  if (existing)
    throw new BoardAccessError(
      `${existing} is already on the board and open to everyone on the team, so agentd won't make ${agent}'s channels private by itself (what was posted there could already be read)`,
      `Close ${pattern} yourself: ${closeCmds}. ${turnOff}`,
    )
  try {
    const made = await team.createChannel(agent, { private: true })
    return { state: 'made', grants: (made.grants ?? []).map((g) => g.id) }
  } catch (e) {
    if (!accessProblem(e) && boardErrorInfo(e).code !== 'no_own_principal') throw e
    throw new BoardAccessError(
      `agentd couldn't make ${agent} private: ${e instanceof Error ? e.message : String(e)}`,
      `Closing a channel to everyone takes a team Owner, and private channels need a person's credentials (vercel login or a personal BOARD_TOKEN, not a deployment's). Ask a team Owner to run \`${cli(`channels create ${agent} --private`)}\` and add you to its grant (\`${cli(`grants update <grant> --add-user <your email>`)}\`). ${turnOff}`,
    )
  }
}

/**
 * For an agent configured `visibility: 'team'`: refuses to start if its channels are closed (the
 * lock `ensurePrivate` makes, or one made by hand). agentd never opens a private agent by itself:
 * what was posted there was meant for the owner only. A board whose grants agentd can't read
 * can't be checked: `unchecked`, and the daemon warns.
 */
export async function ensureTeamVisible(team: Board, agent: string, cli: Cli): Promise<{ state: 'open' } | { state: 'unchecked'; error: string }> {
  let grants: GrantView[]
  try {
    grants = await team.grants()
  } catch (e) {
    if (!accessProblem(e)) throw e
    return { state: 'unchecked', error: e instanceof Error ? e.message : String(e) }
  }
  const lock = findLock(grants, agent)
  if (lock)
    throw new BoardAccessError(
      `${agent}'s channels are private on the board (grant ${lock.id} closes ${agent}/ to everyone), but the config says visibility: 'team'; agentd won't open them by itself (what was posted there was for you only)`,
      `To open them to the team, revoke the lock: \`${cli(`grants revoke ${lock.id}`)}\`. Or set visibility: 'private' for ${agent}.`,
    )
  return { state: 'open' }
}

/** The grant that closes `<agent>/` to everyone, if any. */
export function findLock(grants: GrantView[], agent: string): GrantView | undefined {
  const pattern = `${agent}/`
  return grants.find((g) => g.principals.some((p) => p.kind === 'everyone') && isNone(g.can[pattern]))
}

function isNone(can: GrantView['can'][string] | undefined): boolean {
  return Array.isArray(can) && can.length === 0
}

/** `vercel:user:<id>` or `local:user:<id>` → `<id>`, as grants name a person. */
function userIdOf(principal: string): string | undefined {
  const [source, kind, ...rest] = principal.split(':')
  return (source === 'vercel' || source === 'local') && kind === 'user' && rest.length ? rest.join(':') : undefined
}

async function firstChannel(team: Board, agent: string): Promise<string | undefined> {
  for (const prefix of [agent, `${agent}/`]) {
    const page = await team.channels({ prefix, limit: 5 })
    const hit = page.channels.find((c) => c.path === agent || c.path.startsWith(`${agent}/`))
    if (hit) return hit.path
  }
  return undefined
}

/** What an actor ID starts with on each kind of board (0.81: `board:client…` on `local()`, `local:user:…` on `vb serve`, `vercel:…` on Vercel). */
const ACTOR_PREFIX: Record<BoardConfig['kind'], string> = { dir: 'board:', url: 'local:', hosted: 'vercel:' }

export type OwnerCheck = { state: 'default' | 'same' } | { state: 'different'; warning: string }

/**
 * Checks `owner.actor` against the board. Not an actor ID of this board's form (a bare name such as
 * `nick`): a `BoardAccessError`, since it would match nobody and every message would be refused.
 * Well-formed but not the daemon's own person on a hosted or `vb serve` board: a warning (a daemon
 * running under a service identity for someone else is legitimate, but usually it is a mistake).
 */
export function checkOwner(owner: string | undefined, me: BoardIdentity, kind: BoardConfig['kind']): OwnerCheck {
  if (owner === undefined) return { state: 'default' }
  const prefix = ACTOR_PREFIX[kind]
  if (!owner.includes(':') || !owner.startsWith(prefix))
    throw new BoardAccessError(
      `owner.actor is "${owner}", which is not an actor ID on this board (they look like ${me.principal}); agentd compares it exactly, so no message would be taken for the owner's`,
      `Remove owner.actor from the config to default to the person agentd signs in as (${me.principal}), or set the full actor ID (for you: ${me.principal}).`,
    )
  const principal = owner.includes('+') ? owner.slice(0, owner.indexOf('+')) : owner
  if (kind === 'dir' || principal === me.principal) return { state: 'same' }
  return {
    state: 'different',
    warning: `owner.actor (${owner}) is not the person agentd signs in as (${me.principal}): only ${owner}'s messages count as the owner's. If you are the owner, remove owner.actor.`,
  }
}
