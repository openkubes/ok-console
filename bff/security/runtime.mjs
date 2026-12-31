import { randomUUID } from 'node:crypto'
import { loadAccessProfile } from '../../access-gateway/profile.mjs'
import { createGatewayConsoleAdapter } from '../accessGateway/console.mjs'
import { createLocalGatewayStore } from '../accessGateway/store.mjs'
import { createEnrollmentHttp } from '../enrollment/http.mjs'
import { createEnrollmentProjection } from '../enrollment/project.mjs'
import { createOutboundReceiver } from '../enrollment/outbound.mjs'
import { enrollmentSettings, REGISTRATION_PERMISSION } from '../enrollment/settings.mjs'
import { createEnrollmentStore } from '../enrollment/store.mjs'
import { createKubeconfigService } from '../kubeconfig/http.mjs'
import { parseProfileDocument, readProfileDocument } from '../kubeconfig/profiles.mjs'
import { createLiveProfiles } from '../nativeAccess/liveProfiles.mjs'
import { createOnboarding } from '../nativeAccess/onboarding.mjs'
import { createOnboardingStore } from '../nativeAccess/onboardingStore.mjs'
import { createIssuerRegistry, writerProfileOf } from '../nativeAccess/issuer.mjs'
import { createIssuerCustody } from '../nativeAccess/custody.mjs'
import { createAccessAssignments } from '../accessAssignments/service.mjs'
import { protectedNamespacesFrom } from '../accessAssignments/protectedNamespaces.mjs'
import { createAssignmentStore } from '../accessAssignments/store.mjs'
import { NATIVE_KUBECONFIG_PERMISSION, createNativeAccess } from '../nativeAccess/service.mjs'
import { createNativeStore, nativeLocksReady } from '../nativeAccess/store.mjs'
import { startErrorCode } from '../diagnostics.mjs'
import { classifyPgError } from './pgFailure.mjs'
import { LocalIdentity, ordinaryThrottlePool } from './localIdentity.mjs'
import { unattendedBootstrap } from './unattendedBootstrap.mjs'
import { hostname } from 'node:os'
import { createLocalIdentityHttp, localIdentityPeer, validateLocalIdentityProfile, localIdentityAssurance, LOCAL_IDENTITY_ASSURANCE } from './localIdentityHttp.mjs'
import { canonicalLocalAccess, KUBERNETES_LOCAL_PROFILE, STANDALONE_PROFILE } from '../deploymentPolicy.mjs'
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import pg from 'pg'
import { pgQuery } from './pgFailure.mjs'
import { SessionEnvelopeCodec } from './envelope.mjs'
import { createLocalAccessVerifier, PostgresLocalAccessAudit, PostgresLocalAccessThrottle } from './localAccess.mjs'
import { PostgresAuthenticationAudit } from './authenticationAudit.mjs'
import { createLocalAccessHttpHandler } from './localAccessHttp.mjs'
import { createKdf } from './kdf.mjs'
import { createOidcHttpHandler, createOidcProtocolClient, createStaticOidcIdentityMapper } from './oidc.mjs'
import { PostgresOidcTransactionStore } from './oidcTransactionStore.mjs'
import { createSecuritySettingsHandler } from './securitySettingsHttp.mjs'
import { createPlatformSettingsHandler, createPlatformSettingsStore } from '../platformSettings.mjs'
import { resolveEnabledAddOns } from '../addOns.mjs'
import { createSecurityPolicyStore } from './securityPolicyStore.mjs'
import { isOrdinarySession, loadSecurityPolicy, securityLifetimesFor, securityPolicyAllows, settingsPermission } from './securityPolicy.mjs'
import { PostgresSessionStore } from './postgresSessionStore.mjs'
import { sessionMeetsRequiredAmr, validateSessionCreationInput, validSessionString } from './session.mjs'
import { federatedEntries, nativeEntries } from './directory.mjs'
import { gatewayAssignment, nativeAssignments, ownEntries, UNRESTRICTED_INVENTORY } from './assignments.mjs'
import { createKubernetesDecisions } from './kubernetesDecisions.mjs'
import { VISIBILITY_PERMISSION, localHostClusterId } from '../clusterVisibility.mjs'
import { createConsoleAccess } from '../consoleAccess/service.mjs'
import { createConsoleAccessStore } from '../consoleAccess/store.mjs'

const { Pool } = pg
const MAX_SECRET_FILE_BYTES = 64 * 1_024
const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/
const BASE64_32_BYTE_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/

export class SessionRuntimeConfigurationError extends Error {
  constructor(message) {
    super(message)
    this.name = 'SessionRuntimeConfigurationError'
  }
}

const validatePrototypeRuntime = (env) => {
  if (env.OK_CONSOLE_DEV_PROTOTYPE_ENABLED !== 'true') {
    throw new SessionRuntimeConfigurationError('A disabled session runtime requires OK_CONSOLE_DEV_PROTOTYPE_ENABLED=true.')
  }

  const host = env.OK_CONSOLE_BFF_HOST ?? '127.0.0.1'
  const disposableLocalClusterAcknowledged = env.OK_CONSOLE_DISPOSABLE_LOCAL_CLUSTER_ACKNOWLEDGED === 'true'
  if (!['127.0.0.1', '::1', 'localhost'].includes(host) && !disposableLocalClusterAcknowledged) {
    throw new SessionRuntimeConfigurationError('The prototype BFF host must be 127.0.0.1, ::1, or localhost.')
  }
  if (env.NODE_ENV === 'production' && !disposableLocalClusterAcknowledged) {
    throw new SessionRuntimeConfigurationError('The prototype runtime cannot use NODE_ENV=production without OK_CONSOLE_DISPOSABLE_LOCAL_CLUSTER_ACKNOWLEDGED=true.')
  }
}

const required = (env, name) => {
  const value = env[name]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SessionRuntimeConfigurationError(`${name} is required for the PostgreSQL session runtime.`)
  }
  return value.trim()
}

const boundedInteger = (env, name, fallback, minimum, maximum) => {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!/^[0-9]+$/.test(raw) || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new SessionRuntimeConfigurationError(`${name} must be an integer between ${minimum} and ${maximum}.`)
  }
  return value
}

const secretFile = async (filename, label, fileReader) => {
  if (!path.isAbsolute(filename)) {
    throw new SessionRuntimeConfigurationError(`${label} must reference an absolute file path.`)
  }
  let content
  try {
    content = await fileReader(filename)
  } catch {
    throw new SessionRuntimeConfigurationError(`${label} could not be read.`)
  }
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content)
  if (bytes.length === 0 || bytes.length > MAX_SECRET_FILE_BYTES) {
    throw new SessionRuntimeConfigurationError(`${label} has an invalid size.`)
  }
  return bytes.toString('utf8').trim()
}

const exactRevision = (expected) => async ({ revision }) => {
  const actual = Buffer.from(String(revision ?? ''))
  const reference = Buffer.from(expected)
  return actual.length === reference.length && timingSafeEqual(actual, reference)
}

const parseOrigin = (value) => {
  let origin
  try {
    origin = new URL(value)
  } catch {
    throw new SessionRuntimeConfigurationError('OK_CONSOLE_ORIGIN must be an exact HTTPS origin.')
  }
  if (origin.protocol !== 'https:' || origin.origin !== value || origin.username || origin.password || origin.pathname !== '/') {
    throw new SessionRuntimeConfigurationError('OK_CONSOLE_ORIGIN must be an exact HTTPS origin.')
  }
  return origin.origin
}

const parseDatabaseUrl = (value, allowInsecureLoopback) => {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new SessionRuntimeConfigurationError('The PostgreSQL connection secret is invalid.')
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hash) {
    throw new SessionRuntimeConfigurationError('The PostgreSQL connection secret is invalid.')
  }
  for (const key of url.searchParams.keys()) {
    if (key.toLowerCase().startsWith('ssl')) {
      throw new SessionRuntimeConfigurationError('PostgreSQL TLS is configured only through the trusted runtime profile.')
    }
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (allowInsecureLoopback && !loopback) {
    throw new SessionRuntimeConfigurationError('Insecure PostgreSQL transport is restricted to loopback development.')
  }
  return url.toString()
}

// The Console's own PostgreSQL connection (URL secret file, TLS CA or loopback-only plaintext). Also used by the
// attended bootstrap-admin command inside the Console pod, so it connects exactly as the runtime does.
export const postgresConnection = async (env, fileReader = readFile) => {
  const allowInsecureLoopback = env.OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK === 'true'
  const connectionString = parseDatabaseUrl(
    await secretFile(required(env, 'OK_CONSOLE_POSTGRES_URL_FILE'), 'OK_CONSOLE_POSTGRES_URL_FILE', fileReader), allowInsecureLoopback)
  const ssl = allowInsecureLoopback
    ? false
    : { ca: await secretFile(required(env, 'OK_CONSOLE_POSTGRES_CA_FILE'), 'OK_CONSOLE_POSTGRES_CA_FILE', fileReader), rejectUnauthorized: true }
  return { connectionString, ssl }
}

