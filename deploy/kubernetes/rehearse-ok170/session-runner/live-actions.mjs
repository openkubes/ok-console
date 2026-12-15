import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

const ORIGIN = 'https://console.ok-shared.internal'
const PREFIX = '/api/console/v0'
const SESSION = PREFIX + '/auth/session'
const OVERVIEW = PREFIX + '/overview'
const CALLBACK = PREFIX + '/auth/oidc/callback'
const IDLE_MS = 15 * 60 * 1000 // Procedure L240, L270.
const ABSOLUTE_MS = 60 * 60 * 1000 // Procedure L240 and the BFF session lifetime.
const pass = (records) => ({ ok: true, outcome: 'pass', records })
const json = (response) => JSON.parse(response.body.toString('utf8'))
const requireProof = (value) => { if (!value) throw new Error('RUNNER_INVALID') }

const schemas = {
  'live-tls': {},
  'live-unauthenticated': {},
  'live-health': {},
  'live-browser': { handle: 'handle' },
  'live-views': { handle: 'handle', clusterId: 'id', evidenceId: 'id' },
  'live-logout': { handle: 'handle', negatives: 'boolean' },
  'live-isolated': { scenario: 'scenario' },
  'live-expired': { handle: 'handle' },
}
export const liveActions = new Set(Object.keys(schemas))
const validators = {
  handle: (value) => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value),
  id: (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value),
  boolean: (value) => typeof value === 'boolean',
  scenario: (value) => ['unmapped', 'state-mismatch', 'transaction-replay'].includes(value),
}
function validateMessage(runner, message) {
  // guard: live-action-config
  requireProof(runner.config.live === true && (message.config === undefined || isDeepStrictEqual(message.config, runner.config)))
  const schema = schemas[message.action]
  // guard: live-action-fields
  requireProof(Object.keys(message).every((key) => key === 'action' || key === 'config' || Object.hasOwn(schema, key)))
  // guard: live-action-types
  for (const [key, type] of Object.entries(schema)) requireProof(validators[type](message[key]))
}

function channel(runner, state, records) {
  return async (path, status, { method = 'GET', origin, csrf, error } = {}) => {
    const response = await runner.transport(new URL(path, ORIGIN), {
      method,
      headers: { ...(state?.cookie && { cookie: state.cookie }), ...(origin && { origin }), ...(csrf && { 'x-csrf-token': csrf }) },
    })
    records.push({ status: response.status, cookieSent: Boolean(state?.cookie), attribution: 'ingress-tls' })
    // guard: live-action-channel-503
    if (response.status === 503) throw new Error('LIVE_UNAVAILABLE')
    // guard: live-action-channel-status
    requireProof(response.status === status && (!error || json(response).error?.code === error))
    return response
  }
}

async function logout(request, state, negatives) {
  // guard: live-action-logout-state
  requireProof(state.cookie && state.csrf && !state.revoked)
  if (negatives) {
    for (const [origin, csrf] of [
      ['https://ok170.invalid', state.csrf],
      [ORIGIN, undefined],
      [ORIGIN, randomUUID()],
    ]) {
      await request(SESSION, 403, { method: 'DELETE', origin, csrf, error: 'CSRF_REJECTED' })
      await request(SESSION, 200)
    }
  }
  await request(SESSION, 204, { method: 'DELETE', origin: ORIGIN, csrf: state.csrf })
  state.revoked = true
  // guard: live-action-logout-protected
  await request(OVERVIEW, 403, { error: 'FORBIDDEN' })
  // guard: live-action-logout-session
  await request(SESSION, 401, { error: 'UNAUTHENTICATED' })
}

