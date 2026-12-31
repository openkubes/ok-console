import { IdentityError } from './localIdentity.mjs'
import { validateCsrf } from './session.mjs'
import { boundedCorrelation, startErrorCode } from '../diagnostics.mjs'
import { deliverIssuedSession, RESPONSE_FAILED, WITHDRAWN_REASON } from './issuedSession.mjs'
import { canonicalLocalAccess, KUBERNETES_LOCAL_PROFILE, STANDALONE_PROFILE } from '../deploymentPolicy.mjs'

// Authentication-assurance mode for the in-cluster Local profile (ok-kubernetes-dev).
//   client-cert (default): Local password + a pinned browser client certificate (a possession factor).
//   password-single-operator: Local password + server-side session only, for a trusted single-operator DEV
//     installation on a private endpoint. Default-off; a single-operator assertion is mandatory. A possession
//     factor (browser client certificate, WebAuthn or cluster OIDC) is required for any broader scope.
export const LOCAL_IDENTITY_ASSURANCE = Object.freeze({ clientCert: 'client-cert', passwordSingleOperator: 'password-single-operator' })

export const localIdentityAssurance = (env) => {
  const value = env.OK_CONSOLE_LOCAL_IDENTITY_ASSURANCE ?? LOCAL_IDENTITY_ASSURANCE.clientCert
  if (value !== LOCAL_IDENTITY_ASSURANCE.clientCert && value !== LOCAL_IDENTITY_ASSURANCE.passwordSingleOperator) throw new IdentityError()
  return value
}

export const localIdentityPeer = (env, socket) => env.OK_CONSOLE_PROFILE !== KUBERNETES_LOCAL_PROFILE ||
  // Fail closed: only the exact password-single-operator mode waives the client-certificate peer check.
  env.OK_CONSOLE_LOCAL_IDENTITY_ASSURANCE === LOCAL_IDENTITY_ASSURANCE.passwordSingleOperator ||
  (socket?.encrypted === true && socket.authorized === true &&
    socket.getPeerCertificate?.()?.fingerprint256?.replaceAll(':', '').toLowerCase() ===
      env.OK_CONSOLE_LOCAL_IDENTITY_CLIENT_SHA256)

const ROOT = '/api/console/v0/local-identity'
// Public operations authenticate by credential; every other operation requires a session.
// setup-status and setup (founder D3) exist only until the first Super Admin; setup authenticates by its single-use code.
const PUBLIC = new Set(['login', 'redeem', 'setup-status', 'setup'])
const OPERATIONS = new Set(['directory','login','initialize','create','list','disable','recover','enable','set-role','reset','redeem','change-password','policy','set-policy','credentials','revoke-credential',
  'mfa-enrol','mfa-confirm','reset-mfa','assignments','assign-access','revoke-access','setup-status','setup',
  'console-access','grant-console-access','revoke-console-access','resume-console-access','set-console-access-option','move-to-console',
  'start-native-onboarding','approve-native-onboarding','reject-native-onboarding','disable-native-access'])
// The only operations an enrolment-limited session (Local account without a confirmed TOTP factor) can call.
const ENROLMENT = new Set(['mfa-enrol', 'mfa-confirm'])
const READS = new Set(['list', 'policy', 'directory', 'assignments', 'setup-status', 'console-access'])
const REJECTION = JSON.stringify({ error: { code: 'LOCAL_IDENTITY_REJECTED', message: 'Local identity request could not be completed.' } })

