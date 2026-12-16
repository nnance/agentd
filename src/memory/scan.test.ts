import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { scanMemory, secretContent, secretFileName } from './scan.ts'

const dirs: string[] = []
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'agentd-mem-scan-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('scanMemory', () => {
  it('a missing folder: nothing, and says so', async () => {
    expect(await scanMemory(join(temp(), 'nope'))).toEqual({ exists: false, files: [], skipped: [] })
  })

  it('text files, in path order, with hash, size and mtime; subfolders as relative paths', async () => {
    const d = temp()
    writeFileSync(join(d, 'MEMORY.md'), '- [prefs](prefs.md)\n')
    mkdirSync(join(d, 'topics'))
    writeFileSync(join(d, 'topics', 'build.md'), 'npm test\n')
    const r = await scanMemory(d)
    expect(r.files.map((f) => [f.path, f.bytes])).toEqual([
      ['MEMORY.md', 20],
      ['topics/build.md', 9],
    ])
    expect(r.files[0]!.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(r.files[0]!.mtime).toMatch(/^\d{4}-/)
    expect(r.skipped).toEqual([])
  })

  it('never follows links, skips binary, and keeps to the limits', async () => {
    const d = temp()
    const outside = temp()
    writeFileSync(join(outside, 'secret.md'), 'outside')
    symlinkSync(join(outside, 'secret.md'), join(d, 'link.md'))
    symlinkSync(outside, join(d, 'linkdir'))
    writeFileSync(join(d, 'bin.dat'), Buffer.from([1, 0, 2]))
    writeFileSync(join(d, 'big.md'), 'x'.repeat(2000))
    for (const n of ['a.md', 'b.md', 'c.md', 'd.md']) writeFileSync(join(d, n), n)
    const r = await scanMemory(d, { maxFiles: 3, maxFileBytes: 1000, maxTotalBytes: 10_000, maxDepth: 2 })
    expect(r.files.map((f) => f.path)).toEqual(['a.md', 'b.md', 'c.md'])
    expect(r.skipped).toEqual([
      { path: 'big.md', reason: 'too large (2000 bytes)' },
      { path: 'bin.dat', reason: 'not text' },
      { path: 'd.md', reason: 'too many files' },
      { path: 'link.md', reason: 'link (not followed)' },
      { path: 'linkdir', reason: 'link (not followed)' },
    ])
  })

  it('skips secret-looking files by name and by content, saying why but not what', async () => {
    const d = temp()
    writeFileSync(join(d, '.env'), 'X=1')
    writeFileSync(join(d, 'deploy.pem'), 'x')
    writeFileSync(join(d, 'notes.md'), 'the key is -----BEGIN OPENSSH PRIVATE KEY-----\nabc')
    writeFileSync(join(d, 'tokens.md'), `use ghp_${'a'.repeat(36)} for the API`)
    writeFileSync(join(d, 'ok.md'), 'a token is a thing; TOKEN=short')
    const r = await scanMemory(d)
    expect(r.files.map((f) => f.path)).toEqual(['ok.md'])
    expect(r.skipped).toEqual([
      { path: '.env', reason: 'secret-like name (.env)' },
      { path: 'deploy.pem', reason: 'secret-like name (key file)' },
      { path: 'notes.md', reason: 'private key' },
      { path: 'tokens.md', reason: 'GitHub token' },
    ])
  })

  it('secret patterns', () => {
    expect(secretFileName('config/.env.local')).toBeDefined()
    expect(secretFileName('id_ed25519')).toBeDefined()
    expect(secretFileName('MEMORY.md')).toBeUndefined()
    expect(secretContent(`sk-ant-api03-${'x'.repeat(40)}`)).toBe('API key (Anthropic)')
    expect(secretContent('AKIAABCDEFGHIJKLMNOP')).toBe('AWS access key')
    expect(secretContent(`xoxb-${'1'.repeat(20)}`)).toBe('Slack token')
    expect(secretContent('BOARD_TOKEN=abcdefghijklmnop1234')).toBe('secret assignment')
    expect(secretContent('Prefers short answers; uses pnpm.')).toBeUndefined()
  })
})
