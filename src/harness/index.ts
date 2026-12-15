// Harness drivers by id. Only Claude Code (through the claude-agent-acp adapter) for now.
import type { HarnessConfig, HarnessId } from '../config/index.ts'
import type { Logger } from '../log.ts'
import { AcpDriver } from './acp.ts'
import type { HarnessDriver } from './types.ts'

export interface DriverOptions {
  /** Where the harness's stderr is kept. */
  logFile?: string
  /** The daemon's environment before stripping (tests). */
  env?: NodeJS.ProcessEnv
}

/**
 * Claude Code over ACP. `command`/`args` start the adapter; by default the claude-agent-acp
 * installed with agentd. The adapter loads the user's and the project's (the agent home's)
 * settings, hooks, plugins, skills, MCP servers and CLAUDE.md itself, unless `settingSources`
 * narrows which settings files it reads.
 */
export function claudeCodeDriver(config: HarnessConfig, log: Logger, options: DriverOptions = {}): HarnessDriver {
  return new AcpDriver({
    id: 'claude-code',
    contextFile: 'CLAUDE.md',
    command: config.command,
    args: config.args,
    log,
    extraEnv: config.env,
    ...(config.settingSources ? { sessionMeta: { claudeCode: { options: { settingSources: config.settingSources } } } } : {}),
    ...(options.logFile ? { logFile: options.logFile } : {}),
    ...(options.env ? { env: options.env } : {}),
  })
}

export function createDriver(id: HarnessId, config: HarnessConfig, log: Logger, options: DriverOptions = {}): HarnessDriver {
  switch (id) {
    case 'claude-code':
      return claudeCodeDriver(config, log.child({ harness: id }), options)
  }
}

export type { HarnessDriver, HarnessSession, OpenRequest } from './types.ts'
