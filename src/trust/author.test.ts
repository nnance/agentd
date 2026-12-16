// The verification matrix: who wrote a message, by the board's own fields, and whom each policy trusts.
import { describe, expect, it } from 'vitest'
import type { MessageView } from '@vercel/board'
import { BOARD_MIRROR_PRINCIPAL, classify, isTrusted, principalOf, type TrustContext } from './author.ts'
import { addresses } from './gate.ts'

const OWNER = 'vercel:user:u_owner'
const BOB = 'vercel:user:u_bob'
const ctx: TrustContext = { agentActor: `${OWNER}+assistant`, owner: OWNER, daemonPrincipal: OWNER, boardKind: 'hosted' }

type M = Pick<MessageView, 'by' | 'author'>
const msg = (actor: string, author: Partial<NonNullable<MessageView['author']>> | null): M => {
  const i = actor.indexOf('+')
  const principal = i < 0 ? actor : actor.slice(0, i)
  const profile = i < 0 ? null : actor.slice(i + 1)
  return { by: { actor, principal, profile }, author: author === null ? null : ({ handle: 'h', name: 'n', avatar: null, kind: 'person', ...author } as NonNullable<MessageView['author']>) }
}
const mirror = (user: string, person?: string): M =>
  msg(`${BOARD_MIRROR_PRINCIPAL}+slack-T0ACME:user:${user}`, { kind: 'external', platform: 'slack', handle: `slack/${user}`, verified: true, via: { name: 'board-sync', environment: 'production' }, ...(person ? { person } : {}) })

// [case, message, expected class, trusted under owner / team / anyone]
const matrix: [string, M, string, [boolean, boolean, boolean]][] = [
  ['owner, directly on the board', msg(OWNER, { kind: 'person' }), 'owner', [true, true, true]],
  ['owner from Slack, account linked', mirror('U1', OWNER), 'owner', [true, true, true]],
  ['Slack user, not linked', mirror('U2'), 'unverified', [false, false, true]],
  ['team member, directly', msg(BOB, { kind: 'person' }), 'teammate', [false, true, true]],
  ['team member from Slack, linked', mirror('U3', BOB), 'teammate', [false, true, true]],
  ['another profile of the owner (an agent, a clock)', msg(`${OWNER}+clock`, { kind: 'agent' }), 'event', [true, true, true]],
  ['a project deployment', msg('vercel:project:prj_1:production', { kind: 'deployment' }), 'unverified', [false, false, true]],
  ['another person\'s agent profile', msg(`${BOB}+fx`, { kind: 'agent' }), 'unverified', [false, false, true]],
  // Spoofs: author fields a writer chose, under a principal that is not Board's mirror.
  ['spoof: a deployment-run sync imports a Slack user claiming the owner', msg('vercel:project:prj_1:production+slack:user:U9', { kind: 'external', platform: 'slack', person: OWNER }), 'unverified', [false, false, true]],
  ['spoof: a teammate\'s own sync imports a user claiming the owner', msg(`${BOB}+slack:user:U9`, { kind: 'external', platform: 'slack', person: OWNER }), 'unverified', [false, false, true]],
  ['spoof: the owner\'s own credential imports a platform user', msg(`${OWNER}+slack:user:U9`, { kind: 'external', platform: 'slack', person: OWNER }), 'unverified', [false, false, true]],
  ['spoof: a preview deployment of the sync project', msg('vercel:project:board-sync:preview+slack-T0ACME:user:U1', { kind: 'external', platform: 'slack', person: OWNER }), 'unverified', [false, false, true]],
  ['spoof: a deployment with person on its author and no profile', msg('vercel:project:prj_1:production', { kind: 'deployment', person: OWNER }), 'unverified', [false, false, true]],
  ['spoof: a team member named and handled like the owner', msg(BOB, { kind: 'person', name: 'Owner', handle: 'owner' }), 'teammate', [false, true, true]],
  ['a profile with no actor view', msg(`${BOB}+x`, null), 'unverified', [false, false, true]],
  ['Board\'s mirror, but the board has not verified the author', { ...mirror('U5', OWNER), author: { ...mirror('U5', OWNER).author!, verified: undefined } } as M, 'unverified', [false, false, true]],
]