export const createLocalIdentityHttp = ({ identity, sessions, expectedOrigin, audit = async () => {}, allowPeer = () => true, management = true, ready = async () => true }) => async ({ request, response, pathname, correlationId }) => {
  if (pathname !== ROOT && !pathname.startsWith(`${ROOT}/`)) return false
  const operation = pathname.slice(ROOT.length + 1)
  const method = READS.has(operation) ? 'GET' : 'POST'
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }
  try {
    if (!allowPeer(request.socket)) throw new IdentityError(403)
    if (!management && operation !== 'login') throw new IdentityError(404)
    if (!OPERATIONS.has(operation)) throw new IdentityError(404)
    if (request.method !== method) throw new IdentityError(405)
    if (method === 'POST' && request.headers.origin !== expectedOrigin) throw new IdentityError(403)
    let context
    if (!PUBLIC.has(operation)) {
      context = await sessions.resolve(request.headers.cookie, { touch: false, ...(ENROLMENT.has(operation) ? { enrolment: true } : {}) })
      if (!context) throw new IdentityError(401)
      if (method === 'POST' && !validateCsrf({ method, origin: request.headers.origin, expectedOrigin, token: request.headers['x-csrf-token'], context })) throw new IdentityError(403)
    }
    let input = {}
    if (method === 'POST') {
      if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new IdentityError(415)
      const chunks = []
      let size = 0
      for await (const chunk of request) {
        size += chunk.length
        // A Console access grant may name up to 50 clusters and 50 namespaces.
        if (size > (operation === 'grant-console-access' ? 16384 : 4096)) throw new IdentityError(413)
        chunks.push(chunk)
      }
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new IdentityError(400) }
      if (!input || Array.isArray(input) || typeof input !== 'object') throw new IdentityError(400)
    }
    if (operation === 'login') {
      if (!await ready()) throw new IdentityError()
      const issued = await identity.login(input, correlationId)
      // Past this point the credential was verified and the session audited LoginGranted.
      await deliverIssuedSession({
        response,
        write: () => {
          response.writeHead(200, { ...headers, 'Set-Cookie': [issued.cookie, issued.csrfCookie] })
          // An enrolment-limited session carries no projection: the client only enrols and then signs in again.
          response.end(JSON.stringify(issued.mfaEnrolmentRequired ? { mfaEnrolmentRequired: true } : issued.session))
        },
        revoke: () => sessions.revoke(issued.cookie, RESPONSE_FAILED),
        audit: () => audit({ method: 'Local', outcome: 'Revoked', cause: RESPONSE_FAILED, correlationId, reason: WITHDRAWN_REASON }),
        unavailable: () => {
          response.writeHead(503, headers)
          response.end(REJECTION)
        },
        log: (cause, error) => console.error(JSON.stringify({ correlationId: boundedCorrelation(correlationId), event: 'LOCAL_IDENTITY_FAILED', cause, errorCode: startErrorCode(error) })),
      })
    } else {
      if ((operation === 'setup' || operation === 'setup-status') && !await ready()) throw new IdentityError()
      const result = operation === 'redeem' ? await identity.redeem(input, correlationId)
        : operation === 'setup-status' ? { setupRequired: await identity.setupRequired() }
        : operation === 'setup' ? await identity.setup(input, correlationId)
        : operation === 'change-password' ? await identity.changePassword(context, input, correlationId)
        : operation === 'mfa-enrol' ? await identity.enrolMfa(context, correlationId)
        : operation === 'mfa-confirm' ? await identity.confirmMfa(context, input, correlationId)
        : await identity.manage(operation, context, input, correlationId)
      response.writeHead(200, headers)
      response.end(JSON.stringify(result))
    }
  } catch (error) {
    // A status line that already went out cannot be replaced; drop the connection instead.
    if (response.headersSent) {
      response.destroy?.()
      return true
    }
    response.writeHead(error instanceof IdentityError ? error.status : 503, headers)
    response.end(error instanceof IdentityError && error.code
      ? JSON.stringify({ error: { code: error.code, message: 'Local identity request could not be completed.' } }) : REJECTION)
  }
  return true
}

