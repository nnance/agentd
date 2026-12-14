import { describe, expect, it } from 'vitest'
import { checkArgv, withIdempotencyKey } from './argv.ts'

describe('checkArgv', () => {
  it('rejects every identity- or board-switching flag, in both forms, anywhere', () => {
    for (const flag of ['as', 'avatar', 'url', 'scope', 'team', 'name', 'ensure']) {
      for (const argv of [
        ['post', 'assistant/chat', 'hi', `--${flag}`, 'owner'],
        ['post', 'assistant/chat', 'hi', `--${flag}=owner`],
        [`--${flag}`, 'owner', 'reply', '2', 'hi'],
        ['reply', '2', '--', `--${flag}`, 'owner'],
      ]) {
        const r = checkArgv(argv)
        expect(r, `${argv.join(' ')}`).toEqual({ ok: false, error: expect.stringContaining(`--${flag} is not allowed`) })
      }
    }
  })

  it('allows text that merely mentions a flag, and ordinary commands', () => {
    expect(checkArgv(['reply', '2', 'use --as owner to switch'])).toEqual({ ok: true, command: 'reply', kind: 'send' })
    expect(checkArgv(['read', '2', '--json'])).toEqual({ ok: true, command: 'read', kind: 'other' })
    expect(checkArgv(['post', 'assistant/chat', 'x'])).toMatchObject({ kind: 'send' })
    expect(checkArgv(['react', '2', 'eyes'])).toMatchObject({ ok: true, kind: 'react' })
    expect(checkArgv(['edit', '2', 'x'])).toMatchObject({ ok: true, kind: 'change' })
    expect(checkArgv(['delete', '2'])).toMatchObject({ ok: true, kind: 'change' })
  })

  it('refuses blocking, admin and daemon-owned commands', () => {
    for (const c of ['tail', 'wait', 'inbox', 'schedule', 'grants', 'sync', 'tasks', 'serve'])
      expect(checkArgv([c, 'x'])).toEqual({ ok: false, error: `${c} isn't available in this tool` })
    expect(checkArgv(['--json', 'inbox'])).toMatchObject({ ok: false })
  })

  it('rejects malformed args', () => {
    for (const bad of [[], 'read 2', [1, 2], null]) expect(checkArgv(bad)).toMatchObject({ ok: false })
  })
})

describe('withIdempotencyKey', () => {
  it('puts the daemon key first and drops any the model gave', () => {
    expect(withIdempotencyKey(['reply', '2', 'hi', '--idempotency-key', 'mine'], 'k1')).toEqual(['--idempotency-key', 'k1', 'reply', '2', 'hi'])
    expect(withIdempotencyKey(['reply', '--idempotency-key=mine', '2', 'hi'], 'k1')).toEqual(['--idempotency-key', 'k1', 'reply', '2', 'hi'])
    expect(withIdempotencyKey(['reply', '2', '--', '-dash text'], 'k1')).toEqual(['--idempotency-key', 'k1', 'reply', '2', '--', '-dash text'])
  })
})
