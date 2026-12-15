/** M4 JSONL protocol (stdin/stdout, or one JSONL connection to --socket).
 * First login/park/fresh-login supplies {config: runConfig, identity: index=0}.
 * runConfig: {ingressAddress, ingressCaFile, ingressPort? (default 443),
 *   oidc: {testIdentitiesFile, caFile, address? (pins keycloak.ok-shared.internal)}}.
 * Identity file: JSON array of {username,password}. Never read clientSecretFile.
 * probe: {handle, expectation:'valid'|'withdrawn'|'rejected',
 *   replicas:[{slot:0,podName,port},{slot:1,podName,port}], routes?: [...]}.
 *   Exactly two Console replicas, in slot order, with distinct Pod names and ports.
 *   Ports are already-running per-Pod loopback HTTP port-forwards owned by M5;
 *   slots stay stable across rollouts, podName records the current binding.
 *   valid: protected 200, session 200. withdrawn (WITHDRAW in place): the four views
 *   (overview, clusters, clusters/<id>, evidence/<id>) return 503 SOURCE_UNAVAILABLE,
 *   session 200. Both record the valid-before proof per [slot, routes] for this handle.
 *   rejected: needs that proof for both slots and the same routes; protected 403
 *   FORBIDDEN, session 401 UNAUTHENTICATED. Ingress requests are attributed to
 *   'ingress-tls' with no slot: the Service picks the backend.
 * resume: {handle}. close: {handle?}; omitting handle closes the whole runner and
 * every client connection. --socket emits {socket:<path>} once, creates its own 0700
 * directory, and removes only its own socket/directory at shutdown.
 * Cookies, codes and state never cross the protocol.
 */
