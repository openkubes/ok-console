import { isAscii } from 'node:buffer'
import { createHash } from 'node:crypto'
import { decodeProtectedHeader } from 'jose'
import { currentLifecycle, boundedCorrelation, startErrorCode } from '../diagnostics.mjs'
import { deliverIssuedSession, RESPONSE_FAILED, WITHDRAWN_REASON } from './issuedSession.mjs'
import * as client from 'openid-client'
import { clearOidcTransactionCookie } from './oidcTransactionStore.mjs'
import { normalizeAmr, validSessionString } from './session.mjs'

const START_PATH = '/api/console/v0/auth/oidc/start'
const SECURITY_REAUTH_PATH = '/api/console/v0/auth/oidc/reauth/security'
const CALLBACK_PATH = '/api/console/v0/auth/oidc/callback'
// F-3: after the Console session is revoked, the browser ends the identity provider session here.
const LOGOUT_PATH = '/api/console/v0/auth/oidc/logout'
const CLOCK_TOLERANCE_SECONDS = 30
const ACCESS_TOKEN_DIGESTS = new Map([
  ['RS256', 'sha256'], ['PS256', 'sha256'], ['ES256', 'sha256'],
  ['RS384', 'sha384'], ['PS384', 'sha384'], ['ES384', 'sha384'],
  ['RS512', 'sha512'], ['PS512', 'sha512'], ['ES512', 'sha512'],
  // oauth4webapi also accepts the legacy EdDSA identifier for Ed25519 keys.
  ['Ed25519', 'sha512'], ['EdDSA', 'sha512'],
])
const invalidClaim = code => Object.assign(new Error('OIDC ID-token claim policy rejected the token.'), { code })

// Optional sign-in assurance policy (for example Keycloak password + OTP for Developers on Shared DEV): every required
// authentication method must appear in the signed ID token's amr claim. Disabled (empty) by default.
const validateIdTokenPolicy = (tokens, claims, clientId, requiredAmr) => {
  const amr = normalizeAmr(claims.amr)
  if (requiredAmr.length && (!amr || !requiredAmr.every(value => amr.includes(value)))) throw invalidClaim('OIDC_ID_TOKEN_AMR_INSUFFICIENT')
  if (!Number.isFinite(claims.iat) || claims.iat > Math.floor(Date.now() / 1000) + CLOCK_TOLERANCE_SECONDS) {
    throw invalidClaim('OIDC_ID_TOKEN_IAT_INVALID')
  }
  // The code-grant library already requires and matches azp for multi-audience tokens.
  if (claims.azp !== undefined && claims.azp !== clientId) throw invalidClaim('OIDC_ID_TOKEN_AZP_INVALID')
  if (claims.at_hash !== undefined) {
    // The grant has verified the signature of this compact JWS before returning it.
    const algorithm = ACCESS_TOKEN_DIGESTS.get(decodeProtectedHeader(tokens.id_token).alg)
    const accessToken = Buffer.from(tokens.access_token)
    if (!algorithm || !isAscii(accessToken)) throw invalidClaim('OIDC_ID_TOKEN_AT_HASH_INVALID')
    const digest = createHash(algorithm).update(accessToken).digest()
    const expected = digest.subarray(0, digest.length / 2).toString('base64url')
    if (claims.at_hash !== expected) throw invalidClaim('OIDC_ID_TOKEN_AT_HASH_INVALID')
  }
}

const headers = (extra = {}) => ({
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  ...extra,
})

