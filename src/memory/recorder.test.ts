import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { board, type Board } from '@vercel/board'
import { local, type LocalBackend } from '@vercel/board/backend-local'
import { createLogger, silentLogger } from '../log.ts'
import { MEMORY_LABEL, MemoryRecorder, fenced, isMemoryChannel, memoryChannel, memoryId } from './recorder.ts'

const dirs: string[] = []
const backends: LocalBackend[] = []
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'agentd-mem-rec-'))
  dirs.push(d)
  return d
}
afterEach(async () => {
  for (const b of backends.splice(0)) await b.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

async function setup(o: { shared?: boolean } = {}) {
  const backend = local({ dir: join(temp(), 'board') })
  backends.push(backend)
  const team: Board = board({ backend })
  await team.createChannel(memoryChannel('assistant'))
  const mem = temp()
  const logs: Record<string, unknown>[] = []
  const log = createLogger({}, { write: (l) => logs.push(JSON.parse(l) as Record<string, unknown>) })
  let t = Date.parse('2026-12-16T10:00:00Z')
  const rec = new MemoryRecorder({ agent: 'assistant', handle: () => team.as('assistant'), dir: mem, shared: o.shared ?? false, log, now: () => t })
  const roots = async () => (await team.threads({ channel: 'assistant/memory', limit: 100 })).threads.map((th) => th.message)
  return { team, mem, rec, logs, roots, tick: (ms: number) => (t += ms) }
}

describe('MemoryRecorder', () => {
  it('one message per file (idempotent ID), edited in place on change, labelled deleted when it goes, and back when it returns', async () => {
    const { mem, rec, roots, tick, team } = await setup()
    writeFileSync(join(mem, 'MEMORY.md'), '- [prefs](prefs.md)\n')
    writeFileSync(join(mem, 'prefs.md'), 'Prefers short answers.\n')
    expect(await rec.record()).toMatchObject({ recorded: 2, posted: 2, edited: 0, deleted: 0 })
    let r = await roots()
    expect(r).toHaveLength(2)
    const prefs = r.find((m) => m.labels?.[MEMORY_LABEL.path] === 'prefs.md')!
    expect(prefs.text).toBe('agentd memory: assistant/prefs.md\n\n```\nPrefers short answers.\n```')
    expect(prefs.labels).toMatchObject({ [MEMORY_LABEL.marker]: '1', [MEMORY_LABEL.size]: '23', [MEMORY_LABEL.shared]: 'false', [MEMORY_LABEL.attached]: 'false', [MEMORY_LABEL.at]: '2026-12-16T10:00:00.000Z' })
    expect(prefs.labels?.[MEMORY_LABEL.sha256]).toMatch(/^[0-9a-f]{64}$/)
    expect((await team.as('assistant').posted(memoryId('assistant', 'prefs.md'))).id).toBe(prefs.id)

    // Nothing changed: nothing written.
    expect(await rec.record()).toMatchObject({ posted: 0, edited: 0, deleted: 0 })

    tick(60_000)
    writeFileSync(join(mem, 'prefs.md'), 'Prefers short answers. Uses pnpm.\n')
    expect(await rec.record()).toMatchObject({ posted: 0, edited: 1 })
    r = await roots()
    expect(r).toHaveLength(2)
    const edited = r.find((m) => m.id === prefs.id)!
    expect(edited.text).toContain('Uses pnpm.')
    expect(edited.revision).not.toBe(prefs.revision)
    expect(edited.labels?.[MEMORY_LABEL.at]).toBe('2026-12-16T10:01:00.000Z')

    unlinkSync(join(mem, 'prefs.md'))
    expect(await rec.record()).toMatchObject({ deleted: 1 })
    const gone = (await roots()).find((m) => m.id === prefs.id)!
    expect(gone.deleted).toBeFalsy() // board history kept: a label, not a delete
    expect(gone.labels?.[MEMORY_LABEL.deleted]).toBe('2026-12-16T10:01:00.000Z')
    expect(await rec.record()).toMatchObject({ deleted: 0 }) // labelled once

    writeFileSync(join(mem, 'prefs.md'), 'Back again.\n')
    expect(await rec.record()).toMatchObject({ edited: 1 })
    const back = (await roots()).find((m) => m.id === prefs.id)!
    expect(back.labels?.[MEMORY_LABEL.deleted]).toBeUndefined()
    expect(back.text).toContain('Back again.')
  })

  it('a missing folder deletes nothing', async () => {
    const { mem, rec, roots } = await setup()
    writeFileSync(join(mem, 'a.md'), 'a')
    await rec.record()
    rmSync(mem, { recursive: true })
    expect(await rec.record()).toMatchObject({ exists: false, deleted: 0 })
    expect((await roots())[0]!.labels?.[MEMORY_LABEL.deleted]).toBeUndefined()
  })

  it('a file past the 10,000-character limit: a short stub, the file attached to a reply per version', async () => {
    const { mem, rec, roots, team } = await setup()
    writeFileSync(join(mem, 'long.md'), 'line of notes\n'.repeat(1000))
    await rec.record()
    const [root] = await roots()
    expect(root!.text.length).toBeLessThan(400)
    expect(root!.text).toMatch(/14000 bytes .*attached to its reply/)
    expect(root!.labels?.[MEMORY_LABEL.attached]).toBe('true')
    let t = await team.thread(root!.id)
    expect(t.replies).toHaveLength(1)
    expect(t.replies[0]!.attachments.map((a) => a.name)).toEqual(['long.md'])
    const body = await (await team.download(t.replies[0]!.attachments[0]!.id)).text()
    expect(body).toBe('line of notes\n'.repeat(1000))
    writeFileSync(join(mem, 'long.md'), 'more notes\n'.repeat(1000))
    await rec.record()
    t = await team.thread(root!.id)
    expect(t.replies).toHaveLength(2)
  })

  it('shared: labelled so (a project checkout, the owner\'s own sessions use the same memory)', async () => {
    const { mem, rec, roots } = await setup({ shared: true })
    writeFileSync(join(mem, 'a.md'), 'a')
    await rec.record()
    expect((await roots())[0]!.labels?.[MEMORY_LABEL.shared]).toBe('true')
  })

  it('mentions in memory are text, not mentions (fenced, longer than any backtick run inside)', async () => {
    const { mem, rec, roots, team } = await setup()
    await team.as('owner').post('elsewhere', 'hi') // makes @owner a handle that would resolve
    writeFileSync(join(mem, 'people.md'), 'Ask @owner before deploys. ```code``` too\n')
    await rec.record()
    const [m] = await roots()
    expect(m!.text).toContain('Ask @owner before deploys.')
    expect(m!.text).not.toContain('@[')
    expect(fenced('a ```` b')).toBe('`````\na ```` b\n`````')
  })

  it('secret-looking files are not recorded: path and reason logged once, no content', async () => {
    const { mem, rec, roots, logs } = await setup()
    writeFileSync(join(mem, 'keys.md'), '-----BEGIN RSA PRIVATE KEY-----\nMIIE')
    writeFileSync(join(mem, 'ok.md'), 'fine')
    await rec.record()
    await rec.record()
    expect((await roots()).map((m) => m.labels?.[MEMORY_LABEL.path])).toEqual(['ok.md'])
    const warned = logs.filter((l) => l.msg === 'memory file not recorded')
    expect(warned).toEqual([expect.objectContaining({ path: 'keys.md', reason: 'private key' })])
    expect(JSON.stringify(logs)).not.toContain('MIIE')
  })

  it('a failed record is a warning with a backoff, never a throw', async () => {
    const mem = temp()
    writeFileSync(join(mem, 'a.md'), 'a')
    const logs: Record<string, unknown>[] = []
    let calls = 0
    const broken = { threads: async () => (calls++, Promise.reject(new Error('board down'))) } as unknown as Board
    const rec = new MemoryRecorder({ agent: 'assistant', handle: () => broken, dir: mem, shared: false, log: createLogger({}, { write: (l) => logs.push(JSON.parse(l) as Record<string, unknown>) }), retry: { initialMs: 60_000, maxMs: 60_000 } })
    rec.kick()
    await rec.idle()
    rec.kick() // within the backoff: waits
    await rec.idle()
    expect(calls).toBe(1)
    expect(logs.filter((l) => l.level === 'warn').map((l) => [l.msg, l.retryInMs])).toEqual([["could not record the agent's memory to the board; will try again", 60_000]])
    await rec.stop()
  })

  it('memory channels are recognised (never mirrored, never the model\'s)', () => {
    expect(isMemoryChannel('assistant/memory')).toBe(true)
    expect(isMemoryChannel('assistant/chat')).toBe(false)
    expect(isMemoryChannel('memory')).toBe(false)
    void silentLogger
  })
})
