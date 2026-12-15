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
  /**
   * The permission mode to put the session in after it opens. If the harness doesn't offer it,
   * the session stays in its default mode (with a warning) and `onPermission` answers instead.
   */
  permissionMode?: string
  /** Aborting gives up opening: the harness process is killed. */
  signal?: AbortSignal
  onUpdate(u: SessionUpdate): void
  /** Asked for each permission request, until the turn is cancelled; after that every request is answered `cancelled`. */
  onPermission(r: PermissionRequest): Promise<PermissionDecision>
}

export interface HarnessSession {
  sessionId: string
  /** True when `sessionId` was the one asked for (resumed or loaded). */
  resumed: boolean
  /** The permission mode in effect after opening, when the harness reports modes. */
  mode: string | undefined
  prompt(text: string): Promise<{ stopReason: StopReason }>
  /** Asks the harness to stop the current turn; `prompt` then resolves with `cancelled`. */
  cancel(): Promise<void>
  /** Ends the session (`session/close` where supported) and its process. Safe to call more than once. */
  close(): Promise<void>
}

export type LoginState = 'ok' | 'login_required' | 'unknown'

export interface HarnessDriver {
  id: string
  contextFile: 'CLAUDE.md' | 'AGENTS.md'
  /** Starts the harness without prompting it and asks for its login state. Gives up when `signal` aborts. */
  checkLogin(signal?: AbortSignal): Promise<LoginState>
  open(req: OpenRequest): Promise<HarnessSession>
}

/**
 * Plan-mode exits, best first (claude-agent-acp's option IDs). `exit-plan-default` ("Yes,
 * manually approve edits") is last: it puts the session in the mode that asks for every edit.
 */
const PREFERRED_OPTIONS = ['exit-plan-bypass', 'exit-plan-auto', 'exit-plan-accept-edits']
const LAST_RESORT_OPTIONS = new Set(['exit-plan-default'])

/**
 * The full-auto permission policy: allow everything. By option ID where the kinds are ambiguous
 * (leaving plan mode), else the first "allow once", else the first "allow always".
 */
export function allowAll(r: PermissionRequest): PermissionDecision {
  const ids = new Map(r.options.map((o) => [o.optionId, o]))
  const usual = r.options.filter((o) => !LAST_RESORT_OPTIONS.has(o.optionId))
  const allow =
    PREFERRED_OPTIONS.map((id) => ids.get(id)).find((o) => o !== undefined) ??
    usual.find((o) => o.kind === 'allow_once') ??
    usual.find((o) => o.kind === 'allow_always') ??
    r.options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always')
  return { outcome: allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } }
}
