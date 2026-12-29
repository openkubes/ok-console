// @vitest-environment node
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { beforeAll, expect, it, vi } from 'vitest'

import { execBudgetMs, hookBudgetMs } from '../test-fixtures/oidcCallbackBudgets.mjs'

const exec = promisify(execFile)
type Result = {
  cookieStrings: string[]; status: number; error: string | null; cookieNames: string[]; onlyClearTransaction: boolean
  mappings: number; sessions: number; transactions: number; audit: { method: string; outcome: string; cause: string }[]
  leaks: string[]; tokenRequests: number; redemptions: number; signedTokens: number; jwks: number; diagnostic?: string
  verifiedAmr: string[] | null; policyChanges?: number; issuerRecorded: 'configured' | 'absent' | 'other' | null
}
type Flow = { elapsedMs: number; fixtureError?: string; mode: string; rejected: string[]; start: { status: number; method: string; challengeMatches: boolean; stateMatches: boolean; nonceMatches: boolean; redirectMatches: boolean }; first: Result; replay?: Result; rotation?: Record<'warm' | 'earlyMiss' | 'refreshed' | 'beforeExpiry' | 'expired', Result> }
const knownModes = ['amr-mfa', 'amr-password-only', 'amr-missing', 'amr-malformed', 'amr-non-string', 'security-fresh', 'security-stale', 'security-missing-auth-time', 'security-no-otp', 'positive', 'wrong-iss', 'wrong-aud', 'multi-aud-no-azp', 'multi-aud-foreign-azp', 'nonce', 'state', 'pkce', 'redirect', 'expired', 'future-iat', 'non-finite-iat', 'iat-at-tolerance', 'future-nbf', 'token-untrusted-tls', 'token-wrong-name', 'http-issuer', 'replay', 'single-aud-foreign-azp', 'single-aud-null-azp', 'bad-at-hash', 'null-at-hash', 'non-ascii-at-hash', 'valid-at-hash-rs256', 'valid-at-hash-rs384', 'valid-at-hash-rs512', 'missing-id-token', 'nonstring-sub', 'untrusted-tls', 'wrong-signature', 'unknown-kid', 'alg-none', 'alg-hs256', 'missing-jwks-uri', 'jwks-non-200', 'jwks-stalled', 'jwks-rotation']
let flows: Flow[]
let childStderr: string
beforeAll(async () => {
  const { stdout, stderr } = await exec(process.execPath, ['bff/test-fixtures/oidcCallbackIssuer.mjs'], { timeout: execBudgetMs, env: Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(NODE_TLS_REJECT_UNAUTHORIZED|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|NODE_USE_ENV_PROXY|NODE_OPTIONS|NODE_EXTRA_CA_CERTS|OIDC_CALLBACK_TLS_DIR|OIDC_CALLBACK_UNTRUSTED)$/i.test(name))) })
  childStderr = stderr
  flows = stdout.trim().split('\n').map(line => JSON.parse(line))
  expect(flows.map(flow => flow.mode).sort()).toEqual([...knownModes].sort())
  console.info('OIDC_SCENARIO_TIMINGS ' + JSON.stringify(flows.map(({ mode, elapsedMs }) => ({ mode, elapsedMs }))))
}, hookBudgetMs)

const scenario = (mode: string) => {
  const flow = flows.find(value => value.mode === mode)!
  expect(flow).toBeDefined()
  if (flow.fixtureError) throw new Error(mode + ': ' + flow.fixtureError)
  return flow
}
const get = (mode: string) => {
  const flow = scenario(mode)
  expect(flow.start).toEqual({ status: 302, method: 'S256', challengeMatches: true, stateMatches: true, nonceMatches: true, redirectMatches: true })
  return flow
}
const auditEvent = (outcome: string, cause: string) => [expect.objectContaining({ method: 'OIDC', outcome, cause })]
const granted = (result: Result, { sessions = 1, exchanges = 1, jwks = 1 } = {}) => {
  expect(result).toMatchObject({ status: 303, error: null, mappings: sessions, sessions, transactions: 0, signedTokens: exchanges, tokenRequests: exchanges, redemptions: exchanges, jwks, leaks: [] })
  expect(result.cookieNames).toEqual(['__Host-ok_console_oidc', '__Host-ok_console_session', '__Host-ok_console_csrf'])
  expect(result.cookieStrings).toEqual([
    '__Host-ok_console_oidc=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0',
    '__Host-ok_console_session=<session-id>; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600',
    '__Host-ok_console_csrf=<csrf-token>; Path=/; Secure; SameSite=Lax; Max-Age=3600',
  ])
  expect(result.audit).toEqual(auditEvent('Granted', 'VERIFIED'))
}

