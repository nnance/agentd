// The unlinked-Slack-user notice on a real local() board: once per author per day, a few per hour.
import { afterEach, describe, expect, it } from 'vitest'
import { board, type Board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { silentLogger } from '../log.ts'
import type { Author } from './author.ts'
import { LinkNotices, NOTICES_PER_HOUR, noticeId, noticeText } from './notice.ts'

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
})

async function setup() {
  const backend = local({ memory: true })
  close = () => backend.close()
  const team: Board = board({ backend })
  await team.createChannel('assistant/chat')
  return { team, agent: team.as('assistant'), owner: team.as('owner') }
}

const slackUser = (u: string): Author => ({ class: 'unverified', actor: `vercel:project:board-sync:production+slack-T1:user:${u}`, via: 'slack', unlinkedSlack: true, why: 'x' })

describe('link notices', () => {
  it('one per author per day, across threads and restarts; a new day gets a new one', async () => {
    const { team, agent, owner } = await setup()
    const t1 = await owner.post('assistant/chat', 'one')
    const t2 = await owner.post('assistant/chat', 'two')
    let now = new Date('2026-12-15T10:00:00Z')
    const n = new LinkNotices(agent, 'assistant', 'team', silentLogger, () => now)
    expect(await n.maybe(t1.id, slackUser('U1'))).toBe('posted')
    expect(await n.maybe(t1.id, slackUser('U1'))).toBe('already')
    // A restarted daemon (a new instance) is refused by the board: the ID is the day's.
    const restarted = new LinkNotices(agent, 'assistant', 'team', silentLogger, () => now)
    expect(await restarted.maybe(t2.id, slackUser('U1'))).toBe('already')
    expect(await restarted.maybe(t1.id, slackUser('U1'))).toBe('already')
    const replies = (await team.thread(t1.id)).replies
    expect(replies.map((m) => m.text)).toEqual([noticeText('team')])
    expect((await team.thread(t2.id)).replies).toEqual([])
    now = new Date('2026-12-16T10:00:00Z')
    expect(await restarted.maybe(t2.id, slackUser('U1'))).toBe('posted')
    expect(noticeId('assistant', 'a', new Date('2026-12-15T23:59:00Z'))).not.toBe(noticeId('assistant', 'a', new Date('2026-12-16T00:01:00Z')))
  })

  it(`at most ${NOTICES_PER_HOUR} an hour, whoever they are for`, async () => {
    const { agent, owner } = await setup()
    const t = await owner.post('assistant/chat', 'busy channel')
    const n = new LinkNotices(agent, 'assistant', 'owner', silentLogger)
    const results = []
    for (let i = 0; i < NOTICES_PER_HOUR + 2; i++) results.push(await n.maybe(t.id, slackUser(`U${i}`)))
    expect(results.filter((r) => r === 'posted')).toHaveLength(NOTICES_PER_HOUR)
    expect(results.slice(NOTICES_PER_HOUR)).toEqual(['rate-limited', 'rate-limited'])
  })

  it('says what to do for the agent\'s policy', () => {
    expect(noticeText('owner')).toMatch(/only act for my owner.*\/vercel login/)
    expect(noticeText('team')).toMatch(/linked members of the Vercel team.*\/vercel login/)
  })
})
