// Why a harness turn failed, in the categories the daemon acts on.
//
//   auth     the harness is not logged in, or its account cannot be used    → retry later, tell the owner
//   limit    usage, rate or quota limit; provider overloaded                 → retry later, tell the owner
//   harness  the harness could not start, open a session, or died mid-turn   → retry later, tell the owner
//   error    anything else (a bad request, an internal error of the model)  → settle the run as failed
//
// The first three are outages: the messages stay unread and the agent backs off. Codes and error
// kinds are claude-agent-acp's (0.117): -32000 auth required, -32003 quota exceeded, and
// -32603 internal error with `data.errorKind`.

export type FailureCategory = 'auth' | 'limit' | 'harness' | 'error'

/** Categories that mean "the agent cannot run now", not "this run went wrong". */
export const OUTAGE_CATEGORIES: readonly FailureCategory[] = ['auth', 'limit', 'harness']

export function isOutage(c: string | undefined): c is 'auth' | 'limit' | 'harness' {
  return c !== undefined && (OUTAGE_CATEGORIES as readonly string[]).includes(c)
}

/** An error agentd raises when the harness process itself is the problem. */
export class HarnessUnavailableError extends Error {
  override name = 'HarnessUnavailableError'
}

const AUTH_KINDS = new Set(['authentication_failed', 'oauth_org_not_allowed', 'verification_required', 'cloud_credential_error', 'account_on_hold'])
const LIMIT_KINDS = new Set(['rate_limit', 'overloaded', 'billing_error'])

/**
 * The category of an error from opening a session or from a turn. `during` says where it came
 * from: an unrecognised error while opening is the harness's (it could not start a session); one
 * during a turn is the run's.
 */
export function classifyError(e: unknown, during: 'open' | 'turn'): FailureCategory {
  if (e instanceof HarnessUnavailableError) return 'harness'
  const err = e as { code?: unknown; data?: { errorKind?: unknown }; message?: unknown; errno?: unknown; syscall?: unknown } | null
  const code = typeof err?.code === 'number' ? err.code : undefined
  const kind = typeof err?.data?.errorKind === 'string' ? err.data.errorKind : undefined
  if (code === -32000) return 'auth'
  if (code === -32003) return 'limit'
  if (kind && AUTH_KINDS.has(kind)) return 'auth'
  if (kind && LIMIT_KINDS.has(kind)) return 'limit'
  const message = typeof err?.message === 'string' ? err.message : ''
  // Claude Code's own wording when the login is missing or expired ("… run /login").
  if (/\brun \/login\b/i.test(message)) return 'auth'
  // Spawn failures (ENOENT, EACCES) carry a syscall.
  if (typeof err?.syscall === 'string') return 'harness'
  return during === 'open' ? 'harness' : 'error'
}

/** What the owner is told, per category. No error text: it can hold paths or account details. */
export function describeCategory(c: FailureCategory): string {
  switch (c) {
    case 'auth':
      return 'its harness is not logged in, or the account cannot be used (log in again on the host)'
    case 'limit':
      return 'its harness hit a usage or rate limit'
    case 'harness':
      return 'its harness could not start or stopped responding'
    case 'error':
      return 'its harness reported an error'
  }
}
