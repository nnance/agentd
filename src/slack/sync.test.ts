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
      return syncs.filter((s) => !q?.channel || s.channel === q.channel)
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
    const s = await checkSync(f.api, 'assistant/chat', cfg, { create: true, board: 'agents' })
    expect(f.created).toEqual([{ channel: 'assistant/chat', source: 'slack', slack: { app: 'slack/vercel', channel: '#agents' } }])
    expect(s).toEqual({ state: 'pending', id: 'syn_new1', accept: '/vercel board sync accept syn_new1' })
  })

  it('passes the workspace when the config names one', async () => {
    const f = fakeApi()
    await checkSync(f.api, 'assistant/chat', { channel: '#agents', workspace: 'acme' }, { create: true, board: 'agents' })
    expect(f.created[0]!.slack).toEqual({ app: 'slack/vercel', channel: '#agents', workspace: 'acme' })
  })

  it('an existing sync to the channel: nothing made, its state reported', async () => {
    for (const state of ['active', 'pending', 'paused'] as const) {
      const f = fakeApi([{ state, ...(state === 'paused' ? { reason: 'channel archived' } : {}) }])
      const s = await checkSync(f.api, 'assistant/chat', cfg, { create: true, board: 'agents' })
      expect(f.created).toEqual([])
      expect(s.state).toBe(state)
    }
  })

  it('matches by channel ID too, and takes a nameless view for the configured channel', async () => {
    expect((await checkSync(fakeApi([{}]).api, 'assistant/chat', { channel: 'C01' }, { create: true, board: 'agents' })).state).toBe('active')
    const nameless = fakeApi([{ slack: { app: 'slack/vercel', workspace: 'T1', channel: 'C09' } }])
    expect((await checkSync(nameless.api, 'assistant/chat', cfg, { create: true, board: 'agents' })).state).toBe('active')
    expect(nameless.created).toEqual([])
  })

  it('mirrored with another Slack channel: no second mirror, the owner decides', async () => {
    const f = fakeApi([{ slack: { app: 'slack/vercel', workspace: 'T1', channel: 'C02', name: 'elsewhere' } }])
    const s = await checkSync(f.api, 'assistant/chat', cfg, { create: true, board: 'agents' })
    expect(f.created).toEqual([])
    expect(s).toMatchObject({ state: 'elsewhere', slackChannel: 'elsewhere' })
  })

  it('cannot list or make one: the exact command to run', async () => {
    const err = Object.assign(new Error('no'), { code: 'forbidden', status: 403 })
    for (const o of [{ createFails: err }, { listFails: Object.assign(new Error('this board runs no syncs'), { code: 'no_managed_sync', status: 501 }) }]) {
      const s = await checkSync(fakeApi([], o).api, 'assistant/chat', { channel: '#agents', workspace: 'acme' }, { create: true, board: 'agents' })
      expect(s).toMatchObject({ state: 'missing', command: 'vercel board sync assistant/chat slack/vercel:#agents --workspace acme --name agents' })
    }
  })

  it('doctor mode never makes one', async () => {
    const f = fakeApi()
    expect(await checkSync(f.api, 'assistant/chat', cfg, { create: false, board: 'agents' })).toEqual({ state: 'none', command: syncCommand('assistant/chat', cfg, 'agents') })
    expect(f.created).toEqual([])
  })

  it('watches a pending mirror until it is accepted, logging each change', async () => {
    const f = fakeApi()
    const lines: Record<string, unknown>[] = []
    const log = createLogger({}, { write: (l: string) => lines.push(JSON.parse(l) as Record<string, unknown>) })
    const first = await checkSync(f.api, 'assistant/chat', cfg, { create: true, board: 'agents' })
    logSync(log, 'assistant', 'assistant/chat', cfg, first, 'agents')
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
    const end = await watchSync(api, 'assistant/chat', cfg, first, { agent: 'assistant', board: 'agents', log, everyMs: 5, signal: ac.signal })
    expect(end).toEqual({ state: 'active', id: 'syn_new1' })
    expect(lines.at(-1)).toMatchObject({ level: 'info', msg: 'Slack mirror active' })
    expect(f.created).toHaveLength(1)
  })

  it('a Slack channel that already mirrors another board channel (an agent renamed): no create, the sync named, the fix printed', async () => {
    const f = fakeApi([{ id: 'syn_old', channel: 'assistant/chat', slack: { app: 'slack/vercel', workspace: 'T1', channel: 'C0AGENTS', name: 'agents' } }])
    for (const c of [{ channel: 'C0AGENTS' }, cfg]) {
      const s = await checkSync(f.api, 'claude/chat', c, { create: true, board: 'agents' })
      expect(f.created).toEqual([])
      expect(s).toMatchObject({ state: 'taken', id: 'syn_old', boardChannel: 'assistant/chat' })
      expect(s.state === 'taken' && s.fix).toContain('`vercel board sync remove syn_old --name agents`, then restart agentd')
    }
  })

  it('slack_channel_mirrored from createSync: the same answer, even when the listing does not show the other sync', async () => {
    const err = Object.assign(new Error('That Slack channel already mirrors a channel on this board.'), { code: 'slack_channel_mirrored', status: 409 })
    const hidden = fakeApi([], { createFails: err })
    const s = await checkSync(hidden.api, 'claude/chat', { channel: 'C0AGENTS' }, { create: true, board: 'agents' })
    expect(s).toMatchObject({ state: 'taken', id: undefined })
    expect(s.state === 'taken' && s.fix).toContain('vercel board syncs --name agents')
    const lines: Record<string, unknown>[] = []
    logSync(createLogger({}, { write: (l: string) => lines.push(JSON.parse(l) as Record<string, unknown>) }), 'claude', 'claude/chat', { channel: 'C0AGENTS' }, s, 'agents')
    expect(lines[0]).toMatchObject({ level: 'error', msg: 'the Slack channel already mirrors another board channel: agentd made no mirror' })
  })

  it('a nameless sync elsewhere is not taken for the configured #name (only a certain match blocks)', async () => {
    const f = fakeApi([{ id: 'syn_x', channel: 'other/chat', slack: { app: 'slack/vercel', workspace: 'T1', channel: 'C09' } }])
    expect((await checkSync(f.api, 'assistant/chat', cfg, { create: true, board: 'agents' })).state).toBe('pending')
  })

  it('a taken channel freed by the owner: the watcher asks for the mirror without a restart', async () => {
    const f = fakeApi([{ id: 'syn_old', channel: 'assistant/chat', slack: { app: 'slack/vercel', workspace: 'T1', channel: 'C0AGENTS', name: 'agents' } }])
    const first = await checkSync(f.api, 'claude/chat', cfg, { create: true, board: 'agents' })
    expect(first.state).toBe('taken')
    f.syncs.splice(0)
    const ac = new AbortController()
    const api: SyncApi = { ...f.api, createSync: async (i) => { const v = await f.api.createSync(i); v.state = 'active'; return v } }
    const end = await watchSync(api, 'claude/chat', cfg, first, { agent: 'claude', board: 'agents', log: createLogger({}, { write: () => {} }), everyMs: 5, signal: ac.signal })
    expect(end.state).toBe('active')
    expect(f.created).toHaveLength(1)
  })
})

