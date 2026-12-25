import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { createSecuritySettingsHandler } from './securitySettingsHttp.mjs'
import { loadSecurityPolicy, securityLifetimesFor, securityPolicyAllows } from './securityPolicy.mjs'
import { sessionLifetimesFor } from './session.mjs'

const ordinaryLocal = { ordinaryLocal: true, requiredAmr: [] }
const deployed = {
  OK_CONSOLE_SESSION_STORE_MODE: 'postgres',
  OK_CONSOLE_PROFILE: 'standalone',
  OK_CONSOLE_SECURITY_MANAGEMENT: 'deployment',
  OK_CONSOLE_SECURITY_PROFILE: 'shared-dev',
  OK_CONSOLE_SECURITY_MAXIMUM_MINUTES: '120',
}

describe('deployment Security policy', () => {
  it('preserves the legacy policy and rejects orphaned policy settings', () => {
    expect(loadSecurityPolicy({}, ordinaryLocal)).toBeNull()
    expect(() => loadSecurityPolicy({ OK_CONSOLE_SECURITY_IDLE_MINUTES: '60' }, ordinaryLocal)).toThrow()
    expect(securityLifetimesFor(null, 'Local', 'local:1')).toEqual(sessionLifetimesFor('Local'))
  })

  it('uses the proposed idle for ordinary sessions only and binds a deterministic revision', () => {
    const policy = loadSecurityPolicy(deployed, ordinaryLocal)
    expect(policy).toMatchObject({ localTotp: 'required', idleMinutes: 60, maximumMinutes: 120, editable: false })
    expect(securityLifetimesFor(policy, 'Local', 'local:1')).toEqual({ idleMs: 3600000, absoluteMs: 7200000 })
    expect(securityLifetimesFor(policy, 'Local', 'local-mfa:1')).toEqual(sessionLifetimesFor('Local'))
    expect(securityLifetimesFor(policy, 'Bootstrap', 'r')).toEqual(sessionLifetimesFor('Bootstrap'))
    expect(loadSecurityPolicy({ ...deployed }, ordinaryLocal).revision).toBe(policy.revision)
    expect(loadSecurityPolicy({ ...deployed, OK_CONSOLE_SECURITY_IDLE_MINUTES: '30' }, ordinaryLocal).revision).not.toBe(policy.revision)
  })

  it('accepts an organization-wide Required or Disabled TOTP policy, fails closed outside loopback isolation and on unsafe durations', () => {
    expect(() => loadSecurityPolicy({ ...deployed, OK_CONSOLE_SECURITY_LOCAL_TOTP: 'optional' }, ordinaryLocal)).toThrow()
    const disabled = { ...deployed, OK_CONSOLE_SECURITY_LOCAL_TOTP: 'disabled' }
    expect(loadSecurityPolicy(disabled, ordinaryLocal).localTotp).toBe('disabled')
    const isolated = { ...disabled, OK_CONSOLE_SECURITY_PROFILE: 'isolated-local', OK_CONSOLE_PROFILE: 'ok-local',
      NODE_ENV: 'development', OK_CONSOLE_BFF_HOST: '127.0.0.1' }
    expect(loadSecurityPolicy(isolated, ordinaryLocal).localTotp).toBe('disabled')
    expect(() => loadSecurityPolicy({ ...isolated, OK_CONSOLE_BFF_HOST: '0.0.0.0' }, ordinaryLocal)).toThrow()
    const federated = { ...deployed, OK_CONSOLE_OIDC_ENABLED: 'true' }
    expect(loadSecurityPolicy(federated, ordinaryLocal).requiredAmr).toEqual([])
    expect(loadSecurityPolicy(federated, { ...ordinaryLocal, requiredAmr: ['pwd', 'otp'] }).requiredAmr).toEqual(['otp', 'pwd'])
    const defaults = { ...deployed }
    delete defaults.OK_CONSOLE_SECURITY_MAXIMUM_MINUTES
    expect(loadSecurityPolicy(defaults, ordinaryLocal)).toMatchObject({ idleMinutes: 60, maximumMinutes: 480 })
    for (const maximum of ['', 'NaN', '59', '1441', '120.5']) {
      expect(() => loadSecurityPolicy({ ...deployed, OK_CONSOLE_SECURITY_MAXIMUM_MINUTES: maximum }, ordinaryLocal)).toThrow()
    }
  })

  it('rejects legacy, stale and password-only ordinary sessions under the opt-in policy', () => {
    const policy = loadSecurityPolicy(deployed, ordinaryLocal)
    const old = { subject: { method: 'Local', assurance: ['Password'] }, authorizationRevision: 'local:1' }
    expect(securityPolicyAllows(null, old)).toBe(true)
    expect(securityPolicyAllows(policy, old)).toBe(false)
    expect(securityPolicyAllows(policy, { ...old, securityPolicyRevision: policy.revision })).toBe(false)
    const mfa = { ...old, securityPolicyRevision: policy.revision, subject: { ...old.subject, assurance: ['Password', 'TOTP'] } }
    expect(securityPolicyAllows(policy, mfa)).toBe(true)
    expect(securityPolicyAllows(null, mfa)).toBe(false)
  })

  it('exposes readback only to authorized eligible subjects and never accepts writes', async () => {
    const policy = loadSecurityPolicy(deployed, ordinaryLocal)
    const authorize = vi.fn(async () => ({ decision: { allowed: true }, context: {
      subject: { method: 'Local', providerId: 'installation-local', assurance: ['Password', 'TOTP'] },
    } }))
    const snapshot = await authorize()
    snapshot.context.securityPolicyRevision = policy.revision
    authorize.mockResolvedValue(snapshot)
    const handler = createSecuritySettingsHandler({ floor: policy, store: { current: async () => policy }, authorize, oidcProvider: 'realm' })
    const response = Object.assign(new EventEmitter(), { writeHead: vi.fn(), end: vi.fn() })
    const request = { url: '/api/console/v0/settings/security', method: 'GET' }
    expect(await handler({ request, response })).toBe(true)
    expect(response.writeHead).toHaveBeenLastCalledWith(200, expect.objectContaining({ 'Cache-Control': 'no-store' }))
    expect(JSON.parse(response.end.mock.lastCall[0])).toEqual({ data: { ...policy, limits: { maximumIdleMinutes: 60, maximumLifetimeMinutes: 120, minimumLocalTotp: 'required' }, reauthentication: 'local-totp' } })
    await handler({ request: { ...request, method: 'PUT' }, response })
    expect(response.writeHead).toHaveBeenLastCalledWith(403, expect.anything())
    authorize.mockResolvedValueOnce({ decision: { allowed: false } })
    await handler({ request, response })
    expect(response.writeHead).toHaveBeenLastCalledWith(403, expect.anything())
  })
})

