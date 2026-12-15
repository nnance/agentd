import { describe, expect, it } from 'vitest'
import { checkArgv, prepareArgv, withIdempotencyKey } from './argv.ts'

describe('checkArgv', () => {
  it('rejects every identity- or board-switching flag, in both forms, anywhere before --', () => {
    for (const flag of ['as', 'avatar', 'url', 'scope', 'team', 'name', 'ensure']) {
      for (const argv of [
        ['post', 'assistant/chat', 'hi', `--${flag}`, 'owner'],
        ['post', 'assistant/chat', 'hi', `--${flag}=owner`],
        [`--${flag}`, 'owner', 'reply', '2', 'hi'],
      ]) {
        const r = checkArgv(argv)
        expect(r, `${argv.join(' ')}`).toEqual({ ok: false, error: expect.stringContaining(`--${flag} is not allowed`) })
      }
    }
  })

  it('after --, a flag is only text (vb reads no options there)', () => {
    expect(checkArgv(['reply', '2', '--', '--as owner'])).toEqual({ ok: true, command: 'reply', kind: 'send' })
  })

  it('a help flag makes a send command a plain call (it sends nothing)', () => {
    for (const argv of [['post', '--help'], ['reply', '-h'], ['edit', '2', 'x', '--help']]) expect(checkArgv(argv)).toMatchObject({ ok: true, kind: 'other' })
    expect(checkArgv(['reply', '2', '--', '--help'])).toMatchObject({ kind: 'send' })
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
    expect(withIdempotencyKey(['reply', '2', '--', '--idempotency-key'], 'k1')).toEqual(['--idempotency-key', 'k1', 'reply', '2', '--', '--idempotency-key'])
  })
})

describe('prepareArgv', () => {
  it('puts text after --, whatever it starts with', () => {
    expect(prepareArgv(['reply', '2'], '- one\n- two')).toMatchObject({ ok: true, kind: 'send', argv: ['reply', '2', '--', '- one\n- two'] })
    expect(prepareArgv(['post', 'a/chat', '--label', 'k=v'], '--as owner')).toMatchObject({ ok: true, argv: ['post', 'a/chat', '--label', 'k=v', '--', '--as owner'] })
    expect(prepareArgv(['edit', '9'], '-5')).toMatchObject({ ok: true, kind: 'change', argv: ['edit', '9', '--', '-5'] })
  })

  it('moves dash-leading text given in args behind --, and leaves options alone', () => {
    expect(prepareArgv(['reply', '2', '-5'], undefined)).toMatchObject({ argv: ['reply', '2', '--', '-5'] })
    expect(prepareArgv(['post', 'a/chat', '- a\n- b', '--label', 'k=v'], undefined)).toMatchObject({ argv: ['post', 'a/chat', '--label', 'k=v', '--', '- a\n- b'] })
    expect(prepareArgv(['reply', '2', 'plain', '--after', '7'], undefined)).toMatchObject({ argv: ['reply', '2', 'plain', '--after', '7'] })
    expect(prepareArgv(['reply', '-h'], undefined)).toMatchObject({ kind: 'other', argv: ['reply', '-h'] })
    expect(prepareArgv(['reply', '2', '--', '-x'], undefined)).toMatchObject({ argv: ['reply', '2', '--', '-x'] })
    expect(prepareArgv(['read', '2', '--json'], undefined)).toMatchObject({ argv: ['read', '2', '--json'] })
  })

  it('rejects text for other commands, text twice, and text that is not a string', () => {
    expect(prepareArgv(['read', '2'], 'x')).toMatchObject({ ok: false, error: expect.stringContaining('only for post, reply, edit') })
    expect(prepareArgv(['reply', '2', '--', 'a'], 'b')).toMatchObject({ ok: false })
    expect(prepareArgv(['reply', '2'], 5)).toMatchObject({ ok: false })
    expect(prepareArgv(['reply', '2', '--as', 'owner'], 'x')).toMatchObject({ ok: false, error: expect.stringContaining('--as is not allowed') })
  })
})