it.each([
  ['security-fresh', 303, 1],
  ['security-stale', 401, 0],
  ['security-missing-auth-time', 401, 0],
  ['security-no-otp', 401, 0],
] as const)('handles %s with a signed code-grant token and no new session', (mode, status, changes) => {
  const { start, first } = scenario(mode)
  expect(start).toMatchObject({ status: 200, method: 'S256', challengeMatches: true,
    stateMatches: true, nonceMatches: true, redirectMatches: true, freshRequested: true })
  expect(first).toMatchObject({ status, policyChanges: changes, sessions: 0, tokenRequests: 1,
    signedTokens: 1, jwks: 1, onlyClearTransaction: true, transactions: 0, leaks: [] })
})

it('verifies the ID token using JWKS before issuing a session', () => {
  granted(get('positive').first)
})

// Console v1.2.7 visibility.all (A7): the session records the issuer of its validated, signed ID token, which the
// protocol client has matched to the configured issuer; a token from another issuer creates no session at all.
it('records the validated issuer on every session the real callback creates', () => {
  for (const mode of ['positive', 'amr-mfa', 'valid-at-hash-rs256']) expect(get(mode).first.issuerRecorded, mode).toBe('configured')
  const { warm, refreshed } = get('jwks-rotation').rotation!
  expect([warm.issuerRecorded, refreshed.issuerRecorded]).toEqual(['configured', 'configured'])
  expect(get('wrong-iss').first).toMatchObject({ sessions: 0, issuerRecorded: null })
})

it.each(['wrong-iss', 'wrong-aud', 'nonce', 'state', 'pkce', 'redirect', 'expired', 'future-nbf', 'token-untrusted-tls', 'token-wrong-name', 'missing-id-token', 'nonstring-sub'])('rejects %s through the real protocol client without session or secret disclosure', mode => {
  const { first, rejected } = get(mode)
  denied(first)
  expect(first.jwks).toBe(mode === 'nonstring-sub' ? 1 : 0)
  expect(first.tokenRequests).toBe(['state', 'token-untrusted-tls', 'token-wrong-name'].includes(mode) ? 0 : 1)
  expect(first.signedTokens).toBe(['state', 'pkce', 'redirect', 'token-untrusted-tls', 'token-wrong-name'].includes(mode) ? 0 : 1)
  expect(rejected).toEqual(mode === 'pkce' ? ['pkce'] : mode === 'redirect' ? ['redirect_uri'] : [])
  if (['wrong-iss', 'wrong-aud', 'nonce'].includes(mode)) expect(first.diagnostic).toBe('OAUTH_JWT_CLAIM_COMPARISON_FAILED')
})

const denied = (result: Result, sessions = 0) => {
  expect(result).toMatchObject({ status: 401, error: 'OIDC_CALLBACK_REJECTED', onlyClearTransaction: true, mappings: sessions, sessions, transactions: 0, leaks: [] })
  expect(result.cookieNames).toEqual(['__Host-ok_console_oidc'])
  expect(result.audit).toEqual(auditEvent('Denied', 'CALLBACK_REJECTED'))
}

it.each([
  ['wrong-signature', 1, 'OAUTH_INVALID_RESPONSE'],
  ['unknown-kid', 1, 'OAUTH_KEY_SELECTION_FAILED'],
  ['alg-none', 0, 'OAUTH_UNSUPPORTED_OPERATION'],
  ['alg-hs256', 0, 'OAUTH_UNSUPPORTED_OPERATION'],
  ['missing-jwks-uri', 0, 'OAUTH_MISSING_SERVER_METADATA'],
  ['jwks-non-200', 1, 'OAUTH_RESPONSE_IS_NOT_CONFORM'],
  ['jwks-stalled', 1, 'OAUTH_TIMEOUT'],
] as const)('rejects %s after code redemption and before identity mapping', (mode, jwks, diagnostic) => {
  const { first, rejected } = get(mode)
  denied(first)
  expect(first).toMatchObject({ tokenRequests: 1, redemptions: 1, signedTokens: 1, jwks, diagnostic })
  expect(rejected).toEqual([])
})

