// Harness drivers by id. Only Claude Code (through the claude-agent-acp adapter) for now.
import type { HarnessConfig, HarnessId } from '../config/index.ts'
import type { Logger } from '../log.ts'
import { AcpDriver } from './acp.ts'
import type { HarnessDriver } from './types.ts'

/**
 * Claude Code over ACP. `command`/`args` start the adapter, e.g. `claude-agent-acp`, or
 * `node <path>/@agentclientprotocol/claude-agent-acp/dist/index.js`. The adapter loads
 * the user's and the project's (the agent home's) settings, skills and CLAUDE.md itself.
 */
export function claudeCodeDriver(config: HarnessConfig, log: Logger, env?: NodeJS.ProcessEnv): HarnessDriver {
  return new AcpDriver({ id: 'claude-code', contextFile: 'CLAUDE.md', command: config.command, args: config.args, log, ...(env ? { env } : {}) })
}

export function createDriver(id: HarnessId, config: HarnessConfig, log: Logger): HarnessDriver {
  switch (id) {
    case 'claude-code':
      return claudeCodeDriver(config, log.child({ harness: id }))
  }
}

export type { HarnessDriver, HarnessSession, OpenRequest } from './types.ts'