export const validateLocalIdentityProfile = (env) => {
  const canonical = canonicalLocalAccess(env)
  if (env.OK_CONSOLE_LOCAL_CANONICAL !== undefined && !canonical) throw new IdentityError()
  const enabled = env.OK_CONSOLE_LOCAL_IDENTITY_ENABLED
  if (enabled === undefined || enabled === 'false') return false
  if (enabled !== 'true') throw new IdentityError()
  if (env.OK_CONSOLE_LOCAL_IDENTITY_RECOVERY_ENABLED !== undefined && !['true','false'].includes(env.OK_CONSOLE_LOCAL_IDENTITY_RECOVERY_ENABLED)) throw new IdentityError()
  if (env.OK_CONSOLE_LOCAL_IDENTITY_RECOVERY_ENABLED === 'true' && env.OK_CONSOLE_LOCAL_ACCESS_MODE !== 'bootstrap') throw new IdentityError()
  let origin
  try { origin = new URL(env.OK_CONSOLE_ORIGIN) } catch { throw new IdentityError() }
  if (env.OK_CONSOLE_PROFILE === KUBERNETES_LOCAL_PROFILE) {
    if (env.NODE_ENV !== 'production' || !env.KUBERNETES_SERVICE_HOST || origin.protocol !== 'https:' ||
      origin.origin !== env.OK_CONSOLE_ORIGIN || env.OK_CONSOLE_SESSION_STORE_MODE !== 'postgres' ||
      env.OK_CONSOLE_OBSERVED_STATE_MODE !== 'openkubes' || !env.OK_CONSOLE_ENROLLMENT_FILE ||
      env.OK_CONSOLE_DEPLOYMENT_POLICY !== undefined || env.OK_CONSOLE_DEV_PROTOTYPE_ENABLED === 'true' ||
      env.OK_CONSOLE_BFF_ENABLE_FAILURE_INJECTION === 'true') throw new IdentityError()
    if (canonical) {
      if (env.OK_CONSOLE_OIDC_ENABLED !== 'true' || env.OK_CONSOLE_LOCAL_ACCESS_MODE !== 'breakglass' ||
          localIdentityAssurance(env) !== LOCAL_IDENTITY_ASSURANCE.passwordSingleOperator ||
          env.OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK === 'true' ||
          !env.OK_CONSOLE_LOCAL_POSTGRES_URL_FILE?.startsWith('/') ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(env.OK_CONSOLE_LOCAL_OPERATOR_ID ?? '')) throw new IdentityError()
    } else if ((env.OK_CONSOLE_LOCAL_ACCESS_MODE ?? 'disabled') !== 'disabled') throw new IdentityError()
    if (localIdentityAssurance(env) === LOCAL_IDENTITY_ASSURANCE.passwordSingleOperator) {
      // Trusted single-operator DEV: no browser client certificate. Default-off; the single-operator
      // assertion is mandatory and client-certificate material must be absent so this mode can never be
      // mistaken for the possession-factor profile.
      if (env.OK_CONSOLE_LOCAL_SINGLE_OPERATOR !== 'true' ||
        env.OK_CONSOLE_LOCAL_IDENTITY_CLIENT_CA_FILE !== undefined ||
        env.OK_CONSOLE_LOCAL_IDENTITY_CLIENT_SHA256 !== undefined) throw new IdentityError()
      return true
    }
    if (!env.OK_CONSOLE_LOCAL_IDENTITY_CLIENT_CA_FILE?.startsWith('/') ||
      !/^[a-f0-9]{64}$/.test(env.OK_CONSOLE_LOCAL_IDENTITY_CLIENT_SHA256 ?? '')) throw new IdentityError()
    return true
  }
  if (env.OK_CONSOLE_PROFILE === STANDALONE_PROFILE) {
    // Password + mandatory TOTP for every Local account (no client-certificate or single-operator modes), TLS to
    // PostgreSQL, no exceptional file-based access (the first administrator comes from bootstrap-admin) and no
    // read-only deployment policy (enrolment writes are part of signing in). OIDC may be enabled alongside.
    if (env.NODE_ENV !== 'production' || origin.protocol !== 'https:' || origin.origin !== env.OK_CONSOLE_ORIGIN ||
      env.OK_CONSOLE_SESSION_STORE_MODE !== 'postgres' || env.OK_CONSOLE_DEV_PROTOTYPE_ENABLED === 'true' ||
      env.OK_CONSOLE_BFF_ENABLE_FAILURE_INJECTION === 'true' || env.OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK === 'true' ||
      (env.OK_CONSOLE_LOCAL_ACCESS_MODE ?? 'disabled') !== 'disabled' || env.OK_CONSOLE_LOCAL_IDENTITY_RECOVERY_ENABLED === 'true' ||
      env.OK_CONSOLE_DEPLOYMENT_POLICY !== undefined || env.OK_CONSOLE_LOCAL_IDENTITY_ASSURANCE !== undefined ||
      env.OK_CONSOLE_LOCAL_SINGLE_OPERATOR !== undefined || env.OK_CONSOLE_LOCAL_IDENTITY_CLIENT_SHA256 !== undefined ||
      env.OK_CONSOLE_LOCAL_IDENTITY_CLIENT_CA_FILE !== undefined) throw new IdentityError()
    return true
  }
  if (env.OK_CONSOLE_PROFILE !== 'ok-local' || env.NODE_ENV !== 'development'
    || env.OK_CONSOLE_SESSION_STORE_MODE !== 'postgres' || env.OK_CONSOLE_DEV_PROTOTYPE_ENABLED === 'true'
    || env.OK_CONSOLE_BFF_ENABLE_FAILURE_INJECTION === 'true'
    || !['127.0.0.1','::1'].includes(env.OK_CONSOLE_BFF_HOST)
    || origin.protocol !== 'https:' || !['127.0.0.1','[::1]'].includes(origin.hostname)
    || origin.origin !== env.OK_CONSOLE_ORIGIN
    || origin.hostname.replaceAll('[','').replaceAll(']','') !== env.OK_CONSOLE_BFF_HOST
    || Number(origin.port || 443) !== Number(env.OK_CONSOLE_BFF_PORT ?? 8787)
    || env.KUBERNETES_SERVICE_HOST !== undefined) throw new IdentityError()
  return true
}