it('uses cached keys and refreshes at the unknown-kid and expiry thresholds', () => {
  const { first, rotation } = get('jwks-rotation')
  expect(rotation).toBeDefined()
  const { warm, earlyMiss, refreshed, beforeExpiry, expired } = rotation!
  granted(first)
  granted(warm, { sessions: 2, exchanges: 2, jwks: 1 })
  denied(earlyMiss, 2)
  expect(earlyMiss).toMatchObject({ tokenRequests: 3, redemptions: 3, signedTokens: 3, jwks: 1, diagnostic: 'OAUTH_KEY_SELECTION_FAILED' })
  granted(refreshed, { sessions: 3, exchanges: 4, jwks: 2 })
  granted(beforeExpiry, { sessions: 4, exchanges: 5, jwks: 2 })
  granted(expired, { sessions: 5, exchanges: 6, jwks: 3 })
})

it('replay rejects the consumed transaction before a second code redemption or JWKS fetch', () => {
  const { first, replay } = get('replay')
  granted(first)
  expect(replay).toMatchObject({ status: 401, error: 'OIDC_TRANSACTION_INVALID', onlyClearTransaction: true, mappings: 1, sessions: 1, transactions: 0, tokenRequests: 1, redemptions: 1, jwks: first.jwks, leaks: [] })
  expect(replay!.cookieStrings).toEqual(['__Host-ok_console_oidc=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0'])
  expect(replay!.audit).toEqual(auditEvent('Denied', 'TRANSACTION_INVALID'))
})

it.each([
  ['multi-aud-no-azp', 0, 'OAUTH_JWT_CLAIM_COMPARISON_FAILED'],
  ['multi-aud-foreign-azp', 0, 'OAUTH_JWT_CLAIM_COMPARISON_FAILED'],
  ['future-iat', 1, 'OIDC_ID_TOKEN_IAT_INVALID'],
  ['non-finite-iat', 1, 'OIDC_ID_TOKEN_IAT_INVALID'],
  ['single-aud-foreign-azp', 1, 'OIDC_ID_TOKEN_AZP_INVALID'],
  ['single-aud-null-azp', 1, 'OIDC_ID_TOKEN_AZP_INVALID'],
  ['bad-at-hash', 1, 'OIDC_ID_TOKEN_AT_HASH_INVALID'],
  ['null-at-hash', 1, 'OIDC_ID_TOKEN_AT_HASH_INVALID'],
  ['non-ascii-at-hash', 1, 'OIDC_ID_TOKEN_AT_HASH_INVALID'],
] as const)('denies %s before identity mapping with a bounded diagnostic', (mode, jwks, diagnostic) => {
  const { first, rejected } = get(mode)
  denied(first)
  expect(first).toMatchObject({ tokenRequests: 1, redemptions: 1, signedTokens: 1, jwks, diagnostic })
  expect(rejected).toEqual([])
})

// Developer MFA (OK_CONSOLE_OIDC_REQUIRED_AMR=pwd,otp): only a signed password + OTP sign-in creates a session.
it('creates a session for a signed password and OTP sign-in when the assurance policy is enabled', () => {
  const { first } = get('amr-mfa')
  granted(first)
  // The session records exactly the verified amr of the signed ID token; without amr it records none.
  expect(first.verifiedAmr).toEqual(['otp', 'pwd'])
  expect(get('positive').first.verifiedAmr).toEqual([])
})
it.each(['amr-password-only', 'amr-missing', 'amr-malformed', 'amr-non-string'])('denies %s under the assurance policy before identity mapping', mode => {
  const { first, rejected } = get(mode)
  denied(first)
  expect(first).toMatchObject({ tokenRequests: 1, redemptions: 1, signedTokens: 1, jwks: 1, diagnostic: 'OIDC_ID_TOKEN_AMR_INSUFFICIENT' })
  expect(rejected).toEqual([])
})

it.each(['iat-at-tolerance', 'valid-at-hash-rs256', 'valid-at-hash-rs384', 'valid-at-hash-rs512'])('accepts the valid signed claim control %s', mode => {
  granted(get(mode).first)
})

