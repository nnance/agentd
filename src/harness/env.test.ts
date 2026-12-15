import { describe, expect, it } from 'vitest'
import { harnessEnv, STRIPPED_ENV } from './env.ts'

describe('harnessEnv', () => {
  it('strips API keys and board credentials, keeps the rest', () => {
    const env = harnessEnv({ PATH: '/bin', HOME: '/home/x', ANTHROPIC_API_KEY: 'sk', BOARD_TOKEN: 'b', VERCEL_TOKEN: 'v', BOARD_URL: 'http://x', CLAUDE_CONFIG_DIR: '/c' })
    expect(env).toEqual({ PATH: '/bin', HOME: '/home/x', CLAUDE_CONFIG_DIR: '/c' })
    expect(STRIPPED_ENV).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'BOARD_TOKEN', 'VERCEL_TOKEN']))
  })
})

describe('harnessEnv: hosted board credentials', () => {
  it('strips every BOARD_* and VERCEL_* variable (credentials, team, board), and VERCEL itself', () => {
    const env = harnessEnv({
      PATH: '/bin',
      VERCEL: '1',
      VERCEL_AUTH_TOKEN: 'a',
      VERCEL_ORG_ID: 'team_x',
      VERCEL_PROJECT_ID: 'prj_x',
      VERCEL_AUTOMATION_BYPASS_SECRET: 's',
      BOARD_AVATAR: 'x',
      BOARD_ANYTHING: 'y',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 't',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'u',
      VERCELLIKE: 'kept',
    })
    expect(env).toEqual({ PATH: '/bin', VERCELLIKE: 'kept' })
  })

  it('the daemon keeps them: only the child env is stripped', () => {
    const daemonEnv = { PATH: '/bin', BOARD_TOKEN: 'b', VERCEL_ORG_ID: 'team_x' }
    harnessEnv(daemonEnv)
    expect(daemonEnv).toEqual({ PATH: '/bin', BOARD_TOKEN: 'b', VERCEL_ORG_ID: 'team_x' })
  })
})

describe('harnessEnv: nesting and extras', () => {
  it('strips Claude Code nesting variables, then applies the configured env on top', () => {
    const env = harnessEnv(
      { PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_SSE_PORT: '1', CLAUDE_CONFIG_DIR: '/c', CLAUDE_CODE_OAUTH_TOKEN: 't' },
      { ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_EXECUTABLE: '/x/claude' },
    )
    expect(env).toEqual({ PATH: '/bin', CLAUDE_CONFIG_DIR: '/c', CLAUDE_CODE_OAUTH_TOKEN: 't', ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_EXECUTABLE: '/x/claude' })
  })
})