const boundedError = (response, status, code) => {
  response.writeHead(status, headers({ 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': clearOidcTransactionCookie() }))
  response.end(JSON.stringify({
    apiVersion: 'auth.console.openkubes.io/v0alpha1',
    kind: 'SecurityError',
    error: { code, message: 'Federated sign-in could not be completed.' },
  }))
}

// Own data properties only: wrappers preserve causes without exposing raw errors.
const START_STEPS = new Set(['TRANSACTION_STORE', 'AUDIT', 'AUTHORIZATION_URL', 'PKCE', 'OTHER'])
const CALLBACK_STEPS = new Set(['TRANSACTION_STORE', 'TOKEN_EXCHANGE', 'SUBJECT_MAP', 'SESSION_STORE', 'AUDIT', 'OTHER'])
export { startErrorCode } from '../diagnostics.mjs'


export const createOidcProtocolClient = async ({ issuer, clientId, clientSecret, timeoutSeconds = 5, requiredAmr = [] }) => {
  const configuration = await client.discovery(
    new URL(issuer),
    clientId,
    {
      client_secret: clientSecret,
      redirect_uris: [],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_basic',
      [client.clockTolerance]: CLOCK_TOLERANCE_SECONDS,
    },
    client.ClientSecretBasic(clientSecret),
    { timeout: timeoutSeconds },
  )
  client.enableNonRepudiationChecks(configuration)
  return {
    codeVerifier: client.randomPKCECodeVerifier,
    state: client.randomState,
    nonce: client.randomNonce,
    challenge: client.calculatePKCECodeChallenge,
    authorizationUrl: (parameters) => client.buildAuthorizationUrl(configuration, parameters),
    // RP-initiated logout (OpenID Connect RP-Initiated Logout 1.0) without id_token_hint: no ID token is kept.
    endSessionUrl: (postLogoutRedirectUri) => configuration.serverMetadata().end_session_endpoint
      ? client.buildEndSessionUrl(configuration, { post_logout_redirect_uri: postLogoutRedirectUri }) : undefined,
    exchange: async (currentUrl, checks) => {
      const tokens = await client.authorizationCodeGrant(configuration, currentUrl, checks)
      if (typeof tokens.id_token !== 'string') throw new Error('OIDC ID Token is required.')
      const claims = tokens.claims()
      if (!claims || typeof claims.sub !== 'string') throw new Error('OIDC subject is required.')
      validateIdTokenPolicy(tokens, claims, clientId, requiredAmr)
      return claims
    },
  }
}

export const createStaticOidcIdentityMapper = ({ providerId, environmentId, authorizationRevision, subjects }) => {
  const mappings = new Map(subjects.map((item) => [item.providerSubject, item]))
  return async (claims) => {
    const mapping = mappings.get(claims.sub)
    if (!mapping) return null
    return {
      subject: {
        id: mapping.identityId,
        providerId,
        subjectId: claims.sub,
        displayName: mapping.displayName,
        method: 'OIDC',
        assurance: [...mapping.assurance],
      },
      scope: { environmentId, tenantIds: [...mapping.tenantIds] },
      permissions: [...mapping.permissions],
      authorizationRevision,
    }
  }
}

export const createOidcHttpHandler = ({
  protocol,
  transactionStore,
  sessionStore,
  identityMapper,
  securityReauthentication = null,
  policyRevision = null,
  redirectUri,
  successRedirect = '/',
  audit = async () => {},
}) => async ({ request, response, pathname, correlationId, readJson }) => {
  const reauthentication = pathname === SECURITY_REAUTH_PATH && Boolean(securityReauthentication)
  if (!reauthentication && pathname !== START_PATH && pathname !== CALLBACK_PATH && pathname !== LOGOUT_PATH) return false
  if (boundedCorrelation(correlationId) === 'OTHER') {
    console.error(JSON.stringify({ stage: currentLifecycle()?.stages.at(-1)?.stage ?? 'REQUEST_RECEIVED', correlationId: 'OTHER', event: pathname === START_PATH ? 'OIDC_START_FAILED' : 'OIDC_CALLBACK_FAILED', cause: 'WIRING', errorCode: 'CORRELATION_MISSING' }))
    boundedError(response, 503, 'OIDC_UNAVAILABLE')
    return true
  }
  response.setHeader?.('X-Correlation-ID', correlationId)
  if (reauthentication && request.url !== SECURITY_REAUTH_PATH) {
    boundedError(response, 400, 'SECURITY_REAUTHENTICATION_REJECTED')
    return true
  }
  if (request.method !== (reauthentication ? 'POST' : 'GET')) {
    boundedError(response, 405, 'METHOD_NOT_ALLOWED')
    return true
  }

  if (pathname === LOGOUT_PATH) {
    // No input is read: the target is the discovered end_session_endpoint with this client's ID and the fixed
    // Console origin as post-logout redirect, so the route cannot redirect anywhere else. It changes no Console
    // state; the Console session was already revoked through the CSRF-protected session endpoint.
    let location = new URL('/', redirectUri).href
    try {
      const endSession = protocol.endSessionUrl?.(location)
      if (endSession) location = endSession.href
    } catch {
      console.error(JSON.stringify({ stage: currentLifecycle()?.stages.at(-1)?.stage ?? 'REQUEST_RECEIVED', correlationId: boundedCorrelation(correlationId), event: 'OIDC_LOGOUT_UNAVAILABLE' }))
    }
    response.writeHead(303, { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
    response.end()
    return true
  }

  if (pathname === START_PATH || reauthentication) {
    let step = 'OTHER'
    try {
      const security = reauthentication ? await securityReauthentication.prepareOidc({ request, readJson }) : null
      const settingsRevision = policyRevision ? await policyRevision() : undefined
      step = 'PKCE'
      const codeVerifier = protocol.codeVerifier()
      const state = protocol.state()
      const nonce = protocol.nonce()
      const codeChallenge = await protocol.challenge(codeVerifier)
      step = 'TRANSACTION_STORE'
      const transaction = await transactionStore.create({ codeVerifier, state, nonce,
        ...(security ? { security } : {}), ...(settingsRevision ? { settingsRevision } : {}) })
      step = 'AUTHORIZATION_URL'
      const location = await protocol.authorizationUrl({
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state,
        nonce,
        ...(reauthentication ? { prompt: 'login', max_age: '0' } : {}),
      })
      step = 'AUDIT'
      await audit({ method: 'OIDC', outcome: 'Started', cause: 'REQUESTED', correlationId, reason: 'Federated sign-in requested' })
      step = 'OTHER'
      if (reauthentication) {
        response.writeHead(200, headers({ 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': transaction.cookie }))
        response.end(JSON.stringify({ data: { authorizationUrl: location.href } }))
      } else {
        response.writeHead(302, headers({ Location: location.href, 'Set-Cookie': transaction.cookie }))
        response.end()
      }
    } catch (error) {
      console.error(JSON.stringify({ stage: currentLifecycle()?.stages.at(-1)?.stage ?? 'REQUEST_RECEIVED', correlationId: boundedCorrelation(correlationId), event: 'OIDC_START_FAILED', cause: START_STEPS.has(step) ? step : 'OTHER', errorCode: startErrorCode(error) }))
      const status = reauthentication && [400, 401, 403, 409, 415].includes(error.status) ? error.status : 503
      boundedError(response, status, status === 503 ? 'OIDC_UNAVAILABLE' : 'SECURITY_REAUTHENTICATION_REJECTED')
    }
    return true
  }

  let transaction
  let step = 'TRANSACTION_STORE'
  try {
    transaction = await transactionStore.consume(request.headers.cookie)
    if (!transaction) {
      step = 'AUDIT'
      await audit({ method: 'OIDC', outcome: 'Denied', cause: 'TRANSACTION_INVALID', correlationId, reason: 'OIDC transaction was missing or already consumed' })
      step = 'OTHER'
      boundedError(response, 401, 'OIDC_TRANSACTION_INVALID')
      return true
    }
    if (policyRevision && await policyRevision() !== transaction.settingsRevision) {
      boundedError(response, 409, 'SECURITY_POLICY_CHANGED')
      return true
    }
    step = 'TOKEN_EXCHANGE'
    const incomingUrl = new URL(request.url, 'http://console.invalid')
    const currentUrl = new URL(redirectUri)
    currentUrl.search = incomingUrl.search
    const claims = await protocol.exchange(currentUrl, {
      pkceCodeVerifier: transaction.codeVerifier,
      expectedState: transaction.state,
      expectedNonce: transaction.nonce,
    })
    step = 'SUBJECT_MAP'
    const authorization = await identityMapper(claims)
    if (!authorization) {
      step = 'AUDIT'
      await audit({ method: 'OIDC', outcome: 'Denied', cause: 'UNMAPPED_SUBJECT', correlationId, reason: 'OIDC subject is not mapped' })
      step = 'OTHER'
      boundedError(response, 403, 'OIDC_SUBJECT_UNMAPPED')
      return true
    }
    // UAM-1 (ADR-Platform-052): the subject is now in the user directory, with no access until an administrator assigns it.
    if (authorization.denied === 'ACCESS_PENDING') {
      step = 'AUDIT'
      await audit({ method: 'OIDC', outcome: 'Denied', cause: 'ACCESS_PENDING', correlationId, reason: 'OIDC subject has no Console access yet' })
      step = 'OTHER'
      if (transaction.security) boundedError(response, 403, 'OIDC_ACCESS_PENDING')
      else {
        response.writeHead(303, headers({ Location: '/#/access-pending', 'Set-Cookie': clearOidcTransactionCookie() }))
        response.end()
      }
      return true
    }
    if (transaction.security) {
      if (!securityReauthentication) throw new Error('Security reauthentication unavailable.')
      await securityReauthentication.finishOidc({ request, authorization, claims, pending: transaction.security, correlationId })
      response.writeHead(303, headers({ Location: '/#/settings', 'Set-Cookie': clearOidcTransactionCookie() }))
      response.end()
      return true
    }
    step = 'SESSION_STORE'
    // The verified amr of this signed ID token, kept apart from the mapping's assurance labels (none if malformed).
    // v1.2.7: the issuer of this validated ID token (openid-client requires `iss` and matches it to the discovered issuer).
    // Only the visibility.all gate reads it; an unusable value is not recorded and never blocks the sign-in.
    const issued = await sessionStore.create({ ...authorization, verifiedAmr: normalizeAmr(claims.amr) ?? [],
      ...(validSessionString(claims.iss) ? { authenticatedIssuer: claims.iss } : {}),
      ...(transaction.settingsRevision ? { expectedSecurityPolicyRevision: transaction.settingsRevision } : {}) })
    step = 'AUDIT'
    await audit({ method: 'OIDC', outcome: 'Granted', cause: 'VERIFIED', correlationId, reason: 'OIDC session established' })
    step = 'OTHER'
    // Past this point the subject was verified and the session audited Granted.
    await deliverIssuedSession({
      response,
      write: () => {
        response.writeHead(303, headers({
          Location: successRedirect,
          'Set-Cookie': [clearOidcTransactionCookie(), issued.cookie, issued.csrfCookie],
        }))
        response.end()
      },
      revoke: () => sessionStore.revoke(issued.cookie, RESPONSE_FAILED),
      audit: () => audit({ method: 'OIDC', outcome: 'Revoked', cause: RESPONSE_FAILED, correlationId, reason: WITHDRAWN_REASON }),
      unavailable: () => boundedError(response, 503, 'OIDC_UNAVAILABLE'),
      log: (cause, error) => console.error(JSON.stringify({ stage: currentLifecycle()?.stages.at(-1)?.stage ?? 'REQUEST_RECEIVED', correlationId: boundedCorrelation(correlationId), event: 'OIDC_CALLBACK_FAILED', cause, errorCode: startErrorCode(error) })),
    })
  } catch (error) {
    console.error(JSON.stringify({ stage: currentLifecycle()?.stages.at(-1)?.stage ?? 'REQUEST_RECEIVED', correlationId: boundedCorrelation(correlationId), event: 'OIDC_CALLBACK_FAILED', cause: CALLBACK_STEPS.has(step) ? step : 'OTHER', errorCode: startErrorCode(error) }))
    try {
      await audit({ method: 'OIDC', outcome: 'Denied', cause: 'CALLBACK_REJECTED', correlationId, reason: 'OIDC callback validation failed' })
    } catch (error) {
      console.error(JSON.stringify({ stage: currentLifecycle()?.stages.at(-1)?.stage ?? 'REQUEST_RECEIVED', correlationId: boundedCorrelation(correlationId), event: 'OIDC_CALLBACK_FAILED', cause: 'AUDIT', errorCode: startErrorCode(error) }))
      boundedError(response, 503, 'OIDC_UNAVAILABLE')
      return true
    }
    boundedError(response, 401, 'OIDC_CALLBACK_REJECTED')
  }
  return true
}
