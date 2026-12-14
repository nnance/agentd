// The harness boundary: a driver opens sessions in some coding-agent harness (over ACP).
import type { McpServer, RequestPermissionRequest, RequestPermissionResponse, SessionUpdate, StopReason } from '@agentclientprotocol/sdk'

export type McpServerConfig = McpServer
export type PermissionRequest = RequestPermissionRequest
export type PermissionDecision = RequestPermissionResponse
export type { SessionUpdate, StopReason }

export interface OpenRequest {
  /** A session to continue: resumed if the harness can, else loaded, else a new one is opened. */
  sessionId?: string
  cwd: string
  systemPrompt: string
  mcpServers: McpServerConfig[]
  model?: string
  /** Aborting gives up opening: the harness process is killed. */
  signal?: AbortSignal
  onUpdate(u: SessionUpdate): void
  onPermission(r: PermissionRequest): Promise<PermissionDecision>
}

export interface HarnessSession {
  sessionId: string
  /** True when `sessionId` was the one asked for (resumed or loaded). */
  resumed: boolean
  prompt(text: string): Promise<{ stopReason: StopReason }>
  /** Asks the harness to stop the current turn; `prompt` then resolves with `cancelled`. */
  cancel(): Promise<void>
  /** Ends the session's process. Safe to call more than once. */
  close(): Promise<void>
}

export interface HarnessDriver {
  id: string
  contextFile: 'CLAUDE.md' | 'AGENTS.md'
  checkLogin(): Promise<'ok' | 'login_required' | 'unknown'>
  open(req: OpenRequest): Promise<HarnessSession>
}

/** The prototype's permission policy: allow everything, once. (FU5: revisit permission modes.) */
export function allowAll(r: PermissionRequest): PermissionDecision {
  const allow = r.options.find((o) => o.kind === 'allow_once') ?? r.options.find((o) => o.kind === 'allow_always')
  return { outcome: allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } }
}