async function browse(runner, state, records) {
  // guard: live-action-browser-retained
  requireProof(state.browserRetained === true)
  const { context, page } = state
  state.browserRetained = false
  let session, authStart = false, sessionCookieMissing = false, overview = 0, clusters = 0
  try {
    await context.unroute('**/*')
    await context.route('**/*', async (route) => {
      try {
        const req = route.request()
        const url = new URL(req.url())
        if (url.origin !== ORIGIN || url.pathname.startsWith(PREFIX + '/auth/oidc/')) authStart = true
        // guard: live-action-browser-method
        if (authStart || req.method() !== 'GET') { await route.abort(); return }
        const headersIn = await req.allHeaders()
        const cookieSent = headersIn.cookie?.split(/;\s*/).includes(state.cookie) === true
        const response = await runner.transport(url, { headers: { cookie: headersIn.cookie ?? '' } })
        if ([SESSION, OVERVIEW, PREFIX + '/clusters'].includes(url.pathname)) {
          if (!cookieSent) sessionCookieMissing = true
          records.push({ status: response.status, cookieSent, attribution: 'ingress-tls' })
          if (url.pathname === SESSION) session = response.status === 200 ? json(response).data : undefined
          if (url.pathname === OVERVIEW && response.status === 200) overview++
          if (url.pathname === PREFIX + '/clusters' && response.status === 200) clusters++
        }
        const headers = { ...response.headers }
        for (const name of ['content-length', 'content-encoding', 'transfer-encoding', 'set-cookie', 'location']) delete headers[name]
        await route.fulfill({ status: response.status, headers, body: response.body })
      } catch { await route.abort().catch(() => {}) }
    })
    await page.goto(ORIGIN + '/#/overview', { timeout: 15000 })
    const main = page.locator('#main-content')
    await main.waitFor({ timeout: 15000 })
    const previous = session
    const initialOverview = overview
    const initialClusters = clusters
    await page.reload({ timeout: 15000 })
    await main.waitFor({ timeout: 15000 })
    await page.locator('nav[aria-label="Primary navigation"] a[href="#/clusters"]').click({ timeout: 15000 })
    await main.getByRole('heading', { name: 'Clusters', exact: true }).waitFor({ timeout: 15000 })
    // guard: live-action-browser-auth-start
    requireProof(!authStart && !sessionCookieMissing && initialOverview > 0 && overview > initialOverview && clusters >= initialClusters && clusters > 0)
    // guard: live-action-browser-subject
    requireProof(previous?.subject?.id && previous.scope && previous.subject.method === 'OIDC'
      && isDeepStrictEqual(previous.subject, session?.subject) && isDeepStrictEqual(previous.scope, session?.scope)
      && previous.session?.issuedAt && previous.session.issuedAt === session?.session?.issuedAt)
  } finally { await context.close() }
}

const forbiddenProjection = /"(?:apiVersion|resourceVersion|managedFields|metadata|stringData|kubeconfig|password|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|credentials)"\s*:/i
async function views(request, { clusterId, evidenceId }, records) {
  const definitions = [
    ['/overview', 'PlatformOverview', (data) => data.clusters && data.workloadClaims],
    ['/clusters', 'ClusterList', (data) => data.items?.some((item) => item.id === clusterId)],
    ['/clusters/' + clusterId, 'ClusterDetail', (data) => data.id === clusterId && Array.isArray(data.lifecycle)],
    ['/evidence/' + evidenceId, 'EvidenceReference', (data) => data.id === evidenceId && data.clusterId === clusterId && data.redacted === true && Number.isFinite(Date.parse(data.observedAt))],
  ]
  for (const [path, kind, check] of definitions) {
    const response = json(await request(PREFIX + path, 200))
    // guard: live-action-views-envelope
    requireProof(response.kind === kind && response.apiVersion === 'console.openkubes.io/v0alpha1' && response.data
      // guard: live-action-views-private
      && check(response.data) && !forbiddenProjection.test(JSON.stringify(response.data))
      // guard: live-action-views-observation
      && Number.isFinite(Date.parse(response.meta?.observedAt))
      // guard: live-action-views-source
      && typeof response.meta?.sourceRevision === 'string' && response.meta.sourceRevision.length > 0)
    Object.assign(records.at(-1), { view: kind, producerDataPresent: true, observedAt: response.meta.observedAt })
  }
  const auth = json(await request(SESSION, 200))
  // guard: live-action-views-permissions
  requireProof(Array.isArray(auth.data?.permissions) && auth.data.permissions.length > 0
    // guard: live-action-views-read-only
    && auth.data.permissions.every((permission) => typeof permission === 'string' && permission.endsWith('.read')))
  Object.assign(records.at(-1), { permissionsReadOnly: true, producerClientIdentity: 'not observable' })
}

