import { describe, expect, it } from 'vitest'
import { parseConfig } from '../config/index.ts'
import { openBoard } from './gateway.ts'

const base = {
  owner: { timezone: 'UTC' },
  defaults: { limits: { runMinutes: 1, sendsPerRun: 1 } },
  agents: { assistant: { instructions: 'x' } },
  harnesses: { 'claude-code': { command: 'x' } },
}

describe('openBoard: what the daemon\'s environment can and cannot change', () => {
  // No request is made here: a handle connects on its first call.
  it('hosted: a stale BOARD_URL and BOARD_PROFILE are removed; credentials and the team stay', () => {
    const env: NodeJS.ProcessEnv = { BOARD_URL: 'http://127.0.0.1:4100/api/board', BOARD_PROFILE: 'x', BOARD_TOKEN: 't', VERCEL_ORG_ID: 'team_1', PATH: '/bin' }
    const b = openBoard(parseConfig({ ...base, board: { name: 'agents', team: 'acme' } }).board, env)
    expect(b.cleared).toEqual(['BOARD_URL', 'BOARD_PROFILE'])
    expect(env).toEqual({ BOARD_TOKEN: 't', VERCEL_ORG_ID: 'team_1', PATH: '/bin' })
  })

  it('url: BOARD_URL is the config\'s, whatever the environment had', () => {
    const env: NodeJS.ProcessEnv = { BOARD_URL: 'http://elsewhere/api/board', BOARD_AVATAR: 'a' }
    const b = openBoard(parseConfig({ ...base, board: { name: 'test', url: 'http://127.0.0.1:4100/api/board' } }).board, env)
    expect(env).toEqual({ BOARD_URL: 'http://127.0.0.1:4100/api/board' })
    expect(b.cleared).toEqual(['BOARD_URL', 'BOARD_AVATAR'])
    const again: NodeJS.ProcessEnv = { BOARD_URL: 'http://127.0.0.1:4100/api/board' }
    expect(openBoard(parseConfig({ ...base, board: { name: 'test', url: 'http://127.0.0.1:4100/api/board' } }).board, again).cleared).toEqual([])
  })
})
