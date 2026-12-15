import * as acp from '@agentclientprotocol/sdk'
import { describe, expect, it } from 'vitest'
import { classifyError, HarnessUnavailableError, isOutage } from './errors.ts'

describe('classifyError (claude-agent-acp 0.117 error shapes)', () => {
  it('auth: -32000, auth error kinds, and "run /login" text', () => {
    expect(classifyError(acp.RequestError.authRequired(), 'turn')).toBe('auth')
    for (const kind of ['authentication_failed', 'oauth_org_not_allowed', 'verification_required', 'cloud_credential_error', 'account_on_hold'])
      expect(classifyError(acp.RequestError.internalError({ errorKind: kind }), 'turn')).toBe('auth')
    expect(classifyError(new Error('Not logged in · Please run /login'), 'turn')).toBe('auth')
  })

  it('limit: -32003 quota, and rate_limit / overloaded / billing_error kinds', () => {
    expect(classifyError(new acp.RequestError(-32003, 'Quota exceeded', { errorKind: 'rate_limit' }), 'turn')).toBe('limit')
    for (const kind of ['rate_limit', 'overloaded', 'billing_error']) expect(classifyError(acp.RequestError.internalError({ errorKind: kind }), 'turn')).toBe('limit')
  })

  it('harness: our own unavailability errors, spawn failures, and anything while opening', () => {
    expect(classifyError(new HarnessUnavailableError('gone'), 'turn')).toBe('harness')
    expect(classifyError(Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT', syscall: 'spawn x' }), 'open')).toBe('harness')
    expect(classifyError(new Error('anything'), 'open')).toBe('harness')
  })

  it('error: anything else during a turn', () => {
    expect(classifyError(acp.RequestError.internalError({ errorKind: 'invalid_request' }), 'turn')).toBe('error')
    expect(classifyError(new Error('boom'), 'turn')).toBe('error')
    expect(isOutage('error')).toBe(false)
    expect(isOutage('limit')).toBe(true)
    expect(isOutage(undefined)).toBe(false)
  })
})
