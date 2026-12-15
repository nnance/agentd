// Guard: a schema version's definition never changes. A board keeps every version it was given
// (a hosted board, team-wide and for good) and refuses the same version with another definition,
// so `agentd start` would fail on every board the old definition reached. To change a schema, add
// a new version to its history and its fingerprint here; never edit or drop an old one.
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CURRENT_SCHEMAS, SCHEMA_HISTORY } from './gateway.ts'

const FINGERPRINTS: Record<string, string> = {
  'agentd-run@1': 'a56dc338e3101a80859a329361fcf607420fed94ebbb85be57253b1f8f5f1cc8',
  'agentd-run@2': 'f99ce2fe93321645265832eff38036868d51688a9500c0cab148c36f9b1cd9c8',
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical)
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]))
  return v
}

const fingerprint = (d: unknown) => createHash('sha256').update(JSON.stringify(canonical(d))).digest('hex')

describe('schema versions', () => {
  const all = Object.values(SCHEMA_HISTORY).flatMap((h) => [...h])

  it('every version keeps the definition it was first registered with', () => {
    const actual = Object.fromEntries(all.map((d) => [`${d.name}@${d.version}`, fingerprint(d)]))
    // A mismatch: a definition changed under its version. Put it back, and add a new version.
    // A missing key: a new version; add its fingerprint (and keep the old ones).
    expect(actual).toEqual(FINGERPRINTS)
  })

  it('versions of a schema count up by one, under one name', () => {
    for (const [name, history] of Object.entries(SCHEMA_HISTORY)) {
      expect(history.map((d) => d.name)).toEqual(history.map(() => name))
      expect(history.map((d) => d.version)).toEqual(history.map((_, i) => i + 1))
    }
  })

  it('what agentd registers is the latest version of each schema, as kept in its history', () => {
    for (const d of CURRENT_SCHEMAS) {
      const history = SCHEMA_HISTORY[d.name as keyof typeof SCHEMA_HISTORY]
      expect(history?.at(-1)).toBe(d)
    }
  })
})