import https from 'node:https'
import http from 'node:http'
import net from 'node:net'
import { readFile, mkdtemp, chmod, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { chromium } from '@playwright/test'
import { openFlow, submitFlow } from './flows.mjs'
import { executeLiveAction, liveActions } from './live-actions.mjs'

const ORIGIN = 'https://console.ok-shared.internal'
const SESSION = '__Host-ok_console_session'
const TRANSACTION = '__Host-ok_console_oidc'
const SESSION_PATH = '/api/console/v0/auth/session'
const DEFAULT_ROUTES = ['/api/console/v0/overview', '/api/console/v0/clusters']
const VIEW = /^\/api\/console\/v0\/(?:overview|clusters(?:\/[A-Za-z0-9_-]+)?|evidence\/[A-Za-z0-9_-]+)$/
const POD = /^[a-z0-9][a-z0-9.-]{0,252}$/
const IDLE_MS = 14 * 60 * 1000
const REASONS = ['RUNNER_INVALID', 'FLOW_INVALID', 'REDIRECT_INVALID', 'REQUEST_TIMEOUT']
const fail = () => { throw new Error('RUNNER_INVALID') }
const requireValue = (value) => { if (!value) fail() }
const validPort = (port) => Number.isInteger(port) && port > 0 && port <= 65535
const viewKind = (route) => { const [kind, id] = route.split('/').slice(4); return id ? `${kind}/id` : kind }
const errorCode = (body) => JSON.parse(body.toString('utf8'))?.error?.code
// The session value the callback itself set; an expiring Set-Cookie is not a session.
const mintedSession = (callback) => {
  const values = (callback.headers['set-cookie'] ?? []).filter((cookie) => cookie.startsWith(`${SESSION}=`) && !cookie.startsWith(`${SESSION}=;`) && !/;\s*max-age=0\s*(?:;|$)/i.test(cookie))
  return values.length === 1 ? values[0].slice(SESSION.length + 1).split(';')[0] : undefined
}
// TLS key logs and inspectors expose decryptable traffic or process memory.
const unsafeRuntime = () => process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || process.env.DEBUG || process.env.PWDEBUG || process.env.NODE_DEBUG
  || process.env.SSLKEYLOGFILE || /--(?:tls-keylog|inspect)/.test(`${process.env.NODE_OPTIONS ?? ''} ${process.execArgv.join(' ')}`.replaceAll('_', '-'))

export class SessionRunner {
  constructor(config, { now = () => performance.now() } = {}) {
    requireValue(config?.oidc?.testIdentitiesFile && config.oidc.caFile && config.ingressCaFile && net.isIP(config.ingressAddress))
    requireValue((config.ingressPort === undefined || validPort(config.ingressPort)) && (config.oidc.address === undefined || net.isIP(config.oidc.address)))
    requireValue(!unsafeRuntime())
    this.config = config
    this.now = now
    this.handles = new Map()
    this.records = []
    this.controlPassed = false
    this.closed = false
  }

  async transport(url, { method = 'GET', headers = {}, body, port, freshConnection = false } = {}) {
    requireValue(url.protocol === 'https:' && !url.username && !url.password)
    const consoleHost = url.hostname === 'console.ok-shared.internal'
    requireValue(consoleHost || url.hostname === 'keycloak.ok-shared.internal')
    requireValue(!port || (consoleHost && validPort(port)))
    const ca = port ? undefined : await readFile(consoleHost ? this.config.ingressCaFile : this.config.oidc.caFile)
    const pinned = port ? {} : consoleHost ? { hostname: this.config.ingressAddress, port: this.config.ingressPort ?? 443 } : this.config.oidc.address ? { hostname: this.config.oidc.address } : {}
    return new Promise((resolve, reject) => {
      const request = (port ? http : https).request(port ? new URL(`http://127.0.0.1:${port}${url.pathname}${url.search}`) : url, {
        method, headers: { ...headers, host: url.host, 'accept-encoding': 'identity' }, ca,
        rejectUnauthorized: true, servername: url.hostname,
        ...pinned,
        ...(freshConnection && { agent: false }),
        timeout: 10000,
      }, (response) => {
        const chunks = []
        response.on('data', (chunk) => {
          chunks.push(chunk)
        })
        response.on('error', reject)
        response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }))
      })
      request.on('timeout', () => request.destroy(new Error('REQUEST_TIMEOUT')))
      request.on('error', reject)
      request.end(body)
    })
  }

  async identity(index = 0) {
    requireValue(Number.isSafeInteger(index) && index >= 0)
    const identities = JSON.parse(await readFile(this.config.oidc.testIdentitiesFile, 'utf8'))
    const identity = identities[index]
    requireValue(Array.isArray(identities) && typeof identity?.username === 'string' && identity.username.length && typeof identity.password === 'string' && identity.password.length)
    return identity
  }

  // One callback, carrying a code and the original state, sent with the exact transaction cookie of this flow.
  verifyCallback(state, callback) {
    requireValue(state.callbackRequests === 1 && callback.code && !callback.error)
    requireValue(callback.stateMatches)
    requireValue(callback.transactionValue === state.transactionValue)
  }

  async flow(action, index, negative, retainBrowser = false) {
    if (!this.browser) {
      this.directory = await mkdtemp(join(tmpdir(), 'ok170-browser-'))
      await chmod(this.directory, 0o700)
      // Playwright creates its ephemeral profile under the launching process TMPDIR.
      const previous = process.env.TMPDIR
      process.env.TMPDIR = this.directory
      try {
        this.browser = await chromium.launch({ headless: true, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, env: { ...process.env, HOME: this.directory, TMPDIR: this.directory } })
      } finally {
        if (previous === undefined) delete process.env.TMPDIR
        else process.env.TMPDIR = previous
      }
    }
    let state
    try {
      const started = this.now()
      state = await openFlow(this.browser, this.transport.bind(this), ORIGIN, negative)
      state.started = started
      state.identityIndex = index
      const cookies = await state.context.cookies(ORIGIN)
      state.transactionValue = cookies.find((cookie) => cookie.name === TRANSACTION)?.value
      requireValue(state.transactionValue)
      if (negative) return await this.isolatedFlow(state, index, negative)
      if (action !== 'park') {
        // The jar may hold only a session this callback sets.
        await state.context.clearCookies({ name: SESSION })
        const identity = await this.identity(index)
        if (this.config.live === true) state.sessionCreatedAt = this.now()
        const callback = await submitFlow(state, identity)
        this.verifyCallback(state, callback)
        requireValue(callback.status === 303)
        requireValue(callback.headers.location === '/')
        const minted = mintedSession(callback)
        requireValue(minted)
        const session = (await state.context.cookies(ORIGIN)).find((cookie) => cookie.name === SESSION)
        requireValue(session?.value === minted)
        state.cookie = `${SESSION}=${session.value}`
        state.valid = new Set()
        if (this.config.live === true) state.csrf = (await state.context.cookies(ORIGIN)).find((cookie) => cookie.name === '__Host-ok_console_csrf')?.value
        // Freeze the header before any session endpoint can clear the browser jar.
        const check = await this.transport(new URL(SESSION_PATH, ORIGIN), { headers: { cookie: state.cookie } })
        requireValue(check.status === 200)
        if (this.config.live === true) state.lastUsed = this.now()
        if (retainBrowser && this.config.live === true) state.browserRetained = true
        else await state.context.close()
      }
      const handle = randomUUID()
      this.handles.set(handle, state)
      this.records.push({ action, status: state.callback?.status ?? 200, codeIssued: state.callbackRequests > 0, elapsedMs: this.now() - state.started })
      return { ok: true, outcome: 'pass', handle, ...(action === 'park' ? { parked: true, codeIssued: state.callbackRequests > 0 } : { cookieSent: true, status: 200 }), elapsedMs: this.now() - state.started }
    } catch (error) {
      await state?.context.close().catch(() => {})
      throw error
    }
  }

  async isolatedFlow(state, index, scenario) {
    try {
      let callback = await submitFlow(state, await this.identity(index))
      // guard: live-isolated-callback-unavailable
      if (callback.status === 503) throw new Error('LIVE_UNAVAILABLE')
      // guard: live-isolated-callback-proof
      requireValue(state.callbackRequests === 1 && callback.code && !callback.error && callback.transactionValue === state.transactionValue)
      // guard: live-isolated-callback-state
      requireValue(callback.stateMatches === (scenario !== 'state-mismatch'))
      if (scenario === 'transaction-replay') {
        this.verifyCallback(state, callback)
        // guard: live-isolated-positive-status
        requireValue(callback.status === 303 && callback.headers.location === '/')
        const minted = mintedSession(callback)
        // guard: live-isolated-positive-cookie
        requireValue(minted)
        const csrf = (await state.context.cookies(ORIGIN)).find((cookie) => cookie.name === '__Host-ok_console_csrf')?.value
        // guard: live-isolated-positive-csrf
        requireValue(csrf)
        await state.context.clearCookies({ name: SESSION })
        // Retry the same browser navigation with its original transaction cookie.
        // Revoke the positive control's session even if the retry is inconclusive.
        state.replaying = true
        try {
          const replayPage = await state.context.newPage()
          await replayPage.goto(state.callbackUrl, { timeout: 15000 })
          callback = state.callback
          // guard: live-isolated-replay-proof
          requireValue(!state.failed && state.callbackRequests === 2 && callback.code && callback.stateMatches
            && callback.transactionValue === state.transactionValue)
        } finally {
          const closed = await this.transport(new URL(SESSION_PATH, ORIGIN), {
            method: 'DELETE', headers: { cookie: `${SESSION}=${minted}`, origin: ORIGIN, 'x-csrf-token': csrf },
          })
          // guard: live-isolated-logout-status
          requireValue(closed.status === 204)
          const revoked = await this.transport(new URL(SESSION_PATH, ORIGIN), { headers: { cookie: `${SESSION}=${minted}` } })
          // guard: live-isolated-logout-unavailable
          if (revoked.status === 503) throw new Error('LIVE_UNAVAILABLE')
          requireValue(revoked.status === 401 && errorCode(revoked.body) === 'UNAUTHENTICATED') // guard: live-isolated-revocation
        }
      }
      // guard: live-isolated-replay-unavailable
      if (callback.status === 503) throw new Error('LIVE_UNAVAILABLE')
      const [status, code] = {
        'unmapped': [403, 'OIDC_SUBJECT_UNMAPPED'],
        'state-mismatch': [401, 'OIDC_CALLBACK_REJECTED'],
        'transaction-replay': [401, 'OIDC_TRANSACTION_INVALID'],
      }[scenario]
      // guard: live-isolated-denial-status
      // guard: live-isolated-no-minted-cookie
      requireValue(callback.status === status && errorCode(callback.body) === code && !mintedSession(callback))
      // guard: live-isolated-no-browser-cookie
      requireValue(!(await state.context.cookies(ORIGIN)).some((cookie) => cookie.name === SESSION && cookie.value))
      const denial = await this.transport(new URL(SESSION_PATH, ORIGIN))
      // guard: live-isolated-session-unavailable
      if (denial.status === 503) throw new Error('LIVE_UNAVAILABLE')
      // guard: live-isolated-session-denied
      requireValue(denial.status === 401 && errorCode(denial.body) === 'UNAUTHENTICATED')
      return { ok: true, outcome: 'pass', status, records: [{ status: 401, cookieSent: false }], transactionCookieSent: true, newSession: false, elapsedMs: this.now() - state.started }
    } finally {
      await state.context.close()
    }
  }

  async probe(state, message, mark) {
    const { expectation } = message
    const freshIngress = expectation === 'withdrawn' && message.freshIngress === true
    const lastUsed = this.config.live === true ? state.lastUsed : state.started
    requireValue(state.cookie && ['valid', 'withdrawn', 'rejected'].includes(expectation))
    const routes = message.routes ?? (expectation === 'withdrawn' ? undefined : DEFAULT_ROUTES)
    requireValue(Array.isArray(routes) && routes.length > 0 && routes.every((route) => typeof route === 'string' && VIEW.test(route)) && new Set(routes).size === routes.length)
    if (expectation === 'withdrawn') requireValue(routes.length === 4 && new Set(routes.map(viewKind)).size === 4)
    const replicas = message.replicas
    requireValue(Array.isArray(replicas) && replicas.length === 2)
    replicas.forEach((replica, slot) => requireValue(replica?.slot === slot && typeof replica.podName === 'string' && POD.test(replica.podName) && validPort(replica.port)))
    requireValue(replicas[0].podName !== replicas[1].podName && replicas[0].port !== replicas[1].port)
    const keys = replicas.map((replica) => JSON.stringify([replica.slot, routes]))
    if (expectation === 'rejected') requireValue(keys.every((key) => state.valid.has(key)))
    const channels = [{ attribution: 'ingress-tls', slot: null, podName: null }, ...replicas.map((replica) => ({ attribution: 'port-forward-http', slot: replica.slot, podName: replica.podName, port: replica.port }))]
    const records = []
    // Every channel sees the protected routes before /auth/session (L240).
    for (const route of [...routes, SESSION_PATH]) {
      const session = route === SESSION_PATH
      const [status, code] = expectation === 'rejected' ? (session ? [401, 'UNAUTHENTICATED'] : [403, 'FORBIDDEN'])
        : expectation === 'withdrawn' && !session ? [503, 'SOURCE_UNAVAILABLE'] : [200, undefined]
      for (const channel of channels) {
        if (this.now() - lastUsed >= IDLE_MS) return { ok: false, outcome: 'inconclusive', reason: 'IDLE_MARGIN', records }
        const result = await this.transport(new URL(route, ORIGIN), { headers: { cookie: state.cookie }, ...(channel.port ? { port: channel.port } : { freshConnection: freshIngress }) })
        const finishedAt = this.now()
        const record = { slot: channel.slot, podName: channel.podName, route: session ? 'session' : 'protected', attribution: channel.attribution, status: result.status, cookieSent: true, elapsedMs: finishedAt - state.started }
        records.push(record)
        if (records.length === 1) mark('firstRecordMs')
        if (records.length === (routes.length + 1) * channels.length) mark('lastRecordMs')
        this.records.push(record)
        if (finishedAt - lastUsed >= IDLE_MS) return { ok: false, outcome: 'inconclusive', reason: 'IDLE_MARGIN', records }
        requireValue(result.status === status)
        // httpSession.mjs:37-40 => 401 UNAUTHENTICATED; app.mjs:309 => 403 FORBIDDEN; app.mjs:322 => 503 SOURCE_UNAVAILABLE.
        if (code) requireValue(errorCode(result.body) === code)
      }
    }
    if (expectation === 'withdrawn' && message.verifyUi === true) await this.verifyWithdrawnUi(state, mark, freshIngress)
    if (this.config.live === true && expectation !== 'rejected') state.lastUsed = this.now()
    if (expectation !== 'rejected') for (const key of keys) state.valid.add(key)
    return { ok: true, outcome: 'pass', records }
  }

  async verifyWithdrawnUi(state, mark, freshIngress) {
    const context = await this.browser.newContext({ acceptDownloads: false, serviceWorkers: 'block' })
    mark('uiContextOpenMs')
    let unavailable = false
    try {
      await context.route('**/*', async (route) => {
        try {
          const url = new URL(route.request().url())
          if (url.origin !== ORIGIN || route.request().method() !== 'GET') { await route.abort(); return }
          const response = await this.transport(url, { headers: { cookie: state.cookie }, freshConnection: freshIngress })
          // The verdict follows the LAST overview response, so a later non-503 clears it.
          if (url.pathname === '/api/console/v0/overview') unavailable = response.status === 503 && errorCode(response.body) === 'SOURCE_UNAVAILABLE'
          const headers = { ...response.headers }
          for (const name of ['content-length', 'content-encoding', 'transfer-encoding', 'set-cookie', 'location']) delete headers[name]
          await route.fulfill({ status: response.status, headers, body: response.body })
        } catch { await route.abort().catch(() => {}) }
      })
      const page = await context.newPage()
      await page.goto(ORIGIN + '/#/overview', { timeout: 15000 })
      mark('uiLoadDoneMs')
      // A fresh context has no prior data, so the Console renders its full-page LoadFailure (App.tsx
      // `observation.error && !data`), never the "Observation refresh failed" banner shown over old data.
      const failure = page.locator('main.load-failure[role="alert"]')
      await failure.getByRole('heading', { name: 'Platform data is unavailable', exact: true }).waitFor({ timeout: 15000 })
      mark('uiTextFoundMs')
      try {
        const code = ((await failure.locator('small').first().textContent()) ?? '').split(' · ')[0].trim()
        requireValue(unavailable && code === 'SOURCE_UNAVAILABLE' && await page.locator('#main-content').count() === 0
          && await page.getByText('Current', { exact: true }).count() === 0) // guard: run-withdrawn-ui
      } finally { mark('uiVerdictMs') }
    } finally { await context.close() }
  }

  async resume(state, control = false, retainSession = false) {
    requireValue(!state.cookie && !state.consumed)
    // The negative resume is evidence only after a same-epoch control passed on this runner.
    requireValue(control || this.controlPassed)
    state.consumed = true
    let armed = false
    try {
      if (this.now() - state.started >= 300000) return { ok: false, outcome: 'inconclusive', reason: 'PARK_EXPIRED', elapsedMs: this.now() - state.started }
      await state.context.clearCookies({ name: SESSION })
      const callback = await submitFlow(state, await this.identity(state.identityIndex))
      const elapsedMs = this.now() - state.started
      if (elapsedMs >= 300000) return { ok: false, outcome: 'inconclusive', reason: 'PARK_EXPIRED', elapsedMs }
      const transactionCookieSent = callback.transactionValue === state.transactionValue
      this.records.push({ action: control ? 'resume-control' : 'resume', status: callback.status, elapsedMs, transactionCookieSent })
      this.verifyCallback(state, callback)
      if (control) {
        requireValue(callback.status === 303 && callback.headers.location === '/')
        const minted = mintedSession(callback)
        requireValue(minted)
        requireValue((await state.context.cookies(ORIGIN)).find((cookie) => cookie.name === SESSION)?.value === minted)
        const sessionCheck = await this.transport(new URL(SESSION_PATH, ORIGIN), { headers: { cookie: `${SESSION}=${minted}` } })
        requireValue(sessionCheck.status === 200)
        if (retainSession && this.config.live === true) {
          state.cookie = `${SESSION}=${minted}`
          state.csrf = (await state.context.cookies(ORIGIN)).find((cookie) => cookie.name === '__Host-ok_console_csrf')?.value
          state.lastUsed = this.now()
          state.valid = new Set()
        }
        armed = true
        return { ok: true, outcome: 'pass', control: true, status: callback.status, transactionCookieSent, elapsedMs }
      }
      requireValue(callback.status === 401 && errorCode(callback.body) === 'OIDC_TRANSACTION_INVALID')
      requireValue(!(await state.context.cookies(ORIGIN)).some((cookie) => cookie.name === SESSION && cookie.value))
      requireValue(!(callback.headers['set-cookie'] ?? []).some((cookie) => cookie.startsWith(`${SESSION}=`) && !cookie.startsWith(`${SESSION}=;`)))
      const transaction = (await state.context.cookies(ORIGIN)).find((cookie) => cookie.name === TRANSACTION)
      const denial = await this.transport(new URL('/api/console/v0/overview', ORIGIN), { headers: { ...(transaction ? { cookie: `${TRANSACTION}=${transaction.value}` } : {}) } })
      this.records.push({ action: 'resume-protected', status: denial.status })
      requireValue(denial.status === 403)
      requireValue(errorCode(denial.body) === 'FORBIDDEN')
      return { ok: true, outcome: 'pass', status: callback.status, protectedStatus: denial.status, transactionCookieSent, newSession: false, elapsedMs }
    } finally {
      // One close per flow; the control arms only after its context is gone.
      await state.context.close()
      if (armed) this.controlPassed = true
    }
  }

  // Every resource is attempted; anything that fails stays recorded so a retry can finish it.
  async teardown() {
    this.closed = true
    for (const state of this.handles.values()) await state.context?.close().catch(() => {})
    this.handles.clear()
    let failed = false
    if (this.browser) {
      try { await this.browser.close(); this.browser = undefined } catch { failed = true }
    }
    if (this.directory) {
      try { await rm(this.directory, { recursive: true, force: true }); this.directory = undefined } catch { failed = true }
    }
    requireValue(!failed)
    return { ok: true, outcome: 'pass', closed: true }
  }

  failure(error) {
    if (error.message === 'LIVE_UNAVAILABLE') return { ok: false, outcome: 'inconclusive', reason: error.message, status: 503 }
    return { ok: false, outcome: 'fail', reason: REASONS.includes(error.message) ? error.message : 'TRANSPORT_OR_INPUT_FAILED', records: [...this.records] }
  }

  async execute(message, mark = () => {}) {
    try { return await this.run(message, mark) } catch (error) { return this.failure(error) }
  }

  async run(message, mark) {
    // Close-all is terminal: no browser or flow may start afterwards; only teardown may be retried.
    const closeAll = message.action === 'close' && !message.handle
    if (this.closed && !closeAll) fail()
    if (liveActions.has(message.action)) return executeLiveAction(this, message)
    if (closeAll) return this.teardown()
    if (message.action === 'close') {
      if (message.handle) {
        const state = this.handles.get(message.handle)
        requireValue(state)
        await state.context.close().catch(() => {})
        this.handles.delete(message.handle)
      }
      return { ok: true, outcome: 'pass', closed: true }
    }
    if (['login', 'fresh-login', 'park'].includes(message.action)) return this.flow(message.action, message.identity ?? 0, undefined, message.retainBrowser === true)
    const state = this.handles.get(message.handle)
    requireValue(state)
    if (message.action === 'probe') return this.probe(state, message, mark)
    if (message.action === 'resume' || message.action === 'resume-control') return this.resume(state, message.action === 'resume-control', message.retainSession)
    fail()
  }
}

