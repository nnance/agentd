import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { board, type Board } from '@vercel/board'
import { local, type LocalBackend } from '@vercel/board/backend-local'
import { toolCan } from '../board/gateway.ts'
import { silentLogger } from '../log.ts'
import { vb } from '@vercel/board/cli'
import { BoardTool } from './board-tool.ts'

let backend: LocalBackend
let team: Board
let root: string
const AGENT = 'board:client:assistant'
const narrowed = () => team.as('assistant', { can: toolCan('assistant') })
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
  // The daemon keeps BOARD_* and VERCEL_* (it talks to the board with them); vb() on a handle must
  // not let any of them pick another board, team or profile (0.81: an in-process handle is used as
  // it is; `BOARD_PROFILE` is read only without one).
  it('board variables in the daemon\'s environment do not retarget the tool', async () => {
    const keys = ['BOARD_URL', 'BOARD_NAME', 'BOARD_PROFILE', 'VERCEL_ORG_ID'] as const
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
    Object.assign(process.env, { BOARD_URL: 'http://127.0.0.1:9/api/board', BOARD_NAME: 'elsewhere', BOARD_PROFILE: 'owner', VERCEL_ORG_ID: 'team_other' })
    try {
      const r = await tool().call(['reply', root, 'still here'])
      expect(r.isError).toBe(false)
      expect(await authors()).toEqual([AGENT])
      const read = await tool().call(['read', root])
      expect(read.isError).toBe(false)
      expect(read.text).toContain('still here')
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
  })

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

  it('counts edits and deletes against the limit, and caps reactions', async () => {
    const t = tool({ sendsPerRun: 2 })
    const id = (await t.call(['reply', root, 'one'])).text.trim()
    expect((await t.call(['edit', id, 'one, edited'])).isError).toBe(false)
    expect(await t.call(['delete', id])).toEqual({ isError: true, text: expect.stringMatching(/most allowed \(2\)/) })
    for (let i = 0; i < 20; i++) await t.call(['react', root, i % 2 ? 'eyes' : 'tada'])
    expect(t.reactions).toBe(20)
    expect((await t.call(['react', root, 'eyes'])).text).toMatch(/at most 20 reactions/)
  })

  it('refuses blocking commands without running them', async () => {
    const r = await tool().call(['wait', root])
    expect(r).toEqual({ isError: true, text: "error: wait isn't available in this tool" })
  })
})

describe('board tool: verification pass findings (fixed)', () => {
  // Was a bug (FU21): concurrent calls got the same idempotency ordinal. Calls are now serialised.
  it('concurrent sends each post their own message', async () => {
    const t = tool({ sendsPerRun: 5 })
    const [a, b] = await Promise.all([t.call(['reply', root, 'parallel one']), t.call(['reply', root, 'parallel two'])])
    expect(a.isError || b.isError).toBe(false)
    expect((await team.thread(root)).replies.map((m) => m.text)).toEqual(['parallel one', 'parallel two'])
  })

  // Was a bug (FU22): the tool's handle covered `<agent>/runs`. It now covers chat and events only.
  it('cannot edit or delete the daemon run records', async () => {
    await team.createChannel('assistant/runs')
    const record = await team.as('assistant').post('assistant/runs', { text: 'run record', noSync: true })
    expect((await tool().call(['edit', record.id, 'tampered'])).isError).toBe(true)
    expect((await tool().call(['delete', record.id])).isError).toBe(true)
  })
})

describe('board tool: text and help (code review)', () => {
  it('sends text that starts with a dash, from the text field or from args', async () => {
    const t = tool()
    expect((await t.call(['reply', root], '- one\n- two')).isError).toBe(false)
    expect((await t.call(['reply', root, '-5'])).isError).toBe(false)
    expect((await t.call(['reply', root], '--as owner')).isError).toBe(false) // text, not a flag
    expect((await team.thread(root)).replies.map((m) => m.text)).toEqual(['- one\n- two', '-5', '--as owner'])
    expect(await authors()).toEqual([AGENT, AGENT, AGENT])
    expect(t.sends).toBe(3)
  })

  it('help on a send command is not a send', async () => {
    const t = tool({ sendsPerRun: 1 })
    for (const args of [['post', '--help'], ['reply', '-h'], ['reply', root, 'x', '--help']]) {
      const r = await t.call(args)
      expect(r.isError).toBe(false)
      expect(r.text).toMatch(/^usage:/)
    }
    expect(t.sends).toBe(0)
    expect((await t.call(['reply', root], 'the one real send')).isError).toBe(false)
    expect(t.sends).toBe(1)
  })

  it('a send that times out after the board wrote it does not lend its key to the next send', async () => {
    let slow = true
    // The board writes the reply, then the call outlives the tool's timeout (as over HTTP).
    const lagging: typeof vb = async (board, argv, opts) => {
      const res = await vb(board, argv, { refuse: opts?.refuse ?? [] })
      if (!slow) return res
      await new Promise((r) => opts!.signal!.addEventListener('abort', r, { once: true }))
      return { code: 130, stdout: '', stderr: 'error: Stopped before it could post.' }
    }
    const t = new BoardTool({ board: narrowed(), runKey: 'q'.repeat(32), sendsPerRun: 5, log: silentLogger, callTimeoutMs: 150, vb: lagging })
    const first = await t.call(['reply', root], 'first')
    expect(first).toEqual({ isError: true, text: expect.stringMatching(/may or may not have been sent/) })
    slow = false
    expect((await t.call(['reply', root], 'second')).isError).toBe(false)
    expect((await team.thread(root)).replies.map((m) => m.text)).toEqual(['first', 'second'])
  })

  it('refuses text over the board\'s 10,000 characters, telling the model to split it', async () => {
    const t = tool()
    const r = await t.call(['reply', root], 'x'.repeat(10_001))
    expect(r).toMatchObject({ isError: true })
    expect(r.text).toMatch(/10001 characters; a message holds at most 10000\. Nothing was sent: split it into several replies/)
    expect(t.sends).toBe(0)
    expect((await t.call(['reply', root], 'x'.repeat(10_000))).isError).toBe(false)
    expect(await authors()).toHaveLength(1)
  })

  it('stops sending at what is left of the hour (sendsPerHour)', async () => {
    const t = new BoardTool({ board: narrowed(), runKey: 'h'.repeat(32), sendsPerRun: 5, hourlyLeft: 1, log: silentLogger })
    expect((await t.call(['reply', root], 'one')).isError).toBe(false)
    const r = await t.call(['reply', root], 'two')
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/sendsPerHour/)
    expect(await authors()).toHaveLength(1)
  })
})