describe('author verification', () => {
  it.each(matrix)('%s', (_, m, cls, [owner, team, anyone]) => {
    const a = classify(m, ctx)
    expect(a.class).toBe(cls)
    expect([isTrusted(a, { respondTo: 'owner', allow: [] }), isTrusted(a, { respondTo: 'team', allow: [] }), isTrusted(a, { respondTo: 'anyone', allow: [] })]).toEqual([owner, team, anyone])
  })

  it('the Vercel app\'s mirror announcement (a Slack bot, as seen on the owner\'s board) is a bot: never trusted, no notice', () => {
    const announcement: M = {
      by: { actor: `${BOARD_MIRROR_PRINCIPAL}+slack-T09ABCDEF:user:B0CSSC75EDR`, principal: BOARD_MIRROR_PRINCIPAL, profile: 'slack-T09ABCDEF:user:B0CSSC75EDR' },
      author: { kind: 'external', platform: 'slack', handle: 'slack/vercel', name: 'Vercel', avatar: null, verified: true, via: { name: 'board-sync', environment: 'production' } } as NonNullable<MessageView['author']>,
    }
    const a = classify(announcement, ctx)
    expect(a).toMatchObject({ class: 'bot', via: 'slack' })
    expect(a.unlinkedSlack).toBeUndefined()
    for (const respondTo of ['owner', 'team', 'anyone'] as const) expect(isTrusted(a, { respondTo, allow: [a.actor] })).toBe(false)
    // Even a bot carrying a person (no such import expected) is a bot.
    expect(classify({ ...announcement, author: { ...announcement.author!, person: OWNER } }, ctx).class).toBe('bot')
    expect(classify(msg(`${BOARD_MIRROR_PRINCIPAL}+slack:system`, { kind: 'external', platform: 'slack', verified: true }), ctx).class).toBe('bot')
    // Enterprise Grid people (W…) are people.
    expect(classify(msg(`${BOARD_MIRROR_PRINCIPAL}+slack-T0ACME:user:W012`, { kind: 'external', platform: 'slack', verified: true }), ctx)).toMatchObject({ class: 'unverified', unlinkedSlack: true })
  })

  it('the agent itself is self, never trusted', () => {
    const a = classify(msg(`${OWNER}+assistant`, { kind: 'agent' }), ctx)
    expect(a.class).toBe('self')
    expect(isTrusted(a, { respondTo: 'anyone', allow: [] })).toBe(false)
  })

  it('mirrored authors carry the person and the Slack source; unlinked ones are flagged', () => {
    expect(classify(mirror('U1', OWNER), ctx)).toMatchObject({ class: 'owner', person: OWNER, via: 'slack' })
    expect(classify(mirror('U3', BOB), ctx)).toMatchObject({ class: 'teammate', person: BOB, via: 'slack' })
    expect(classify(mirror('U2'), ctx)).toMatchObject({ class: 'unverified', via: 'slack', unlinkedSlack: true })
  })

  it('allow: exact person IDs, or a writer\'s exact actor ID', () => {
    const allow = [BOB, `${BOARD_MIRROR_PRINCIPAL}+slack-T0ACME:user:U2`]
    expect(isTrusted(classify(msg(BOB, { kind: 'person' }), ctx), { respondTo: 'owner', allow })).toBe(true)
    expect(isTrusted(classify(mirror('U3', BOB), ctx), { respondTo: 'owner', allow })).toBe(true)
    expect(isTrusted(classify(mirror('U2'), ctx), { respondTo: 'owner', allow })).toBe(true)
    expect(isTrusted(classify(mirror('U4'), ctx), { respondTo: 'owner', allow })).toBe(false)
    // A spoofed import naming an allowed person is still not that person.
    expect(isTrusted(classify(msg('vercel:project:prj_1:production+slack:user:U9', { kind: 'external', platform: 'slack', person: BOB }), ctx), { respondTo: 'owner', allow })).toBe(false)
  })

  it('owner.actor set to a person other than the daemon\'s: the daemon\'s own other profiles are events', () => {
    const c = { ...ctx, owner: BOB }
    expect(classify(msg(BOB, { kind: 'person' }), c).class).toBe('owner')
    expect(classify(msg(OWNER, { kind: 'person' }), c).class).toBe('event')
    expect(classify(mirror('U3', BOB), c).class).toBe('owner')
  })

  it('a local() board: actors of the same credential are events; vb serve profiles are the person\'s', () => {
    const local: TrustContext = { agentActor: 'board:client:assistant', owner: 'board:client:owner', daemonPrincipal: 'board:client', boardKind: 'dir' }
    expect(classify(msg('board:client:owner', { kind: 'deployment' }), local).class).toBe('owner')
    expect(classify(msg('board:client:colleague', { kind: 'deployment' }), local).class).toBe('event')
    expect(classify(msg('board:client', { kind: 'deployment' }), local).class).toBe('event')
    expect(classify(msg('board:client:mallory+slack:user:U1', { kind: 'external', platform: 'slack', person: 'board:client:owner' }), local).class).toBe('unverified')
    // The same shapes on a hosted board are not the daemon's.
    expect(classify(msg('board:client:colleague', { kind: 'deployment' }), { ...local, boardKind: 'hosted' }).class).toBe('unverified')
  })

  it('principalOf drops the profile', () => {
    expect(principalOf('vercel:user:u_1+fx')).toBe('vercel:user:u_1')
    expect(principalOf('vercel:user:u_1')).toBe('vercel:user:u_1')
  })
})

describe('addressing (respondWhen: mention)', () => {
  const actor = `${OWNER}+assistant`
  it.each([
    [`@[${actor}] can you look`, true],
    ['@assistant can you look', true],
    ['hey @Assistant, look', true],
    ['@nick/assistant look', true],
    ['the assistant said so', false],
    ['mail me at me@assistant.dev', false],
    ['@assistants are great', false],
    ['@[vercel:user:u_bob+assistant] not you', false],
  ])('%s → %s', (text, want) => {
    expect(addresses(text, 'assistant', actor)).toBe(want)
  })
})