export async function serve({ socket = false } = {}) {
  let runner, server, directory
  let queue = Promise.resolve()
  let shuttingDown = false
  let cleaned
  const connections = new Set()
  const readers = new Set()
  // Idempotent; always runs on the queue, after the active command (e.g. a browser launch).
  const cleanup = () => (cleaned ??= (async () => {
    for (const reader of readers) reader.close()
    let closed = !runner
    for (let attempt = 0; !closed && attempt < 3; attempt++) closed = (await runner.execute({ action: 'close' })).ok
    // Leftover browser state must not look like a clean exit.
    if (!closed) process.exitCode = 1
    // Closing the runner ends the service: idle clients must not keep it alive.
    for (const connection of connections) connection.destroy()
    server?.close()
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => { process.exitCode = 1 })
  })())
  const shutdown = () => { shuttingDown = true; queue = queue.then(cleanup) }
  const listen = (input, output) => {
    const lines = createInterface({ input })
    readers.add(lines)
    lines.once('close', () => readers.delete(lines))
    lines.on('line', (line) => {
      const received = performance.now()
      queue = queue.then(async () => {
        // Work queued behind a close-all or a signal never runs.
        if (shuttingDown) {
          if (output.writable) output.write('{"ok":false,"outcome":"fail","reason":"RUNNER_CLOSED","records":[]}\n')
          return
        }
        let closing = false
        let result
        try {
          const message = JSON.parse(line)
          requireValue(message && typeof message === 'object')
          runner ??= new SessionRunner(message.config)
          const report = (milestone) => {
            if (message.reportProbeTiming === true && output.writable) {
              output.write(JSON.stringify({ probeTiming: { milestone, elapsedMs: performance.now() - received } }) + '\n')
            }
          }
          result = await runner.execute(message, report)
          closing = message.action === 'close' && !message.handle
        } catch (error) { result = { ok: false, outcome: 'fail', reason: REASONS.includes(error.message) ? error.message : 'TRANSPORT_OR_INPUT_FAILED', records: runner?.records ?? [] } }
        output.write(`${JSON.stringify(result)}\n`)
        if (closing) { shuttingDown = true; await cleanup(); input.destroy() }
      })
    })
    if (!socket) lines.on('close', () => { queue = queue.then(cleanup) })
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  process.once('SIGHUP', shutdown)
  // Startup runs on the queue too, so a signal during startup cleans up what startup acquired.
  // A command pipelined behind close-all on the same socket is never run; its connection is closed.
  const startup = async () => {
    directory = await mkdtemp(join(tmpdir(), 'ok170-session-'))
    await chmod(directory, 0o700)
    const path = join(directory, 'runner.sock')
    server = net.createServer((connection) => {
      connections.add(connection)
      connection.on('error', () => {})
      connection.once('close', () => connections.delete(connection))
      listen(connection, connection)
    })
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve) })
    await chmod(path, 0o600)
    if (!shuttingDown) process.stdout.write(`${JSON.stringify({ socket: path })}\n`)
  }
  if (socket) {
    // A failed startup releases what it acquired; the queue itself never rejects.
    let failure
    await (queue = queue.then(startup).catch(async (error) => { failure = error; shuttingDown = true; await cleanup() }))
    if (failure) throw failure
  }
  else listen(process.stdin, process.stdout)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  serve({ socket: process.argv[2] === '--socket' }).catch(() => {
    process.stdout.write('{"ok":false,"outcome":"fail","reason":"STARTUP_FAILED","records":[]}\n')
    process.exitCode = 1
  })
}
