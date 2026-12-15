// The environment a harness process gets: the daemon's, minus credentials it must not see.

/**
 * Removed from every harness child. `ANTHROPIC_API_KEY` so the harness uses its own login rather
 * than billing an API key by accident; the board and Vercel credentials and board addressing so
 * the model cannot reach the board except through the `board` tool.
 */
export const STRIPPED_ENV = [
  'ANTHROPIC_API_KEY',
  'BOARD_TOKEN',
  'VERCEL_TOKEN',
  'VERCEL_OIDC_TOKEN',
  'BOARD_URL',
  'BOARD_PROFILE',
  'BOARD_NAME',
  // `VERCEL=1` makes the board SDK act as a deployment.
  'VERCEL',
  // Set by a Claude Code that started agentd (from its own terminal, say): the harness would
  // take itself for a nested session.
  'CLAUDECODE',
] as const

/**
 * Prefixes removed too: Claude Code's own session variables (`CLAUDE_CODE_ENTRYPOINT`, …), and
 * everything the board SDK or the Vercel CLI reads to pick a credential, a team or a board
 * (`BOARD_*`, `VERCEL_*`: `VERCEL_AUTH_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`, …; a GitHub
 * Actions job's OIDC request). The daemon itself keeps them: it is what talks to the board.
 */
export const STRIPPED_PREFIXES = ['CLAUDE_CODE_', 'BOARD_', 'VERCEL_', 'ACTIONS_ID_TOKEN_REQUEST_'] as const

/**
 * Kept despite the prefix: set by the owner on purpose, not by a parent session. The login token
 * `claude setup-token` prints (how a launchd agent without Keychain access logs in) and the path
 * of another Claude CLI. Anything else can be put back with the harness's `env`.
 */
export const KEPT_ENV = ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_EXECUTABLE'] as const

/** The daemon's environment, stripped, then `extra` (the harness's `env` in the config) on top. */
export function harnessEnv(env: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || (STRIPPED_ENV as readonly string[]).includes(k)) continue
    if (STRIPPED_PREFIXES.some((p) => k.startsWith(p)) && !(KEPT_ENV as readonly string[]).includes(k)) continue
    out[k] = v
  }
  return { ...out, ...extra }
}