const parseEnvelopeKeys = (content, primaryKeyId) => {
  let keys
  try {
    keys = JSON.parse(content)
  } catch {
    throw new SessionRuntimeConfigurationError('The session envelope key file is invalid.')
  }
  if (!keys || Array.isArray(keys) || typeof keys !== 'object') {
    throw new SessionRuntimeConfigurationError('The session envelope key file is invalid.')
  }
  const entries = Object.entries(keys)
  if (entries.length < 1 || entries.length > 8 || !entries.every(([id, value]) => KEY_ID_PATTERN.test(id)
    && typeof value === 'string' && BASE64_32_BYTE_KEY_PATTERN.test(value) && Buffer.from(value, 'base64').length === 32)) {
    throw new SessionRuntimeConfigurationError('The session envelope key file is invalid.')
  }
  if (!Object.hasOwn(keys, primaryKeyId)) {
    throw new SessionRuntimeConfigurationError('The primary session envelope key is not present in the key file.')
  }
  return keys
}

const exactHttpsUrl = (value, label) => {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new SessionRuntimeConfigurationError(`${label} must be an exact HTTPS URL.`)
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.href !== value) {
    throw new SessionRuntimeConfigurationError(`${label} must be an exact HTTPS URL.`)
  }
  return url.href
}

const localRedirect = (value, expectedOrigin) => {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')
    || [...value].some((character) => character.charCodeAt(0) < 32)) {
    throw new SessionRuntimeConfigurationError('OK_CONSOLE_OIDC_SUCCESS_REDIRECT must be a local absolute path.')
  }
  const parsed = new URL(value, expectedOrigin)
  if (parsed.origin !== expectedOrigin) {
    throw new SessionRuntimeConfigurationError('OK_CONSOLE_OIDC_SUCCESS_REDIRECT must be a local absolute path.')
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`
}

const parseIdentityMappings = (content, providerId, environmentId) => {
  let document
  try {
    document = JSON.parse(content)
  } catch {
    throw new SessionRuntimeConfigurationError('The OIDC subject mapping file is invalid.')
  }
  if (!document || document.version !== 'v1' || !Array.isArray(document.subjects)
    || document.subjects.length < 1 || document.subjects.length > 10_000) {
    throw new SessionRuntimeConfigurationError('The OIDC subject mapping file is invalid.')
  }
  const seen = new Set()
  try {
    for (const mapping of document.subjects) {
      if (!mapping || !validSessionString(mapping.providerSubject) || seen.has(mapping.providerSubject)) throw new Error()
      seen.add(mapping.providerSubject)
      validateSessionCreationInput({
        subject: {
          id: mapping.identityId,
          providerId,
          subjectId: mapping.providerSubject,
          displayName: mapping.displayName,
          method: 'OIDC',
          assurance: mapping.assurance,
        },
        scope: { environmentId, tenantIds: mapping.tenantIds },
        permissions: mapping.permissions,
      })
    }
  } catch {
    throw new SessionRuntimeConfigurationError('The OIDC subject mapping file is invalid.')
  }
  return document.subjects
}

const parseLocalAccounts = (content, mode, environmentId) => {
  let document
  try { document = JSON.parse(content) } catch { throw new SessionRuntimeConfigurationError('The local-access account file is invalid.') }
  if (!document || document.version !== 'v1' || !Array.isArray(document.accounts)
    || document.accounts.length < 1 || document.accounts.length > 32) {
    throw new SessionRuntimeConfigurationError('The local-access account file is invalid.')
  }
  const seen = new Set()
  try {
    for (const account of document.accounts) {
      const normalized = account.username.normalize('NFKC').trim().toLowerCase()
      if (!validSessionString(normalized) || seen.has(normalized) || account.environmentId !== environmentId
        || typeof account.enabled !== 'boolean' || !/^[A-Za-z0-9+/]{22}==$/.test(account.salt)
        || !BASE64_32_BYTE_KEY_PATTERN.test(account.verifier)) throw new Error()
      seen.add(normalized)
      validateSessionCreationInput({
        subject: { id: account.identityId, providerId: 'local', subjectId: account.username, displayName: account.displayName, method: mode, assurance: ['Password', 'ExceptionalAccess'] },
        scope: { environmentId, tenantIds: account.tenantIds }, permissions: account.permissions,
      })
    }
  } catch { throw new SessionRuntimeConfigurationError('The local-access account file is invalid.') }
  return document.accounts
}

// A session is honoured only while the server-side mode still enables the method that issued it,
// so a rollback to bootstrap-only rejects earlier OIDC and break-glass sessions even if the
// session epoch is left unchanged. Epoch rotation remains the operator's defense in depth.
export const allowedSessionMethods = (env, ordinaryLocal) => {
  const localAccessMode = env.OK_CONSOLE_LOCAL_ACCESS_MODE ?? 'disabled'
  return [
    ...(env.OK_CONSOLE_OIDC_ENABLED === 'true' ? ['OIDC'] : []),
    ...(localAccessMode === 'breakglass' ? ['BreakGlass'] : []),
    ...(localAccessMode === 'bootstrap' ? ['Bootstrap'] : []),
    ...(ordinaryLocal ? ['Local'] : []),
  ]
}

export const createSessionRuntime = async ({
  env = process.env,
  fixtureOidcSessions = false,
  readCatalogue,
  fileReader = readFile,
  poolFactory = (configuration) => new Pool(configuration),
  storeFactory = (configuration) => new PostgresSessionStore(configuration),
  transactionStoreFactory = (configuration) => new PostgresOidcTransactionStore(configuration),
  oidcProtocolFactory = createOidcProtocolClient,
  throttleFactory = (configuration) => new PostgresLocalAccessThrottle(configuration),
  auditFactory = (configuration) => new PostgresLocalAccessAudit(configuration),
  authenticationAuditFactory = (configuration) => new PostgresAuthenticationAudit(configuration),
  clock = () => Date.now(),
} = {}) => {
  const ordinaryLocal = validateLocalIdentityProfile(env)
  const kubernetesLocal = ordinaryLocal && env.OK_CONSOLE_PROFILE === KUBERNETES_LOCAL_PROFILE
  const canonicalLocal = canonicalLocalAccess(env)
  const isolatedLocal = kubernetesLocal && !canonicalLocal
  const allowLocalPeer = socket => localIdentityPeer(env, socket)
  let identity
  const kdfs = []
  const mode = env.OK_CONSOLE_SESSION_STORE_MODE ?? 'disabled'
  // The App Catalog add-on (OK_CONSOLE_ADDONS) needs its tables and the Super Admin sources permission.
  const appCatalogEnabled = resolveEnabledAddOns(env).includes('app-catalog')
  const requiredAmr = env.OK_CONSOLE_OIDC_REQUIRED_AMR === undefined ? [] : env.OK_CONSOLE_OIDC_REQUIRED_AMR.split(',')
  const securityPolicy = loadSecurityPolicy(env, { ordinaryLocal, requiredAmr, fixtureOidcSessions })
  const profileFile = env.OK_CONSOLE_KUBECONFIG_PROFILES_FILE
  const accessFile = env.OK_CONSOLE_LOCAL_GATEWAY_PROFILE_FILE
  if (isolatedLocal && profileFile !== undefined) {
    throw new SessionRuntimeConfigurationError('The Kubernetes Local profile supports the bounded Local gateway only.')
  }
  const accessEnabled = accessFile !== undefined && ordinaryLocal && env.OK_CONSOLE_DEPLOYMENT_POLICY === undefined &&
    env.OK_CONSOLE_ENROLLMENT_FILE !== undefined && env.OK_CONSOLE_OBSERVED_STATE_MODE === 'openkubes'
  // Registered clusters need live enrollment; the Local Cluster needs the primary source pinned to its kube-system UID.
  if (profileFile !== undefined && (mode !== 'postgres' || env.OK_CONSOLE_OBSERVED_STATE_MODE !== 'openkubes' ||
      (env.OK_CONSOLE_ENROLLMENT_FILE === undefined && !env.OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID) ||
      env.OK_CONSOLE_DEV_PROTOTYPE_ENABLED === 'true' || fixtureOidcSessions)) {
    throw new SessionRuntimeConfigurationError('Kubeconfig access profiles require live enrollment or a pinned Local Cluster, and PostgreSQL sessions.')
  }
  if (mode === 'disabled') {
    if ((env.OK_CONSOLE_LOCAL_ACCESS_MODE ?? 'disabled') !== 'disabled') {
      throw new SessionRuntimeConfigurationError('Exceptional local access requires the PostgreSQL session runtime.')
    }
    if ((env.OK_CONSOLE_OBSERVED_STATE_MODE ?? 'fixture') !== 'fixture') {
      throw new SessionRuntimeConfigurationError('A non-fixture observed-state source requires the PostgreSQL session runtime.')
    }
    validatePrototypeRuntime(env)
    return { mode, prototypeEnabled: true, sessionStore: null, expectedOrigin: undefined, authorizer: undefined, oidcHandler: null, localAccessHandler: null, ready: async () => true, close: async () => {} }
  }
  if (mode !== 'postgres') {
    throw new SessionRuntimeConfigurationError('OK_CONSOLE_SESSION_STORE_MODE must be disabled or postgres.')
  }
  if (!['fixture', 'openkubes'].includes(env.OK_CONSOLE_OBSERVED_STATE_MODE)) {
    throw new SessionRuntimeConfigurationError('OK_CONSOLE_OBSERVED_STATE_MODE must be explicitly set to fixture or openkubes for the PostgreSQL session runtime.')
  }

  const expectedOrigin = parseOrigin(required(env, 'OK_CONSOLE_ORIGIN'))
  const environmentId = required(env, 'OK_CONSOLE_ENVIRONMENT_ID')
  const tenantId = required(env, 'OK_CONSOLE_TENANT_ID')
  const deploymentEpoch = required(env, 'OK_CONSOLE_SESSION_EPOCH')
  const authorizationRevision = required(env, 'OK_CONSOLE_AUTHORIZATION_REVISION')
  const oidcTransactionEpoch = securityPolicy
    ? createHash('sha256').update(JSON.stringify([securityPolicy.revision, deploymentEpoch])).digest('hex') : deploymentEpoch
  // ADR-046 amendment (final access model): the central protected-namespace list (Developer assignment targets only).
  let protectedNamespaces
  try { protectedNamespaces = protectedNamespacesFrom(env) } catch { throw new SessionRuntimeConfigurationError('OK_CONSOLE_PROTECTED_NAMESPACES is invalid.') }
  const primaryKeyId = required(env, 'OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID')
  if (!KEY_ID_PATTERN.test(primaryKeyId)) throw new SessionRuntimeConfigurationError('The primary session envelope key ID is invalid.')

  const { connectionString, ssl } = await postgresConnection(env, fileReader)
  if (fixtureOidcSessions) {
    const database = new URL(connectionString)
    if (database.hostname !== '127.0.0.1' || database.search || !database.port) {
      throw new SessionRuntimeConfigurationError('Fixture investigations require a literal loopback PostgreSQL URL with an explicit port and no query options.')
    }
  }
  const keys = parseEnvelopeKeys(
    await secretFile(required(env, 'OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE'), 'OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE', fileReader),
    primaryKeyId,
  )
  const codec = new SessionEnvelopeCodec({ primaryKeyId, keys })

  const statementTimeout = boundedInteger(env, 'OK_CONSOLE_POSTGRES_STATEMENT_TIMEOUT_MS', 5_000, 250, 60_000)
  const queryTimeout = boundedInteger(env, 'OK_CONSOLE_POSTGRES_QUERY_TIMEOUT_MS', statementTimeout + 1_000, 250, 61_000)
  if (queryTimeout <= statementTimeout) {
    throw new SessionRuntimeConfigurationError('OK_CONSOLE_POSTGRES_QUERY_TIMEOUT_MS must be greater than OK_CONSOLE_POSTGRES_STATEMENT_TIMEOUT_MS.')
  }
  const poolOptions = {
    ssl,
    max: boundedInteger(env, 'OK_CONSOLE_POSTGRES_POOL_MAX', 10, 1, 50),
    connectionTimeoutMillis: boundedInteger(env, 'OK_CONSOLE_POSTGRES_CONNECT_TIMEOUT_MS', 5_000, 250, 60_000),
    idleTimeoutMillis: boundedInteger(env, 'OK_CONSOLE_POSTGRES_IDLE_TIMEOUT_MS', 30_000, 1_000, 300_000),
    query_timeout: queryTimeout,
    statement_timeout: statementTimeout,
  }
  // Optional: authentication methods every OIDC sign-in must prove in its signed ID token, e.g. "pwd,otp". Enforced at
  // sign-in and on every persisted OIDC session (sessionMeetsRequiredAmr), including sessions created before.
  if (requiredAmr.length > 8 || requiredAmr.some(value => !/^[A-Za-z0-9_-]{1,32}$/.test(value))) {
    throw new SessionRuntimeConfigurationError('OK_CONSOLE_OIDC_REQUIRED_AMR must list one to eight authentication methods.')
  }
  const pool = poolFactory({ ...poolOptions, connectionString })
  let localPool = pool
  const securityPolicyStore = createSecurityPolicyStore({ floor: securityPolicy, pool, environmentId, tenantId, deploymentEpoch })
  pool.on?.('error', error => {
    console.error(JSON.stringify({ event: 'PG_POOL_FAILED', errorCode: startErrorCode(classifyPgError(error)) }))
  })
  const allowedMethods = fixtureOidcSessions ? ['OIDC'] : allowedSessionMethods(env, ordinaryLocal)
  let sessionStore
  try {
    if (securityPolicy?.management === 'console') await securityPolicyStore.current()
    sessionStore = storeFactory({
      pool,
      codec,
      deploymentEpoch,
      allowedMethods,
      ...(securityPolicy ? {
        lifetimesFor: (method, revision, policy) => securityLifetimesFor(policy, method, revision),
        getSecurityPolicy: securityPolicyStore.current,
      } : {}),
      authorizationRevisionValidator: async (input) => {
        if (ordinaryLocal && input.revision.startsWith('local:')) {
          return identity.current({ subject: { id: input.subjectId, method: 'Local' }, authorizationRevision: input.revision })
        }
        return exactRevision(authorizationRevision)(input)
      },
      // options.enrolment is set only by the Local MFA enrolment operations (localIdentityHttp.mjs).
      contextValidator: async (context, database, options) => (!isOrdinarySession(context.subject.method)
        || securityPolicyAllows(await securityPolicyStore.current(database), context))
        && sessionMeetsRequiredAmr(context, requiredAmr)
        && (context.subject.method !== 'Local' || Boolean(ordinaryLocal && identity && await identity.current(context, database, options))),
    })
  } catch (error) {
    await pool.end().catch(() => {})
    throw error
  }
  const authorizationRequest = (permission) => ({ permission, environmentId, tenantId })
  // UAM-1 M1 (ADR-Platform-052): Console resource access grants, managed by Super Admins in the Console (PostgreSQL,
  // audited) and read for every decision, so they apply without a restart. The federated directory records every
  // verified OIDC sign-in. A database without migration 033 grants nothing and keeps the v1.2.7 behaviour.
  const consoleAccessStore = createConsoleAccessStore(pool, { environmentId, tenantId })
  const consoleAccess = createConsoleAccess({
    store: consoleAccessStore,
    providerId: env.OK_CONSOLE_OIDC_ENABLED === 'true' ? env.OK_CONSOLE_OIDC_PROVIDER_ID : undefined,
    configured: () => directoryFederated,
    tenantId,
    visibilityPermission: VISIBILITY_PERMISSION,
    // UAM-1 M6: Native Access of every kind (file, Console-owned, Local Gateway) is keyed by the configured identity, so
    // an entry holding any stays in subjects.json. Read at call time: the list is wired after cluster profiles load.
    assignedIdentities: async () => new Set((await assignments()).filter(item => item.method === 'OIDC').map(item => item.identityId)),
    localAccounts: async () => {
      if (!ordinaryLocal || !identity) return []
      const { rows } = await localPool.query('SELECT id, username, enabled FROM ok_identity.accounts ORDER BY username LIMIT 1000')
      return rows.map(row => ({ id: row.id, username: row.username, enabled: row.enabled }))
    },
  })
  sessionStore.consoleAccessGrants = subject => consoleAccess.grantsFor(subject)
  // v1.2.7 visibility.all: the private ClusterList gate (display rows in bff/clusterVisibility.mjs). It reads the context
  // of the session resolution that produced the decision, never changes that decision and grants nothing beyond the
  // display block. Set by the OIDC configuration below; without OIDC no session can pass it.
  let visibilityOidc = null
  const visibilityGate = async (context) => {
    // UAM-1 M2 (ADR-Platform-052 D7): the per-user See all clusters option, set by a Super Admin for a Local or
    // federated user and read for every gated request (paused with Console access after a database recovery). The
    // caller already passed clusters.read for this request. The v1.2.7 mapping path below is unchanged.
    if (['Local', 'OIDC'].includes(context?.subject?.method) && !context.permissions.includes(UNRESTRICTED_INVENTORY) &&
      !context.authorizationRevision?.startsWith('local-mfa:') &&
      await consoleAccess.seeAllClustersFor(context.subject).catch(() => false)) return { status: 'available' }
    if (context?.subject?.method !== 'OIDC' || !context.permissions.includes(VISIBILITY_PERMISSION) ||
      context.permissions.includes(UNRESTRICTED_INVENTORY)) return undefined
    // Only the issuer recorded from this session's validated ID token counts; no fallback, no backfill.
    if (!visibilityOidc || context.authenticatedIssuer !== visibilityOidc.issuer ||
      context.subject.providerId !== visibilityOidc.providerId) return { status: 'unavailable', reason: 'signInRequired' }
    // The mounted mapping is read for every gated request, as for OKAI and Settings: a withdrawn grant, subject,
    // identity, tenant or clusters.read prerequisite ends the rows once the file is projected, without a new rollout.
    try {
      const current = parseIdentityMappings(await secretFile(required(env, 'OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE'),
        'OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE', fileReader), visibilityOidc.providerId, environmentId)
      const mapping = current.find(item => item.providerSubject === context.subject.subjectId)
      if (mapping?.identityId === context.subject.id && mapping.tenantIds.includes(tenantId) &&
          mapping.permissions.includes(VISIBILITY_PERMISSION) && mapping.permissions.includes('clusters.read')) return { status: 'available' }
    } catch { /* A missing, unreadable or malformed mapping shows no rows. */ }
    return { status: 'unavailable', reason: 'notAuthorized' }
  }
  const authorizer = async ({ request, permission, touch, visibility }) => {
    const cookie = request.headers.cookie
    const input = authorizationRequest(permission)
    if (visibility === true && touch === undefined) {
      // Exactly the call authorize() makes; its context is kept only for the gate.
      const { decision, context } = await sessionStore.authorizeContext(cookie, input, { touch: true })
      if (!decision.allowed || !context) return decision
      const gate = await visibilityGate(context).catch(() => ({ status: 'unavailable', reason: 'notAuthorized' }))
      return gate ? { ...decision, visibility: gate } : decision
    }
    if (touch === undefined) return sessionStore.authorize(cookie, input)
    const { decision, context } = await sessionStore.authorizeContext(cookie, input, { touch })
    return { ...decision, sessionId: context?.sessionId }
  }
  // A mounted mapping can revoke a grant before the next rollout. Never
  // elevate an old session if a new grant appears in the projected file.
  const currentOkai = async pending => {
    const value = await pending
    const { context } = value
    if (env.OK_CONSOLE_OKAI_ENABLED !== 'true' || context?.subject.method !== 'OIDC') return value
    try {
      const current = parseIdentityMappings(await secretFile(required(env, 'OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE'),
        'OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE', fileReader), env.OK_CONSOLE_OIDC_PROVIDER_ID, environmentId)
      const mapping = current.find(m => m.providerSubject === context.subject.subjectId)
      if (mapping?.identityId === context.subject.id && mapping.tenantIds.includes(tenantId) &&
          context.permissions.every(permission => mapping.permissions.includes(permission))) return value
    } catch { /* Missing or malformed mapping denies this operation. */ }
    return { decision: { allowed: false, reason: 'PERMISSION_DENIED' } }
  }
  const investigationAuthorizer = ({ request, starting }) => currentOkai(sessionStore.authorizeContext(
    request.headers.cookie,
    authorizationRequest('evidence.read'),
    // R1: investigations are not assignment-scoped yet, so they require unrestricted inventory visibility (fail closed).
    { additionalPermissions: starting ? ['clusters.read', UNRESTRICTED_INVENTORY] : [UNRESTRICTED_INVENTORY] },
  ))
  const securitySettingsHandler = securityPolicy ? createSecuritySettingsHandler({
    floor: securityPolicy, store: securityPolicyStore, identity: () => identity, expectedOrigin, oidcProvider: env.OK_CONSOLE_OIDC_PROVIDER_ID,
    authorize: async request => {
      const value = await sessionStore.authorizeContext(request.headers.cookie, authorizationRequest(settingsPermission))
      if (value.context?.subject.method !== 'OIDC') return value
      try {
        const mappings = parseIdentityMappings(await secretFile(required(env, 'OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE'),
          'OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE', fileReader), env.OK_CONSOLE_OIDC_PROVIDER_ID, environmentId)
        const subject = value.context.subject
        const mapped = mappings.find(item => item.providerSubject === subject.subjectId)
        if (mapped?.identityId === subject.id && mapped.permissions.includes(settingsPermission) && mapped.tenantIds.includes(tenantId)) return value
      } catch { /* Missing or invalid mapping denies Settings access. */ }
      return { decision: { allowed: false } }
    },
  }) : null
  // Console v1.2.4 WP02: platform settings (Show Virtual Machines), stored in this Console's database.
  const platformSettings = createPlatformSettingsStore({ pool, environmentId, tenantId })
  const platformSettingsHandler = createPlatformSettingsHandler({ store: platformSettings, identity: () => identity, expectedOrigin,
    authorize: (request, permission) => sessionStore.authorizeContext(request.headers.cookie, authorizationRequest(permission)) })
  let oidcHandler = null
  let enrollment = null
  let kubeconfig = null
  let nativeAccess = null
  // App Catalog M2: the native personal-access surface (personal mapping, per-operation token, UID-scoped anchor delete).
  let nativePersonal = null
  let localGateway = null
  // R1 assignment entries: native account mappings (startup configuration) + the Local Gateway operator (re-read per call).
  let assignments = async () => []
  let decisions = async () => () => false
  // ADR-046 amendment (GitOps optional, I2a): Console-owned access assignments (Super Admin, Local identity surface).
  let accessAssignments = null
  // UAM-3a: attended onboarding of Console-managed Native Access profiles (wired with the native runtime).
  let onboarding = null
  let writers = null
  let enrollmentOidc
  let authenticationAudit = null
  let authenticationAuditPepper
  // Read-only user directory projections (configuration, never secrets): see LocalIdentity 'directory'.
  let directoryFederated = []
  let directoryKubernetesAccounts = []
  if (env.OK_CONSOLE_OIDC_ENABLED === 'true') {
    try {
      const providerId = required(env, 'OK_CONSOLE_OIDC_PROVIDER_ID')
      const issuer = exactHttpsUrl(required(env, 'OK_CONSOLE_OIDC_ISSUER'), 'OK_CONSOLE_OIDC_ISSUER')
      const clientId = required(env, 'OK_CONSOLE_OIDC_CLIENT_ID')
      const clientSecret = await secretFile(required(env, 'OK_CONSOLE_OIDC_CLIENT_SECRET_FILE'), 'OK_CONSOLE_OIDC_CLIENT_SECRET_FILE', fileReader)
      const subjects = parseIdentityMappings(
        await secretFile(required(env, 'OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE'), 'OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE', fileReader),
        providerId,
        environmentId,
      )
      directoryFederated = federatedEntries(subjects, { providerId, environmentId })
      visibilityOidc = { issuer, providerId }
      const redirectUri = `${expectedOrigin}/api/console/v0/auth/oidc/callback`
      const successRedirect = localRedirect(env.OK_CONSOLE_OIDC_SUCCESS_REDIRECT ?? '/', expectedOrigin)
      const discover = () => oidcProtocolFactory({
        issuer,
        clientId,
        clientSecret,
        timeoutSeconds: boundedInteger(env, 'OK_CONSOLE_OIDC_TIMEOUT_SECONDS', 5, 1, 30),
        requiredAmr,
      })
      const protocol = await discover().catch((error) => { if (!ordinaryLocal || canonicalLocal) throw error; return null })
      const auditPepper = await secretFile(required(env, 'OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE'), 'OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE', fileReader)
      if (!BASE64_32_BYTE_KEY_PATTERN.test(auditPepper)) throw new SessionRuntimeConfigurationError('The authentication audit pepper file is invalid.')
      authenticationAuditPepper = Buffer.from(auditPepper, 'base64')
      authenticationAudit = authenticationAuditFactory({ pool, pepper: authenticationAuditPepper })
      const transactionStore = transactionStoreFactory({ pool, codec, deploymentEpoch: oidcTransactionEpoch })
      // UAM-1: configuration-mapped subjects sign in exactly as before; every other verified subject is recorded in the
      // directory and signs in once a Super Admin has granted it Console access.
      const staticMapper = createStaticOidcIdentityMapper({ providerId, environmentId, authorizationRevision, subjects })
      const identityMapper = consoleAccess.signInMapper({
        mapped: staticMapper,
        environmentId, tenantId, authorizationRevision,
        log: error => console.error(JSON.stringify({ event: 'FEDERATED_DIRECTORY_WRITE_FAILED', errorCode: startErrorCode(classifyPgError(error)) })),
        // UAM-3a D1: read at sign-in time (the assignment service is wired after the cluster profiles load).
        nativeAccessHeld: subject => accessAssignments?.holdsNativeAccess(subject) ?? false,
        nativePermission: NATIVE_KUBECONFIG_PERMISSION,
      })
      // Cluster registration (terminal client) keeps the v1.2.7 rule: only configuration-mapped subjects with
      // clusters.register; Console access grants never authorize a registration.
      if (protocol) enrollmentOidc = { issuer, identityMapper: staticMapper }
      const createHandler = protocol => createOidcHttpHandler({
        protocol,
        transactionStore,
        sessionStore,
        identityMapper,
        securityReauthentication: securityPolicy?.management === 'console' ? securitySettingsHandler : null,
        policyRevision: securityPolicy ? async () => (await securityPolicyStore.current()).revision : null,
        redirectUri,
        successRedirect,
        audit: (event) => authenticationAudit.record(event),
      })
      let handler = protocol ? createHandler(protocol) : null
      let discovery
      let retryAt = Date.now() + 2000
      oidcHandler = handler ?? (async input => {
        if (!['/api/console/v0/auth/oidc/start', '/api/console/v0/auth/oidc/callback', '/api/console/v0/auth/oidc/logout'].includes(input.pathname)) return false
        if (isolatedLocal && !handler && !discovery && Date.now() >= retryAt) {
          discovery = discover().then(protocol => { handler = createHandler(protocol) }).catch(() => {})
            .finally(() => { retryAt = Date.now() + 2000; discovery = undefined })
        }
        await discovery
        if (handler) return handler(input)
        input.response.writeHead(503, { 'Cache-Control': 'no-store' })
        input.response.end()
        return true
      })
    } catch (error) {
      await pool.end().catch(() => {})
      throw error
    }
  }
  let localAccessHandler = null
  const localAccessMode = env.OK_CONSOLE_LOCAL_ACCESS_MODE ?? 'disabled'
  if (!['disabled', 'bootstrap', 'breakglass'].includes(localAccessMode)) {
    await pool.end().catch(() => {})
    throw new SessionRuntimeConfigurationError('OK_CONSOLE_LOCAL_ACCESS_MODE must be disabled, bootstrap, or breakglass.')
  }
  if (localAccessMode !== 'disabled') {
    try {
      const oidcEnabled = env.OK_CONSOLE_OIDC_ENABLED === 'true'
      if ((localAccessMode === 'bootstrap' && oidcEnabled) || (localAccessMode === 'breakglass' && !oidcEnabled)) {
        throw new SessionRuntimeConfigurationError('Bootstrap requires OIDC disabled; breakglass requires OIDC enabled.')
      }
      const method = localAccessMode === 'bootstrap' ? 'Bootstrap' : 'BreakGlass'
      const accounts = parseLocalAccounts(
        await secretFile(required(env, 'OK_CONSOLE_LOCAL_ACCESS_ACCOUNTS_FILE'), 'OK_CONSOLE_LOCAL_ACCESS_ACCOUNTS_FILE', fileReader),
        method, environmentId,
      )
      const pepperValue = await secretFile(required(env, 'OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE'), 'OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE', fileReader)
      if (!BASE64_32_BYTE_KEY_PATTERN.test(pepperValue)) throw new SessionRuntimeConfigurationError('The local-access pepper file is invalid.')
      const pepper = Buffer.from(pepperValue, 'base64')
      const throttle = throttleFactory({ pool, pepper })
      const auditStore = auditFactory({ pool, pepper })
      if (!authenticationAudit) authenticationAudit = authenticationAuditFactory({ pool, pepper })
      const accessKdf = createKdf({ slots: 2 })
      kdfs.push(accessKdf)
      const verifier = createLocalAccessVerifier({
        mode: method, accounts, throttle, sessionStore, authorizationRevision, kdf: accessKdf,
        isEnabled: ordinaryLocal && method === 'Bootstrap' ? async () => {
          const result = await pgQuery(pool, 'SELECT initialized FROM ok_identity.state WHERE singleton=true')
          return result.rowCount === 1 && (result.rows[0].initialized === false || env.OK_CONSOLE_LOCAL_IDENTITY_RECOVERY_ENABLED === 'true')
        } : undefined,
        audit: async (event) => {
          await auditStore.record(event)
          await authenticationAudit.record(event)
        },
      })
      localAccessHandler = createLocalAccessHttpHandler({ method, verifier, expectedOrigin, audit: (event) => authenticationAudit.record(event), revoke: (cookie, reason) => sessionStore.revoke(cookie, reason) })
    } catch (error) {
      await pool.end().catch(() => {})
      throw error
    }
  }
  const localRoleReady = async () => {
    try {
      const { rows } = await pgQuery(localPool, `
        WITH login AS (SELECT oid FROM pg_roles WHERE rolname=session_user
          AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication))
        SELECT EXISTS (SELECT 1 FROM login) AND session_user=current_user
          AND ok_console.ok258_epoch()=$1
          AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM login))
          AND has_table_privilege('ok_console.cluster_enrollments','SELECT')
          AND NOT has_table_privilege('ok_console.cluster_enrollments','INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND NOT has_any_column_privilege('ok_console.cluster_enrollments','INSERT,UPDATE,REFERENCES')
          AND NOT has_table_privilege('ok_console.oidc_transactions','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          AND (SELECT count(*)=1 AND bool_and(id=$2::uuid AND NOT administrator) FROM ok_identity.accounts)
          AND (SELECT bool_and(row_security_active(oid) AND NOT pg_has_role(relowner,'MEMBER')
            AND EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=pg_class.oid AND polname='ok258_candidate'
              AND polroles=ARRAY[(SELECT oid FROM login)]))
            FROM pg_class WHERE oid IN ('ok_console.sessions'::regclass,'ok_console.local_gateway_credentials'::regclass,
              'ok_identity.accounts'::regclass)) AS allowed`, [deploymentEpoch, env.OK_CONSOLE_LOCAL_OPERATOR_ID])
      return rows[0]?.allowed === true
    } catch { return false }
  }
  let localIdentityHandler = null
  if (ordinaryLocal) {
    try {
      const pepperValue = await secretFile(required(env, 'OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE'), 'OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE', fileReader)
      if (!BASE64_32_BYTE_KEY_PATTERN.test(pepperValue)) throw new SessionRuntimeConfigurationError('Invalid local throttle configuration.')
      const identityKdf = createKdf({ slots: 2 })
      kdfs.push(identityKdf)
      const pepper = Buffer.from(pepperValue, 'base64')
      authenticationAuditPepper ??= pepper
      // Keep canonical session, enrollment and Outbound operations on their existing login.
      if (canonicalLocal) {
        const localConnection = parseDatabaseUrl(
          await secretFile(required(env, 'OK_CONSOLE_LOCAL_POSTGRES_URL_FILE'), 'OK_CONSOLE_LOCAL_POSTGRES_URL_FILE', fileReader), false)
        const canonical = new URL(connectionString)
        const local = new URL(localConnection)
        if (!local.username || decodeURIComponent(local.username) === decodeURIComponent(canonical.username) ||
            local.host !== canonical.host || local.pathname !== canonical.pathname || local.search) {
          throw new SessionRuntimeConfigurationError('Canonical Local access requires a separate role on the existing Console database.')
        }
        localPool = poolFactory({ ...poolOptions, connectionString: localConnection })
        localPool.on?.('error', error => console.error(JSON.stringify({ event: 'LOCAL_PG_POOL_FAILED', errorCode: startErrorCode(classifyPgError(error)) })))
      }
      identity = new LocalIdentity({ pool: localPool, sessions: sessionStore, kdf: identityKdf,
        throttle: throttleFactory({ pool: ordinaryThrottlePool(localPool, { kubernetesLocal }), pepper }),
        recoveryEnabled: env.OK_CONSOLE_LOCAL_IDENTITY_RECOVERY_ENABLED === 'true',
        // Mandatory Local TOTP, sealed with the session envelope keys. The OK-258 Kubernetes profile keeps its own
        // possession factor (pinned client certificate) or its DEV-only single-operator waiver.
        totp: !kubernetesLocal, totpRequired: securityPolicy?.localTotp !== 'disabled',
        securitySettings: Boolean(securityPolicy), getSecurityPolicy: securityPolicyStore.current, codec, clock,
        okai: env.OK_CONSOLE_OKAI_ENABLED === 'true',
        appCatalog: appCatalogEnabled,
        ...(env.OK_CONSOLE_PROFILE === STANDALONE_PROFILE ? { assurance: ['Password'] } : {}),
        ...(kubernetesLocal ? { assurance: localIdentityAssurance(env) === LOCAL_IDENTITY_ASSURANCE.passwordSingleOperator
          ? ['Password', 'KubernetesDevelopment']
          : ['Password', 'ClientCertificate', 'KubernetesDevelopment'] } : {}),
        scope: { environmentId, tenantIds: [tenantId] }, authorizationRevision,
        directory: () => ({ federated: directoryFederated, kubernetesAccounts: directoryKubernetesAccounts }),
        access: () => accessAssignments,
        onboarding: () => onboarding,
        consoleAccess: () => consoleAccess,
        // Administrators see credentials of an earlier access-profile revision as Inactive (OK-214 S1).
        ...(accessFile ? { credentialRevision: async () => (await loadAccessProfile(accessFile)).revision } : {}) })
      // Before any first administrator: a fresh installation starts with the deployment's Local TOTP minimum.
      if (securityPolicy?.management === 'console' && !kubernetesLocal) {
        await securityPolicyStore.initialize({ initialized: async () => (await localPool.query(`SELECT s.initialized
          OR EXISTS (SELECT 1 FROM ok_identity.accounts) AS done FROM ok_identity.state s WHERE s.singleton`)).rows[0]?.done !== false })
      }
      // Unattended first administrator (standalone only): a no-op once the installation is initialized.
      if (env.OK_CONSOLE_LOCAL_BOOTSTRAP_DIR !== undefined) {
        if (env.OK_CONSOLE_PROFILE !== STANDALONE_PROFILE || !env.OK_CONSOLE_LOCAL_BOOTSTRAP_DIR.startsWith('/')) {
          throw new SessionRuntimeConfigurationError('The bootstrap Secret is supported only by the standalone profile.')
        }
        await unattendedBootstrap({ identity, pool: localPool, directory: env.OK_CONSOLE_LOCAL_BOOTSTRAP_DIR,
          scope: { environmentId, tenantIds: [tenantId] }, authorizationRevision, host: hostname() })
      }
      localIdentityHandler = createLocalIdentityHttp({ identity, sessions: sessionStore, expectedOrigin, allowPeer: allowLocalPeer, management: !kubernetesLocal,
        ...(canonicalLocal ? { ready: localRoleReady } : {}),
        audit: (event) => authenticationAudit.record(event) })
      if (!authenticationAudit) authenticationAudit = authenticationAuditFactory({ pool, pepper: authenticationAuditPepper })
    } catch (error) {
      await Promise.all(kdfs.map(kdf => kdf.close()))
      if (localPool !== pool) await localPool.end().catch(() => {})
      await pool.end().catch(() => {})
      throw error
    }
  }
  let closed = false
  const requiredRelations = [
    'ok_console.sessions',
    ...(appCatalogEnabled ? ['ok_console.catalog_sources', 'ok_console.catalog_sources_audit'] : []),
    ...(ordinaryLocal && !canonicalLocal ? ['ok_identity.accounts','ok_identity.state','ok_identity.audit','ok_identity.login_throttle','ok_console.local_access_throttle','ok_console.authentication_audit'] : []),
    ...(env.OK_CONSOLE_OIDC_ENABLED === 'true' ? ['ok_console.oidc_transactions'] : []),
    ...(localAccessMode !== 'disabled' ? ['ok_console.local_access_throttle', 'ok_console.local_access_audit'] : []),
    ...((env.OK_CONSOLE_OIDC_ENABLED === 'true' || localAccessMode !== 'disabled') ? ['ok_console.authentication_audit'] : []),
  ]
  const ready = async () => {
    try {
      const result = await pool.query(`
        SELECT COALESCE(bool_and(to_regclass(name) IS NOT NULL), false) AS ready
        FROM unnest($1::text[]) AS required(name)`, [requiredRelations])
      return result.rows[0]?.ready === true
    } catch {
      return false
    }
  }

  if (isolatedLocal) {
    requiredRelations.push('ok_identity.ok258_login_throttle')
    try {
      const { rows } = await pgQuery(pool, `WITH login AS (SELECT oid FROM pg_roles WHERE rolname = session_user)
        SELECT session_user = current_user AND ok_console.ok258_epoch() = $1
          AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = (SELECT oid FROM login))
          AND bool_and(row_security_active(relation.oid) AND NOT pg_has_role(relation.relowner, 'MEMBER')
            AND NOT has_table_privilege(relation.oid, 'TRUNCATE, REFERENCES, TRIGGER')
            AND EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = relation.oid AND polname = 'ok258_candidate'
              AND polroles = ARRAY[(SELECT oid FROM login)])) AS allowed
        FROM pg_class AS relation WHERE relation.oid IN ('ok_console.sessions'::regclass, 'ok_console.oidc_transactions'::regclass,
          'ok_console.local_gateway_credentials'::regclass, 'ok_identity.accounts'::regclass)`, [deploymentEpoch])
      if (!rows[0]?.allowed) throw new Error('The Kubernetes Local Console role requires scoped authentication row security.')
    } catch (error) {
      await Promise.all(kdfs.map(kdf => kdf.close()))
      if (localPool !== pool) await localPool.end().catch(() => {})
      await pool.end().catch(() => {})
      throw error
    }
  }

  // Native access (ADR-046): registered clusters (with enrollment settings) and the Local Cluster (with the primary UID pin).
  let localKeep = null
  const wireNative = async (settings, store) => {
    // Native credentials record their binding (030): fail closed before any native path starts without it.
    await localPool.query('SELECT binding FROM ok_console.local_gateway_credentials LIMIT 0')
    // A native profile may name an Outbound cluster only where Outbound registration is configured; it is then scoped
    // to this installation's environment and tenant and bound at runtime to the enrollment row with its cluster UID.
    // A Local profile (the Local Cluster, never enrolled) is accepted only where the primary source is pinned to the
    // hosting cluster's kube-system UID; it is then scoped to this installation's environment and tenant.
    const localPin = env.OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID
    const profileOptions = { ...(settings.outbound ? { outbound: { environmentId, tenantId } } : {}),
      ...(localPin ? { local: { clusterUid: localPin, environmentId, tenantId } } : {}) }
    const fileDocument = await readProfileDocument(profileFile, fileReader)
    // The profile file keeps every existing check and fails the start as before.
    const profiles = parseProfileDocument(fileDocument, settings.routes, profileOptions)
    // UAM-3a (ADR-052 §16.3): Console-managed profiles join the file's at runtime (approval, renewal, disable), without a
    // restart. Only where a Local Super Admin can manage access (the same condition as the writers).
    // The chart turns it off (OK_CONSOLE_NATIVE_MANAGED=false) where several Console replicas run (independent
    // qualification M1): bootstrap tokens and the live profile set are per process.
    const managedCapable = !isolatedLocal && Boolean(identity) && !kubernetesLocal && env.OK_CONSOLE_NATIVE_MANAGED !== 'false'
    const onboardingStore = managedCapable ? createOnboardingStore(localPool, { environmentId, tenantId }) : null
    let syncRegistries = async () => {}
    const live = createLiveProfiles({ fileDocument, routes: settings.routes, options: profileOptions,
      loadManaged: onboardingStore ? () => onboardingStore.liveProfiles() : async () => [],
      onChange: map => syncRegistries(map),
      log: entry => console.error(JSON.stringify(entry)) })
    const localUidOf = map => [...map.values()].find(profile => profile.nativeIssuer?.local && profile.nativeIssuer.enabled)?.clusterUid ?? null
    if (onboardingStore) {
      try { await live.refresh() } catch { console.error(JSON.stringify({ event: 'NATIVE_MANAGED_PROFILES_UNAVAILABLE' })) }
    }
    localKeep = localUidOf(live.get())
    directoryKubernetesAccounts = nativeEntries(profiles)
    const nativeAssigned = nativeAssignments(profiles, directoryFederated)
    const gatewayAssigned = accessEnabled && settings.outbound ? async () => {
      try {
        const profile = await loadAccessProfile(accessFile)
        return profile.environmentId === environmentId && profile.tenantId === tenantId ? gatewayAssignment(profile) : []
      } catch { return [] }
    } : async () => []
    // Direct management (I2a) needs the ordinary Local identity management surface (Super Admin), which the in-cluster
    // Kubernetes Local profiles do not serve. A cluster's writer is optional: without a ready one, it is read-only.
    // OK-269 Q3: renewed issuer and writer tokens survive restarts and upgrades, sealed with a key derived from the
    // envelope key (custody.mjs). Any custody failure falls back to the mounted seed.
    const custody = createIssuerCustody({ pool: localPool, keys, primaryKeyId, environmentId, tenantId })
    // UAM-3a readiness (ADR-052 §16): the activated clusters of this installation's tenant. The Local Cluster is the
    // hosting cluster the UID-pinned primary source observes; registrations are the activated, unrevoked enrollments
    // (never the Local Cluster's UID). Names follow the catalogue: the Pull route's cluster name, the Outbound name.
    let issuerRegistry = null
    const nativeCatalogue = async () => {
      const entries = new Map()
      if (localPin && readCatalogue) {
        try {
          const raw = await readCatalogue()
          const hostId = localHostClusterId(raw)
          const host = raw.clusters.find(item => item.id === hostId)
          if (host && host.ownership?.tenantId === tenantId) {
            entries.set(host.id, { clusterId: host.id, clusterName: host.name, binding: 'Local', clusterUid: localPin })
          }
        } catch { /* the Local Cluster is listed when its observation is readable */ }
      }
      const rows = await store.eligible({ environmentId, tenantIds: [tenantId] })
      for (const row of rows) {
        if (!row.activated_at || row.revoked_at || row.tenant_id !== tenantId || row.cluster_uid === localPin) continue
        const name = row.connection_method === 'Outbound' ? row.outbound_cluster_name ?? row.route_id : settings.routes.get(row.route_id)?.clusterName
        if (typeof name !== 'string' || !name) continue
        const clusterId = `cluster-${name}`
        if (!entries.has(clusterId)) {
          entries.set(clusterId, { clusterId, clusterName: name, binding: row.connection_method === 'Outbound' ? 'Outbound' : 'Pull',
            clusterUid: row.cluster_uid, enrollmentId: row.intent_id, routeId: row.route_id })
        }
      }
      return [...entries.values()]
    }
    const writerProfiles = map => new Map([...map].filter(([, profile]) => profile.nativeIssuer?.enabled && profile.nativeIssuer.writer)
      .map(([routeId, profile]) => [routeId, writerProfileOf(profile)]))
    if (identity && !kubernetesLocal) {
      writers = createIssuerRegistry({ custody })
      await writers.sync(writerProfiles(live.get()))
      accessAssignments = createAccessAssignments({ store: createAssignmentStore(localPool, { environmentId, tenantId }), profiles: () => live.get(), writers,
        fileEntries: nativeAssigned, federated: () => directoryFederated, environmentId, tenantId, protectedNamespaces,
        onWithdrawn: (clusterId, serviceAccount) => decisions.forget?.(clusterId, serviceAccount),
        catalogue: nativeCatalogue, issuerHealth: clusterId => issuerRegistry?.get(clusterId)?.health?.(),
        pendingOf: clusterId => onboarding?.pendingOf(clusterId), onboarding: () => onboarding,
        // UAM-3a: federated users from the directory, bound to provider, issuer and immutable subject.
        ...(env.OK_CONSOLE_OIDC_ENABLED === 'true' ? { providerId: env.OK_CONSOLE_OIDC_PROVIDER_ID, oidcIssuer: env.OK_CONSOLE_OIDC_ISSUER,
          directory: { byId: id => consoleAccessStore.federatedUserById(id), bySubject: subject => consoleAccessStore.federatedUser(subject),
            list: () => consoleAccessStore.federatedUsers() } } : {}) })
    }
    const consoleAssigned = async () => accessAssignments ? accessAssignments.entries() : []
    assignments = async () => [...nativeAssigned, ...await consoleAssigned(), ...await gatewayAssigned()]
    // One kubeconfig service over the live set: native issuance uses its target fence for every cluster; the OIDC
    // kubeconfig route stays offered only where the profile file configures profiles (unchanged).
    const kubeconfigService = profiles.size || managedCapable ? createKubeconfigService({
      profiles: () => live.get(), routes: settings.routes, store, pepper: authenticationAuditPepper, outbound: settings.outbound,
      primaryEndpoint: env.OK_CONSOLE_OBSERVED_STATE_URL, primaryClusterUid: env.OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID,
    }) : null
    if (profiles.size) kubeconfig = kubeconfigService
    // ADR-046 amendment (two-role access): one isolated native issuer per explicitly enabled cluster. Optional and
    // independent of the OIDC kubeconfig and the Local gateway; a cluster without an enabled nativeIssuer has none.
    // It reuses the OIDC kubeconfig's target, freshness and reauthorization fence.
    // Fail closed for issuance, keep revocation operational: without the reviewed lock functions (023, 019; missing,
    // unsafe or not granted), or if it cannot be checked at startup, no native credential is issued until a restart
    // passes the check. Listing, revocation and anchor reconciliation of credentials issued earlier stay available
    // with their unchanged issuer, audit, cluster and UID fences. Every other path is unaffected.
    const nativeEnabled = !isolatedLocal && ([...profiles.values()].some(profile => profile.nativeIssuer?.enabled) || managedCapable)
    const nativeLock = nativeEnabled && await nativeLocksReady(localPool).catch(() => false)
    if (nativeEnabled && !nativeLock) console.error(JSON.stringify({ event: 'NATIVE_ISSUANCE_DISABLED', cause: 'LOCK_FUNCTIONS_UNAVAILABLE' }))
    if (nativeEnabled) {
      const registry = createIssuerRegistry({ custody })
      issuerRegistry = registry
      await registry.sync(live.get())
      // R1: LocalSubjectAccessReview with this cluster's native issuer; no issuer or an unready one → deny, cache or not.
      decisions = createKubernetesDecisions({ ready: clusterId => registry.get(clusterId)?.ready() === true, call: async (clusterId, review) => {
        const issuer = registry.get(clusterId)
        if (!issuer) throw new Error('No native issuer for this cluster.')
        return issuer.call(review)
      } })
      const nativeStore = createNativeStore(localPool, { installationId: env.OK_CONSOLE_INSTALLATION_ID ?? environmentId, environmentId, tenantId, requireDurableAudit: kubernetesLocal })
      const access = createNativeAccess({ profiles: () => live.get(), registry, kubeconfig: kubeconfigService, readCatalogue, sessions: sessionStore, expectedOrigin,
        // UAM-3a D1: a Native-only session holds native.kubeconfig instead of clusters.read.
        authorize: async request => {
          const decision = await authorizer({ request, permission: 'clusters.read', touch: false })
          return decision?.allowed ? decision : authorizer({ request, permission: NATIVE_KUBECONFIG_PERMISSION, touch: false })
        },
        environmentId, tenantId, allowPeer: allowLocalPeer, issuance: () => nativeLock,
        consoleMapping: async (clusterId, subject) => accessAssignments?.mapping(clusterId, subject),
        store: nativeStore })
      // Profile changes (approval, renewal, disable) re-sync the issuers and writers: a replaced or removed identity is
      // stopped and its stored token discarded before a new one starts (issuerKey).
      syncRegistries = async (map) => {
        await writers?.sync(writerProfiles(map))
        await registry.sync(map)
        localKeep = localUidOf(map)
      }
      if (onboardingStore) {
        onboarding = createOnboarding({ store: onboardingStore, live, catalogue: nativeCatalogue, custody, assignments: accessAssignments,
          credentials: nativeStore, origin: expectedOrigin, protectedNamespaces,
          log: entry => console.error(JSON.stringify(entry)) })
      }
      // One 15 s pass: native anchor revocations, then the access-assignment reconcile (all-namespaces scope, protected
      // and no longer eligible namespaces), each cluster independently.
      // Independent qualification m3: the Console-managed profile set is also reloaded every minute, so a failed load
      // at start or a missed change heals without an approval, a disable or a restart.
      let tick = 0
      const timer = setInterval(() => {
        if (onboardingStore && ++tick % 4 === 0) {
          void live.refresh().catch(() => console.error(JSON.stringify({ event: 'NATIVE_MANAGED_PROFILES_UNAVAILABLE' })))
        }
        void access.reconcile().catch(() => {})
        void accessAssignments?.reconcile().catch(() => {})
        void onboarding?.reconcile().catch(() => {})
      }, 15_000)
      timer.unref?.()
      nativePersonal = access.personal
      nativeAccess = { handler: access.handler, close: () => { clearInterval(timer); registry.stopAll() } }
    }
  }

  if (env.OK_CONSOLE_ENROLLMENT_FILE !== undefined) {
    try {
      if ((!enrollmentOidc && !ordinaryLocal) || env.OK_CONSOLE_OBSERVED_STATE_MODE !== 'openkubes') {
        throw new SessionRuntimeConfigurationError('Enrollment requires a live source and ordinary local or federated authentication.')
      }
      const settings = await enrollmentSettings(env.OK_CONSOLE_ENROLLMENT_FILE, { issuer: enrollmentOidc?.issuer, environmentId, tenantId,
        readOnly: isolatedLocal })
      const store = createEnrollmentStore(pool)
      if (accessEnabled && settings.outbound) {
        localGateway = async () => {
          const profile = await loadAccessProfile(accessFile)
          const primaryClusterUid = env.OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID
          if (profile.environmentId !== environmentId || profile.tenantId !== tenantId ||
              profile.operator.issuer !== 'installation-local' || profile.clusterUid === primaryClusterUid ||
              (canonicalLocal && profile.operator.subject !== env.OK_CONSOLE_LOCAL_OPERATOR_ID)) {
            throw new SessionRuntimeConfigurationError('The Local access capability requires a scoped Outbound workload connection.')
          }
          const accessStore = createLocalGatewayStore(localPool, profile, { requireDurableAudit: kubernetesLocal })
          return { profile, file: accessFile, ready: canonicalLocal ? async () => await localRoleReady() && await accessStore.ready() : accessStore.ready, ...createGatewayConsoleAdapter({
            profile, store: accessStore, enrollment: store, sessions: sessionStore, expectedOrigin, readCatalogue, allowPeer: allowLocalPeer,
            routes: settings.routes, outbound: settings.outbound, primaryEndpoint: env.OK_CONSOLE_OBSERVED_STATE_URL, primaryClusterUid,
          }) }
        }
      }
      await wireNative(settings, store)
      await pool.query('SELECT authentication_method FROM ok_console.cluster_enrollments LIMIT 0')
      await pool.query('SELECT connection_method, peer_fingerprint, outbound_snapshot, enrollment_session_id, terminal_grant_digest, outbound_cluster_name FROM ok_console.cluster_enrollments LIMIT 0')
      enrollment = {
        migratesPilot: [...settings.routes.values()].some(route => route.clusterName === 'ok-ai'),
        project: createEnrollmentProjection({ store, routes: settings.routes, outbound: settings.outbound, lifecycleBindings: settings.lifecycleBindings,
          primaryEndpoint: env.OK_CONSOLE_OBSERVED_STATE_URL, primaryClusterUid: env.OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID,
          activatePull: !isolatedLocal }),
      }
      requiredRelations.push('ok_console.cluster_enrollments')
      if (isolatedLocal) {
        const { rows } = await pool.query(`SELECT NOT pg_has_role(relowner, 'MEMBER')
          AND NOT has_table_privilege(oid, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          AND NOT has_any_column_privilege(oid, 'INSERT, UPDATE, REFERENCES') AS allowed
          FROM pg_class WHERE oid = 'ok_console.cluster_enrollments'::regclass`)
        if (!rows[0]?.allowed) throw new Error('The Kubernetes Local Console role requires read-only enrollment access.')
      } else {
        await pool.query("SELECT has_table_privilege('ok_console.cluster_deregistration_audit', 'INSERT') AS allowed")
          .then(({ rows }) => { if (!rows[0]?.allowed) throw new Error('Deregistration audit requires append permission.') })
        const transport = await readFile(new URL('../cli/localIdentityTransport.mjs', import.meta.url))
        const installerSource = await readFile(new URL('../enrollment/install.mjs', import.meta.url), 'utf8')
        const installer = installerSource.replace('../cli/localIdentityTransport.mjs', `data:text/javascript;base64,${transport.toString('base64')}`)
        enrollment.http = createEnrollmentHttp({ settings, store, identityMapper: enrollmentOidc?.identityMapper, installer,
          origin: expectedOrigin, localAuth: ordinaryLocal && !canonicalLocal, primaryEndpoint: env.OK_CONSOLE_OBSERVED_STATE_URL,
          primaryClusterUid: env.OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID, readCatalogue,
          authorize: request => sessionStore.authorizeContext(request.headers.cookie, authorizationRequest(REGISTRATION_PERMISSION)) })
        if (settings.outbound) enrollment.outbound = { ...settings.outbound, receive: createOutboundReceiver({ store, settings: settings.outbound }) }
        requiredRelations.push('ok_console.cluster_deregistration_audit')
      }
    } catch (error) {
      await Promise.all(kdfs.map(kdf => kdf.close()))
      if (localPool !== pool) await localPool.end().catch(() => {})
      await pool.end().catch(() => {})
      throw error
    }
  } else if (profileFile !== undefined) {
    // Without registration only Local profiles can load: there are no routes and no Outbound settings.
    try {
      if (!enrollmentOidc && !ordinaryLocal) {
        throw new SessionRuntimeConfigurationError('Native access requires ordinary local or federated authentication.')
      }
      await wireNative({ routes: new Map() }, createEnrollmentStore(pool))
    } catch (error) {
      await Promise.all(kdfs.map(kdf => kdf.close()))
      if (localPool !== pool) await localPool.end().catch(() => {})
      await pool.end().catch(() => {})
      throw error
    }
  }
  // Local Cluster credentials whose binding no longer holds (profile removed or disabled, or another UID pin) are queued
  // for revocation at every start of a live-source installation (the only kind that can hold native credentials), also
  // where no native access or pin is configured any more; the 15 s pass repeats it while native access runs.
  if (!isolatedLocal && env.OK_CONSOLE_OBSERVED_STATE_MODE === 'openkubes') {
    await createNativeStore(localPool, { installationId: env.OK_CONSOLE_INSTALLATION_ID ?? environmentId, environmentId, tenantId,
      requireDurableAudit: kubernetesLocal }).retireLocal({ keepClusterUid: localKeep, requestId: randomUUID() })
      .catch(() => console.error(JSON.stringify({ event: 'NATIVE_LOCAL_RETIRE_FAILED' })))
  }
  // App Catalog M2 (032): required only where the lifecycle is offered (app-catalog with native personal access).
  if (appCatalogEnabled && nativePersonal) requiredRelations.push('ok_console.catalog_deployments', 'ok_console.catalog_operation_events')
  return {
    mode,
    enrollment,
    kubeconfig,
    localGateway,
    assignments,
    decisions,
    prototypeEnabled: false,
    sessionStore,
    expectedOrigin,
    authorizer,
    investigationAuthorizer,
    // OK-270 Skills: the shared R1 decision source (uncached decideOnce), not a second LSAR path.
    ...(env.OK_CONSOLE_SKILL_QUALIFICATION && typeof decisions.decideOnce === 'function' && nativePersonal && appCatalogEnabled ? { skillAccess: {
      assignments, decide: decisions.decideOnce, clusterUidOf: nativePersonal.clusterUidOf,
      authorize: request => sessionStore.authorizeContext(request.headers.cookie, authorizationRequest('platform.read'),
        { additionalPermissions: ['clusters.read', 'evidence.read'] }),
    } } : {}),
    // App Catalog M1: sources sealed with the session envelope codec; only catalog.sources.manage changes them.
    ...(appCatalogEnabled ? { appCatalog: { pool, codec, identity, installation: JSON.stringify([environmentId, tenantId]),
      authorize: (request, permission) => sessionStore.authorizeContext(request.headers.cookie, authorizationRequest(permission)),
      // App Catalog M2: offered only with native personal access; otherwise the catalog stays read-only (M1).
      lifecycle: nativePersonal ? { native: nativePersonal, tenantId, protectedNamespaces,
        superAdmin: (context) => context.permissions.includes(UNRESTRICTED_INVENTORY),
        // R1: list on apps/deployments in that cluster and namespace, or inventory.all. Fail closed.
        scopeFor: async (context) => {
          if (context.permissions.includes(UNRESTRICTED_INVENTORY)) return () => true
          const identity = { id: context.subject.id, identitySource: context.subject.method }
          let entries = []
          try { entries = ownEntries(await assignments(), identity, context.scope) } catch { entries = [] }
          let permitted = () => false
          try { permitted = await decisions(entries) } catch { permitted = () => false }
          return (clusterId, namespace) => entries.some(item => item.clusterId === clusterId && item.namespace === namespace) &&
            permitted(clusterId, namespace, 'deployments') === true
        },
        // The reader's own assigned clusters and namespaces with native access (the install drawer's choices).
        targetsFor: async (context) => {
          let entries = []
          try { entries = ownEntries(await assignments(), { id: context.subject.id, identitySource: context.subject.method }, context.scope) } catch { entries = [] }
          const byCluster = new Map()
          for (const item of entries) {
            if (!item.namespace || !nativePersonal.clusterUidOf(item.clusterId)) continue
            byCluster.set(item.clusterId, new Set([...(byCluster.get(item.clusterId) ?? []), item.namespace]))
          }
          return [...byCluster].map(([clusterId, namespaces]) => ({ clusterId, namespaces: [...namespaces].sort() }))
        } } : null } } : {}),
    ...(env.OK_CONSOLE_OKAI_ENABLED === 'true' ? { okai: { pool, codec, identity,
      authorize: request => currentOkai(sessionStore.authorizeContext(request.headers.cookie, authorizationRequest('okai.settings.manage'))) } } : {}),
    oidcHandler,
    localAccessHandler,
    // UAM-3a: the owner script's onboarding submission (code-authenticated, no session) before the native routes.
    nativeAccessHandler: onboarding || nativeAccess?.handler
      ? async (context) => (onboarding ? await onboarding.handler(context) : false) || (nativeAccess?.handler ? nativeAccess.handler(context) : false)
      : null,
    authenticationAudit,
    localIdentityHandler,
    securitySettingsHandler,
    platformSettings,
    platformSettingsHandler,
    ready,
    close: async () => {
      if (closed) return
      closed = true
      nativeAccess?.close()
      writers?.stopAll()
      await Promise.all(kdfs.map((kdf) => kdf.close()))
      if (localPool !== pool) await localPool.end()
      await pool.end()
    },
  }
}