it('untrusted-tls rejects discovery with a certificate verification cause before any HTTP request', () => {
  const flow = scenario('untrusted-tls')
  expect(flow).toMatchObject({ mode: 'untrusted-tls', discoveryRejected: true, discoveryRequests: 0 })
  expect(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN']).toContain((flow as unknown as { causeCode: string }).causeCode)
})

it('http-issuer is rejected by the protocol client factory', () => {
  expect(scenario('http-issuer')).toMatchObject({ discoveryRejected: true, discoveryRequests: 0 })
})

const checkStubExchange = async (id_token: unknown, claims: unknown, check: (exchange: Promise<unknown>) => Promise<void>, access_token = 'stub-access-token') => {
  vi.resetModules()
  const configuration = {}
  const enableNonRepudiationChecks = vi.fn()
  vi.doMock('openid-client', async importOriginal => ({
    ...await importOriginal<typeof import('openid-client')>(),
    discovery: vi.fn(async () => configuration),
    enableNonRepudiationChecks,
    authorizationCodeGrant: vi.fn(async () => ({ id_token, access_token, claims: () => claims })),
  }))
  try {
    const { createOidcProtocolClient } = await import('./oidc.mjs')
    const protocol = await createOidcProtocolClient({ issuer: 'https://issuer.invalid', clientId: 'stub-client', clientSecret: 'stub-secret' })
    expect(enableNonRepudiationChecks).toHaveBeenCalledExactlyOnceWith(configuration)
    await check(protocol.exchange(new URL('https://console.invalid/callback'), { expectedNonce: 'active-nonce' }))
  } finally {
    vi.doUnmock('openid-client')
    vi.resetModules()
  }
}

// With expectedNonce active, the real library rejects missing id_token before
// the adapter guard. Numeric sub still reaches the subject guard. Stub returns
// supplement the wire cases, including shapes the real library cannot return.
it.each([
  ['absent id_token', undefined, { sub: 'fixture-subject' }, 'OIDC ID Token is required.'],
  ['null id_token', null, { sub: 'fixture-subject' }, 'OIDC ID Token is required.'],
  ['numeric id_token', 123, { sub: 'fixture-subject' }, 'OIDC ID Token is required.'],
  ['absent claims', 'stub-id-token', undefined, 'OIDC subject is required.'],
  ['null claims', 'stub-id-token', null, 'OIDC subject is required.'],
  ['absent sub', 'stub-id-token', {}, 'OIDC subject is required.'],
  ['null sub', 'stub-id-token', { sub: null }, 'OIDC subject is required.'],
  ['numeric sub', 'stub-id-token', { sub: 123 }, 'OIDC subject is required.'],
])('defensive exchange guard rejects %s from a stubbed library return', async (_name, id_token, claims, message) => {
  await checkStubExchange(id_token, claims, async exchange => { await expect(exchange).rejects.toThrow(message as string) })
})

it('rejects a non-finite issued-at claim', async () => {
  await checkStubExchange('stub-id-token', { sub: 'fixture-subject', iat: -Infinity }, async exchange => {
    await expect(exchange).rejects.toMatchObject({ code: 'OIDC_ID_TOKEN_IAT_INVALID' })
  })
})

it('accepts the OIDC Core access-token hash example', async () => {
  // Published vector: https://openid.net/specs/openid-connect-core-1_0.html#id_token-tokenExample
  const idToken = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url') + '.e30.stub'
  const claims = { sub: 'fixture-subject', iat: Math.floor(Date.now() / 1000), at_hash: '77QmUPtjPfzWtF2AnpK9RQ' }
  await checkStubExchange(idToken, claims, async exchange => { await expect(exchange).resolves.toEqual(claims) }, 'jHkWEdUXMU1BwAsC4vtUsZwnNvTIxEl0z9K3vx5KF0Y')
})

it('fails closed for an unimplemented hash mapping only when at_hash is present', async () => {
  // The stub represents an already verified JWS, not a cryptographically valid fixture.
  const idToken = Buffer.from(JSON.stringify({ alg: 'ML-DSA-44' })).toString('base64url') + '.e30.stub'
  const claims = { sub: 'fixture-subject', iat: Math.floor(Date.now() / 1000) }
  await checkStubExchange(idToken, claims, async exchange => { await expect(exchange).resolves.toEqual(claims) })
  // Base64url of the first 16 bytes of SHA-256('stub-access-token'); a fallback
  // to SHA-256 for an unmapped algorithm would incorrectly accept this value.
  await checkStubExchange(idToken, { ...claims, at_hash: 'O3qALL0X8QHXqbYF0IAXFw' }, async exchange => {
    await expect(exchange).rejects.toMatchObject({ code: 'OIDC_ID_TOKEN_AT_HASH_INVALID' })
  })
})

it('discloses no secrets on child stderr (no benign lines expected)', () => {
  expect(childStderr).toBe('')
})