describe('reauthenticated Settings changes', () => {
  const consolePolicy = loadSecurityPolicy({ ...deployed, OK_CONSOLE_SECURITY_MANAGEMENT: 'console', OK_CONSOLE_OIDC_ENABLED: 'true' },
    { ...ordinaryLocal, requiredAmr: ['pwd', 'otp'] })
  const draft = { revision: consolePolicy.revision, localTotp: 'required', idleMinutes: 45, maximumMinutes: 90 }
  const header = { origin: 'https://console.test', 'x-csrf-token': 'test-csrf', 'content-type': 'application/json' }
  const request = { url: '/api/console/v0/settings/security', method: 'PUT', headers: header }
  const fixture = async (method) => {
    const { digestSessionValue } = await import('./session.mjs')
    const subject = method === 'Local'
      ? { method, providerId: 'installation-local', subjectId: 'local', id: 'local', assurance: ['Password','TOTP'] }
      : { method, providerId: 'realm', subjectId: 'federated', id: 'oidc', assurance: ['Federated'] }
    const actor = { subject, sessionId: 'session-one', csrfDigest: digestSessionValue('test-csrf'),
      securityPolicyRevision: consolePolicy.revision }
    const authorize = vi.fn(async () => ({ decision: { allowed: true }, context: actor }))
    const identity = { verifySecurityReauthentication: vi.fn(async () => {}) }
    const store = { current: async () => consolePolicy, apply: vi.fn(async input => {
      await input.recheck()
      return consolePolicy
    }) }
    const handler = createSecuritySettingsHandler({ floor: consolePolicy, store, identity: () => identity, authorize,
      oidcProvider: 'realm', expectedOrigin: header.origin })
    return { subject, actor, identity, authorize, store, handler }
  }

  it('accepts fresh Local reauthentication before committing and rejects CSRF and floor violations first', async () => {
    const { handler, identity, store } = await fixture('Local')
    const response = Object.assign(new EventEmitter(), { writeHead: vi.fn(), end: vi.fn() })
    const run = (input, req = request) => handler({ request: req, response, readJson: async () => input, correlationId: 'corr-test' })
    const input = { ...draft, password: 'unit-test-only', code: '000000' }
    await run(input, { ...request, headers: { ...header, origin: 'https://other.test' } })
    expect(response.writeHead).toHaveBeenLastCalledWith(403, expect.anything())
    await run({ ...input, localTotp: 'optional' })
    expect(response.writeHead).toHaveBeenLastCalledWith(400, expect.anything())
    expect(identity.verifySecurityReauthentication).not.toHaveBeenCalled()
    expect(store.apply).not.toHaveBeenCalled()
    await run(input)
    expect(identity.verifySecurityReauthentication).toHaveBeenCalledTimes(1)
    // Shortening both lifetimes only tightens the policy, so the password alone is enough (founder D1 recovery path).
    expect(identity.verifySecurityReauthentication.mock.calls[0][3]).toEqual({ relaxes: false })
    expect(store.apply.mock.calls[0][0].draft).toEqual({ localTotp: 'required', idleMinutes: 45, maximumMinutes: 90 })
    expect(JSON.parse(response.end.mock.lastCall[0]).data.signInRequired).toBe(true)
  })

  it('binds federated reauthentication to fresh signed authentication time and the initiating identity and session', async () => {
    const { handler, actor, store, subject } = await fixture('OIDC')
    const unsigned = loadSecurityPolicy({ ...deployed, OK_CONSOLE_SECURITY_MANAGEMENT: 'console', OK_CONSOLE_OIDC_ENABLED: 'true' }, ordinaryLocal)
    const { createSecuritySettingsHandler } = await import('./securitySettingsHttp.mjs')
    const withoutMfa = createSecuritySettingsHandler({ floor: unsigned, store: { current: async () => unsigned }, identity: () => ({}),
      authorize: async () => ({ decision: { allowed: true }, context: { ...actor, securityPolicyRevision: unsigned.revision } }),
      oidcProvider: 'realm', expectedOrigin: 'https://console.test' })
    await expect(withoutMfa.prepareOidc({ request: { ...request, method: 'POST' }, readJson: async () => draft })).rejects.toMatchObject({ status: 403 })
    const pending = await handler.prepareOidc({ request: { ...request, method: 'POST' }, readJson: async () => draft })
    const command = { request, authorization: { subject }, claims: { auth_time: pending.requestedAt },
      pending, correlationId: 'corr-test' }
    await expect(handler.finishOidc({ ...command, claims: { auth_time: pending.requestedAt - 1 } })).rejects.toMatchObject({ status: 403 })
    await expect(handler.finishOidc({ ...command, authorization: { subject: { ...subject, subjectId: 'other' } } })).rejects.toMatchObject({ status: 403 })
    actor.sessionId = 'rotated'
    await expect(handler.finishOidc(command)).rejects.toMatchObject({ status: 403 })
    expect(store.apply).not.toHaveBeenCalled()
    actor.sessionId = 'session-one'
    await handler.finishOidc(command)
    expect(store.apply).toHaveBeenCalledTimes(1)
  })
})