export async function executeLiveAction(runner, message) {
  validateMessage(runner, message)
  const { action, handle, scenario } = message
  if (action === 'live-isolated') {
    return runner.flow('fresh-login', await identityIndex(runner, scenario === 'unmapped' ? 'unmapped' : 'mapped'), scenario)
  }
  const state = handle === undefined ? undefined : runner.handles.get(handle)
  // guard: live-action-available-handle
  if (handle !== undefined) requireProof(state?.cookie)
  const records = []
  const request = channel(runner, state, records)
  if (action === 'live-tls') {
    await request('/', 200)
    const start = await request(PREFIX + '/auth/oidc/start', 302)
    const auth = new URL(start.headers.location)
    // guard: live-action-tls-authority
    requireProof(auth.origin === 'https://keycloak.ok-shared.internal' && !auth.username && !auth.password
      && auth.searchParams.get('redirect_uri') === ORIGIN + CALLBACK)
    const loginPage = await runner.transport(auth)
    records.push({ status: loginPage.status, attribution: 'keycloak-tls', cookieSent: false })
    // guard: live-action-tls-unavailable
    if (loginPage.status === 503) throw new Error('LIVE_UNAVAILABLE')
    // guard: live-action-tls-page
    requireProof(loginPage.status === 200)
    await request(CALLBACK, 401, { error: 'OIDC_TRANSACTION_INVALID' })
  } else if (action === 'live-unauthenticated') {
    await request(OVERVIEW, 403, { error: 'FORBIDDEN' })
    await request(SESSION, 401, { error: 'UNAUTHENTICATED' })
  } else if (action === 'live-health') {
    await request('/health/live', 204)
    await request('/health/ready', 204)
  } else if (action === 'live-logout') {
    await logout(request, state, message.negatives)
  } else if (action === 'live-expired') {
    const observedAt = runner.now()
    const elapsedMs = observedAt - state.lastUsed
    if (observedAt - state.sessionCreatedAt >= ABSOLUTE_MS) { // guard: live-action-expired-absolute
      return { ok: false, outcome: 'inconclusive', reason: 'IDLE_MARGIN', records }
    }
    // guard: live-action-expired
    requireProof(!state.revoked && elapsedMs > IDLE_MS)
    await request(OVERVIEW, 403, { error: 'FORBIDDEN' })
    await request(SESSION, 401, { error: 'UNAUTHENTICATED' })
    if (runner.now() - state.sessionCreatedAt >= ABSOLUTE_MS) { // guard: live-action-expired-finished
      return { ok: false, outcome: 'inconclusive', reason: 'IDLE_MARGIN', records }
    }
    records.at(-1).elapsedMs = elapsedMs
  } else {
    // guard: live-action-revoked
    requireProof(!state.revoked)
    if (action === 'live-browser') await browse(runner, state, records)
    if (action === 'live-views') await views(request, message, records)
    state.lastUsed = runner.now()
  }
  return pass(records)
}

export async function identityIndex(runner, kind) {
  const identities = await Promise.all([runner.identity(0), runner.identity(1)])
  // guard: live-action-identity-match
  requireProof(identities.filter((identity) => identity.kind === kind).length === 1)
  return identities.findIndex((identity) => identity.kind === kind)
}
