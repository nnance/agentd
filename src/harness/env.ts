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
] as const

export function harnessEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !(STRIPPED_ENV as readonly string[]).includes(k)) out[k] = v
  return out
}
