import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { board, type Board } from '@vercel/board'
import { local, type LocalBackend } from '@vercel/board/backend-local'
import { silentLogger } from '../log.ts'
import { BoardTool } from './board-tool.ts'

let backend: LocalBackend
let team: Board
let root: string
const AGENT = 'board:client:assistant'
const narrowed = () => team.as('assistant', { can: { 'assistant/': ['read', 'post', 'react'] } })
const tool = (opts: { runKey?: string; sendsPerRun?: number } = {}) =>
  new BoardTool({ board: narrowed(), runKey: opts.runKey ?? 'k'.repeat(32), sendsPerRun: opts.sendsPerRun ?? 5, log: silentLogger })

beforeEach(async () => {
  backend = local({ memory: true })
  team = board({ backend })
  root = (await team.as('owner').post('assistant/chat', 'hello')).id
})
afterEach(async () => backend.close())

const authors = async () => (await team.thread(root)).replies.map((m) => m.by.actor)

describe('board tool', () => {
  it('rejects --as and --as= and posts nothing as anyone else', async () => {
    const t = tool()
    for (const args of [
      ['reply', root, 'as owner', '--as', 'owner'],
      ['reply', root, 'as owner', '--as=owner'],
      ['--as', 'clock', 'post', 'assistant/chat', 'as clock'],
    ]) {
      const r = await t.call(args)
      expect(r.isError).toBe(true)
      expect(r.text).toMatch(/--as is not allowed/)
    }
    expect(await authors()).toEqual([])
    expect((await team.channel('assistant/chat').messages()).messages.map((m) => m.by.actor)).toEqual(['board:client:owner'])
    expect(t.sends).toBe(0)
  })

  it('sends as the agent, and a repeated run with the same key sends nothing new', async () => {
    const first = await tool().call(['reply', root, 'first run'])
    expect(first).toEqual({ text: expect.stringMatching(/^\d+\n$/), isError: false })
    const again = await tool().call(['reply', root, 'repeated run, different words'])
    expect(again.text).toBe(first.text)
    const other = await tool({ runKey: 'z'.repeat(32) }).call(['reply', root, 'another run'])
    expect(other.text).not.toBe(first.text)
    expect(await authors()).toEqual([AGENT, AGENT])
    expect((await team.thread(root)).replies[0]!.text).toBe('first run')
  })

  it('a model-supplied idempotency key cannot defeat dedupe', async () => {
    await tool().call(['reply', root, 'one', '--idempotency-key', 'a'])
    await tool().call(['reply', root, 'two', '--idempotency-key', 'b'])
    expect(await authors()).toEqual([AGENT])
  })

  it('enforces sendsPerRun and counts only successful sends', async () => {
    const t = tool({ sendsPerRun: 2 })
    expect((await t.call(['post', 'elsewhere/chat', 'outside my channels'])).isError).toBe(true)
    expect((await t.call(['reply', root, 'one'])).isError).toBe(false)
    expect((await t.call(['post', 'assistant/chat', 'two'])).isError).toBe(false)
    const third = await t.call(['reply', root, 'three'])
    expect(third).toEqual({ isError: true, text: expect.stringMatching(/most allowed \(2\)/) })
    expect(t.sends).toBe(2)
    expect((await t.call(['read', root])).isError).toBe(false) // reads are not limited
  })

  it('refuses blocking commands without running them', async () => {
    const r = await tool().call(['wait', root])
    expect(r).toEqual({ isError: true, text: "error: wait isn't available in this tool" })
  })
})

describe('board tool: known gaps (verification pass)', () => {
  // BUG: the send-limit check and the idempotency ordinal are read before `vb()` runs and the count
  // is bumped after, so concurrent calls (harnesses do issue parallel tool calls) get the same key:
  // the board returns the first message for the second, which reports success but posts nothing.
  it.fails('concurrent sends each post their own message', async () => {
    const t = tool({ sendsPerRun: 5 })
    const [a, b] = await Promise.all([t.call(['reply', root, 'parallel one']), t.call(['reply', root, 'parallel two'])])
    expect(a.isError || b.isError).toBe(false)
    expect((await team.thread(root)).replies.map((m) => m.text)).toEqual(['parallel one', 'parallel two'])
  })

  // BUG: the tool's handle may post under `<agent>/`, which includes `<agent>/runs`, where the
  // daemon's run records are the agent's own messages: the model can edit or delete them. An edited
  // `items` list makes reconcile mark a message that doesn't exist, which stops the agent's loop.
  it.fails('cannot edit or delete the daemon run records', async () => {
    await team.createChannel('assistant/runs')
    const record = await team.as('assistant').post('assistant/runs', { text: 'run record', noSync: true })
    expect((await tool().call(['edit', record.id, 'tampered'])).isError).toBe(true)
    expect((await tool().call(['delete', record.id])).isError).toBe(true)
  })
})
