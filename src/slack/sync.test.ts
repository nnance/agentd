// Planning Board's Slack mirror against a stand-in for Vercel's sync API.
import { describe, expect, it } from 'vitest'
import type { ManagedSyncView } from '@vercel/board'
import { createLogger } from '../log.ts'
import { acceptCommand, checkSync, logSync, syncCommand, watchSync, type SyncApi } from './sync.ts'

type Input = Parameters<SyncApi['createSync']>[0]

function fakeApi(initial: Partial<ManagedSyncView>[] = [], opts: { createFails?: unknown; listFails?: unknown } = {}) {
  const syncs: ManagedSyncView[] = initial.map((s, i) => view({ id: `syn_${i}`, ...s }))
  const created: Input[] = []
  const api: SyncApi = {
    async syncs(q) {
      if (opts.listFails) throw opts.listFails
      return syncs.filter((s) => s.channel === q.channel)
    },
    async createSync(input) {
      if (opts.createFails) throw opts.createFails
      created.push(input)
      const v = view({ id: `syn_new${created.length}`, channel: input.channel, state: 'pending', slack: { app: input.slack.app, workspace: 'T1', channel: 'C0NEW', name: input.slack.channel.slice(1) } })
      syncs.push(v)
      return v
    },
  }
  return { api, syncs, created }
}

function view(s: Partial<ManagedSyncView>): ManagedSyncView {
  return { id: 'syn_x', channel: 'assistant/chat', source: 'slack', slack: { app: 'slack/vercel', workspace: 'T1', channel: 'C01', name: 'agents' }, state: 'active', by: 'vercel:user:u_owner', createdAt: '2026-01-01T00:00:00Z', ...s } as ManagedSyncView
}

const cfg = { channel: '#agents' }

describe('Slack mirror planning', () => {
  it('no sync: asks for one, which comes back pending with the accept command', async () => {
    const f = fakeApi()
    const s = await checkSync(f.api, 'assistant/chat', cfg, { create: true })
    expect(f.created).toEqual([{ channel: 'assistant/chat', source: 'slack', slack: { app: 'slack/vercel', channel: '#agents' } }])
    expect(s).toEqual({ state: 'pending', id: 'syn_new1', accept: '/vercel board sync accept syn_new1' })
  })

  it('passes the workspace when the config names one', async () => {
    const f = fakeApi()
    await checkSync(f.api, 'assistant/chat', { channel: '#agents', workspace: 'acme' }, { create: true })
    expect(f.created[0]!.slack).toEqual({ app: 'slack/vercel', channel: '#agents', workspace: 'acme' })
  })

  it('an existing sync to the channel: nothing made, its state reported', async () => {
    for (const state of ['active', 'pending', 'paused'] as const) {
      const f = fakeApi([{ state, ...(state === 'paused' ? { reason: 'channel archived' } : {}) }])
      const s = await checkSync(f.api, 'assistant/chat', cfg, { create: true })
      expect(f.created).toEqual([])
      expect(s.state).toBe(state)
    }
  })

  it('matches by channel ID too, and takes a nameless view for the configured channel', async () => {
    expect((await checkSync(fakeApi([{}]).api, 'assistant/chat', { channel: 'C01' }, { create: true })).state).toBe('active')
    const nameless = fakeApi([{ slack: { app: 'slack/vercel', workspace: 'T1', channel: 'C09' } }])
    expect((await checkSync(nameless.api, 'assistant/chat', cfg, { create: true })).state).toBe('active')
    expect(nameless.created).toEqual([])
  })

  it('mirrored with another Slack channel: no second mirror, the owner decides', async () => {
    const f = fakeApi([{ slack: { app: 'slack/vercel', workspace: 'T1', channel: 'C02', name: 'elsewhere' } }])
    const s = await checkSync(f.api, 'assistant/chat', cfg, { create: true })
    expect(f.created).toEqual([])
    expect(s).toMatchObject({ state: 'elsewhere', slackChannel: 'elsewhere' })
  })

  it('cannot list or make one: the exact command to run', async () => {
    const err = Object.assign(new Error('no'), { code: 'forbidden', status: 403 })
    for (const o of [{ createFails: err }, { listFails: Object.assign(new Error('this board runs no syncs'), { code: 'no_managed_sync', status: 501 }) }]) {
      const s = await checkSync(fakeApi([], o).api, 'assistant/chat', { channel: '#agents', workspace: 'acme' }, { create: true })
      expect(s).toMatchObject({ state: 'missing', command: 'vercel board sync assistant/chat slack/vercel:#agents --workspace acme' })
    }
  })

  it('doctor mode never makes one', async () => {
    const f = fakeApi()
    expect(await checkSync(f.api, 'assistant/chat', cfg, { create: false })).toEqual({ state: 'none', command: syncCommand('assistant/chat', cfg) })
    expect(f.created).toEqual([])
  })

  it('watches a pending mirror until it is accepted, logging each change', async () => {
    const f = fakeApi()
    const lines: Record<string, unknown>[] = []
    const log = createLogger({}, { write: (l: string) => lines.push(JSON.parse(l) as Record<string, unknown>) })
    const first = await checkSync(f.api, 'assistant/chat', cfg, { create: true })
    logSync(log, 'assistant', 'assistant/chat', cfg, first)
    expect(lines.at(-1)).toMatchObject({ level: 'warn', run: acceptCommand('syn_new1') })
    const ac = new AbortController()
    let checks = 0
    const api: SyncApi = {
      ...f.api,
      syncs: async (q) => {
        if (++checks === 2) f.syncs[0]!.state = 'active'
        return f.api.syncs(q)
      },
    }
    const end = await watchSync(api, 'assistant/chat', cfg, first, { agent: 'assistant', log, everyMs: 5, signal: ac.signal })
    expect(end).toEqual({ state: 'active', id: 'syn_new1' })
    expect(lines.at(-1)).toMatchObject({ level: 'info', msg: 'Slack mirror active' })
    expect(f.created).toHaveLength(1)
  })
})
