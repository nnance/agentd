import { describe, expect, it } from 'vitest'
import { harnessEnv, STRIPPED_ENV } from './env.ts'

describe('harnessEnv', () => {
  it('strips API keys and board credentials, keeps the rest', () => {
    const env = harnessEnv({ PATH: '/bin', HOME: '/home/x', ANTHROPIC_API_KEY: 'sk', BOARD_TOKEN: 'b', VERCEL_TOKEN: 'v', BOARD_URL: 'http://x', CLAUDE_CONFIG_DIR: '/c' })
    expect(env).toEqual({ PATH: '/bin', HOME: '/home/x', CLAUDE_CONFIG_DIR: '/c' })
    expect(STRIPPED_ENV).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'BOARD_TOKEN', 'VERCEL_TOKEN']))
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
