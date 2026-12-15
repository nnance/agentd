import { describe, expect, it } from 'vitest'
import { BoardError, HttpError, type Board, type GrantView } from '@vercel/board'
import { parseConfig } from '../config/index.ts'
import { accessError, accessProblem, BoardAccessError, boardCli, checkOwner, credentialSource, ensurePrivate, isCursorGone, retryDelayMs, type BoardIdentity } from './access.ts'

const base = {
  owner: { actor: 'o', timezone: 'UTC' },
  defaults: { limits: { runMinutes: 1, sendsPerRun: 1 } },
  agents: { assistant: { instructions: 'x' } },
  harnesses: { 'claude-code': { command: 'x' } },
}
const hosted = parseConfig({ ...base, board: { name: 'agents' } }).board
const HOSTED_CLI = boardCli(hosted)
const hostedWithTeam = parseConfig({ ...base, board: { name: 'agents', team: 'acme' } }).board

describe('board errors', () => {
  it('auth: not logged in (the SDK, 0.81) and any 401', () => {
    expect(accessProblem(new HttpError(401, 'not_logged_in', "You're not logged in to Vercel.", { hint: 'Run vercel login.', origin: 'handle' }))).toBe('auth')
    expect(accessProblem(new BoardError('invalid_token', 'bad', 401))).toBe('auth')
    expect(accessProblem(new BoardError('something_new', 'x', 401))).toBe('auth')
  })

  it('where: no team, no board, forbidden, 404', () => {
    expect(accessProblem(new HttpError(502, 'no_team', 'x', { origin: 'handle' }))).toBe('where')
    expect(accessProblem(new BoardError('no_board', 'x', 404))).toBe('where')
    expect(accessProblem(new BoardError('whatever', 'x', 403))).toBe('where')
    expect(accessProblem(new Error('socket hang up'))).toBeUndefined()
    expect(accessProblem(new BoardError('rate_limited', 'slow down', 429))).toBeUndefined()
  })

  it('the startup error names the fix: vercel login or BOARD_TOKEN, and where the team comes from', () => {
    const e = accessError(new HttpError(401, 'not_logged_in', "You're not logged in to Vercel.", { hint: 'Run vercel login.', origin: 'handle' }), hosted, '/Users/me/agentd')!
    expect(e.message).toMatch(/can't sign in to the hosted board: You're not logged in to Vercel\. \(not_logged_in\) Run vercel login\./)
    expect(e.fix).toMatch(/vercel login/)
    expect(e.fix).toMatch(/BOARD_TOKEN/)
    expect(e.fix).toMatch(/board\.team in the config, else VERCEL_ORG_ID .* \.vercel\/project\.json .*\(\/Users\/me\/agentd\), else your login's default team/)
    const w = accessError(new BoardError('forbidden', 'no', 403), hostedWithTeam)!
    expect(w.message).toMatch(/can't use board "agents"/)
    expect(w.fix).toMatch(/Set board\.team/)
    expect(accessError(new Error('ECONNRESET'), hosted)).toBeUndefined()
  })

  it('a 429 waits at least its Retry-After; other errors keep the backoff', () => {
    expect(retryDelayMs(new BoardError('rate_limited', 'x', 429, { retryAfter: 30 }), 1000)).toBe(30_000)
    expect(retryDelayMs(new BoardError('rate_limited', 'x', 429, { retryAfter: 1 }), 8000)).toBe(8000)
    expect(retryDelayMs(new BoardError('rate_limited', 'x', 429), 1000)).toBe(1000)
    expect(retryDelayMs(new Error('x'), 2000)).toBe(2000)
  })

  it('cursor_expired and invalid_cursor mean list again', () => {
    expect(isCursorGone(new BoardError('cursor_expired', 'x', 410))).toBe(true)
    expect(isCursorGone(new BoardError('invalid_cursor', 'x', 400))).toBe(true)
    expect(isCursorGone(new BoardError('not_found', 'x', 404))).toBe(false)
  })

  it('names the credential source without reading it', () => {
    expect(credentialSource({})).toBe('vercel login')
    expect(credentialSource({ BOARD_TOKEN: 'secret' })).toBe('BOARD_TOKEN')
    expect(credentialSource({ VERCEL_AUTH_TOKEN: 'secret' })).toBe('VERCEL_AUTH_TOKEN')
    expect(credentialSource({ VERCEL_OIDC_TOKEN: 'secret', BOARD_TOKEN: 'b' })).toMatch(/deployment/)
    expect(credentialSource({ BOARD_TOKEN: 'secret' })).not.toContain('secret')
  })
})

const me: BoardIdentity = { actor: 'vercel:user:u1', principal: 'vercel:user:u1', kind: 'person', url: undefined, team: 'team_1', name: 'agents' }
const g = (id: string, principals: GrantView['principals'], can: GrantView['can']): GrantView => ({ id, principals, can, capped: false, by: null, at: null })
const START = [g('g1', [{ kind: 'all-users' }], { '*': 'all' }), g('g2', [{ kind: 'all-projects', environments: ['production'] }], { '*': ['read'] })]

function fakeTeam(o: { grants?: GrantView[] | Error; channels?: string[]; create?: Error }) {
  const calls: string[] = []
  const team = {
    grants: async () => {
      calls.push('grants')
      if (o.grants instanceof Error) throw o.grants
      return o.grants ?? START
    },
    channels: async (q: { prefix: string }) => {
      calls.push(`channels ${q.prefix}`)
      return { next: null, cursor: '0', channels: (o.channels ?? []).filter((p) => p.startsWith(q.prefix)).map((path) => ({ path })) }
    },
    createChannel: async (path: string, opts: { private?: boolean }) => {
      calls.push(`create ${path} ${JSON.stringify(opts)}`)
      if (o.create) throw o.create
      return { channel: { path }, created: true, grants: [g('g4', [], {}), g('g5', [], {})] }
    },
  }
  return { team: team as unknown as Board, calls }
}

/** The refusal a call ends with: a `BoardAccessError`. */
const refusal = (p: Promise<unknown>): Promise<BoardAccessError> =>
  p.then(
    () => {
      throw new Error('expected a refusal')
    },
    (x: unknown) => {
      if (!(x instanceof BoardAccessError)) throw x
      return x
    },
  )

describe('ensurePrivate', () => {
  it('first start: makes `<agent>` private (the SDK\'s grant pair), nothing else', async () => {
    const { team, calls } = fakeTeam({})
    expect(await ensurePrivate(team, 'assistant', me, HOSTED_CLI)).toEqual({ state: 'made', grants: ['g4', 'g5'] })
    expect(calls).toEqual(['grants', 'channels assistant', 'channels assistant/', 'create assistant {"private":true}'])
  })

  it('later starts: finds the lock and writes nothing; reports grants that let others in', async () => {
    const mine = g('g4', [{ kind: 'user', userId: 'u1', email: null }], { 'assistant/': 'all' })
    const lock = g('g5', [{ kind: 'everyone' }], { 'assistant/': [] })
    const { team, calls } = fakeTeam({ grants: [...START, mine, lock], channels: ['assistant', 'assistant/chat'] })
    expect(await ensurePrivate(team, 'assistant', me, HOSTED_CLI)).toEqual({ state: 'private', lock: 'g5', alsoLetIn: [] })
    expect(calls).toEqual(['grants'])
    const shared = g('g4', [{ kind: 'user', userId: 'u1', email: null }, { kind: 'user', userId: 'u2', email: 'b@x' }], { 'assistant/': 'all' })
    const r = await ensurePrivate(fakeTeam({ grants: [...START, shared, lock] }).team, 'assistant', me, HOSTED_CLI)
    expect(r).toEqual({ state: 'private', lock: 'g5', alsoLetIn: [{ grant: 'g4', at: ['assistant/'], principals: ['user'] }] })
  })

  it('refuses channels that already exist open to the team, naming the commands to close them', async () => {
    const { team, calls } = fakeTeam({ channels: ['assistant/chat'] })
    const e = await refusal(ensurePrivate(team, 'assistant', me, HOSTED_CLI))
    expect(e.message).toMatch(/assistant\/chat is already on the board and open to everyone on the team/)
    expect(e.fix).toContain("vercel board grants create --user <your email> --can 'assistant/=all' --name agents")
    expect(e.fix).toContain("vercel board grants create --everyone --can 'assistant/=none'")
    expect(e.fix).toMatch(/visibility: .team./)
    expect(calls.some((c) => c.startsWith('create'))).toBe(false)
  })

  it('refuses a grant that reaches the path without a lock (a half-made private channel)', async () => {
    const half = g('g4', [{ kind: 'user', userId: 'u1', email: null }], { 'assistant/': 'all' })
    const e = await refusal(ensurePrivate(fakeTeam({ grants: [...START, half] }).team, 'assistant', me, boardCli(parseConfig({ ...base, board: { name: 'b', url: 'http://127.0.0.1:1/api/board' } }).board)))
    expect(e.message).toMatch(/grants g4 already reach assistant\/, but none closes it/)
    expect(e.fix).toContain('npx vb grants revoke <id>')
  })

  it('cannot list grants, or cannot close to everyone (not a team Owner): a clear error, not a crash loop', async () => {
    const e = await refusal(ensurePrivate(fakeTeam({ grants: new BoardError('forbidden', 'Listing grants takes manage at *.', 403) }).team, 'assistant', me, HOSTED_CLI))
    expect(e.name).toBe('BoardAccessError')
    expect(e.fix).toContain('vercel board channels create assistant --private --name agents')
    const c = await refusal(ensurePrivate(fakeTeam({ create: new BoardError('forbidden', 'Only team owners can close a channel to everyone.', 403) }).team, 'assistant', me, HOSTED_CLI))
    expect(c.name).toBe('BoardAccessError')
    expect(c.message).toMatch(/couldn't make assistant private: Only team owners/)
  })
})

describe('checkOwner', () => {
  const me = (principal: string): BoardIdentity => ({ actor: principal, principal, kind: 'person', url: undefined, team: undefined, name: undefined })
  const hosted = me('vercel:user:u_owner')

  it('a bare name is refused, with the signed-in person as the fix', () => {
    for (const [owner, kind, who] of [['nick', 'hosted', hosted], ['nick', 'url', me('local:user:root')], ['nick', 'dir', me('board:client')], ['local:user:root', 'hosted', hosted]] as const) {
      let err: unknown
      try {
        checkOwner(owner, who, kind)
      } catch (e) {
        err = e
      }
      expect(err).toBeInstanceOf(BoardAccessError)
      expect((err as Error).message).toContain(`owner.actor is "${owner}", which is not an actor ID on this board`)
      expect((err as BoardAccessError).fix).toContain(`Remove owner.actor from the config to default to the person agentd signs in as (${who.principal})`)
    }
  })

  it('a well-formed ID that is not the signed-in person: a warning; the same person or none: fine', () => {
    expect(checkOwner(undefined, hosted, 'hosted')).toEqual({ state: 'default' })
    expect(checkOwner('vercel:user:u_owner', hosted, 'hosted')).toEqual({ state: 'same' })
    expect(checkOwner('vercel:user:u_owner+me', hosted, 'hosted')).toEqual({ state: 'same' })
    const c = checkOwner('vercel:user:u_other', hosted, 'hosted')
    expect(c.state).toBe('different')
    expect(c.state === 'different' && c.warning).toMatch(/owner.actor \(vercel:user:u_other\) is not the person agentd signs in as \(vercel:user:u_owner\).*remove owner.actor/)
    expect(checkOwner('board:client:owner', me('board:client'), 'dir')).toEqual({ state: 'same' })
  })
})
