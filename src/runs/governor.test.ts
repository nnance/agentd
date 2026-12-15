// sendsPerHour counts the agent's own messages from the board.
import { afterEach, describe, expect, it } from 'vitest'
import { board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { sentInLastHour } from './governor.ts'

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
})

describe('sentInLastHour', () => {
  it('counts the agent\'s messages in the given channels, not others\'', async () => {
    const backend = local({ memory: true })
    close = () => backend.close()
    const team = board({ backend })
    for (const c of ['assistant/chat', 'assistant/events', 'assistant/runs']) await team.createChannel(c)
    const agent = team.as('assistant')
    const root = await team.as('owner').post('assistant/chat', 'hi')
    await agent.reply(root.id, 'one')
    await agent.post('assistant/events', 'two')
    await agent.post('assistant/runs', 'not counted: records')
    await team.as('owner').reply(root.id, 'not counted: the owner')
    const actor = 'board:client:assistant' // what team.as('assistant') writes as on local()
    const now = Date.now()
    const r = await sentInLastHour(team, ['assistant/chat', 'assistant/events'], actor, 2, now)
    expect(r.count).toBe(2)
    // The cap's oldest send leaves the hour first: a slot frees an hour after it.
    expect(r.freeAt).toBeGreaterThan(now + 59 * 60_000)
    expect((await sentInLastHour(team, ['assistant/chat', 'assistant/events'], actor, 2, now + 61 * 60_000)).count).toBe(0)
    expect((await sentInLastHour(team, ['assistant/chat'], actor, 5, now)).freeAt).toBeUndefined()
  })
})
