// Public API: what `agentd.config.ts` imports, and the daemon for embedding.
export { defineConfig, loadConfig, parseConfig, ConfigError } from './config/index.ts'
export type { AgentdConfig, AgentdConfigInput } from './config/index.ts'
export { Daemon } from './daemon.ts'
export type { HarnessDriver, HarnessSession, OpenRequest } from './harness/index.ts'
