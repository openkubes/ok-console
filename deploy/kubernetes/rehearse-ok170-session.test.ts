// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import https from 'node:https'
import http from 'node:http'
import net from 'node:net'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, readFile, writeFile, readdir, rm, stat, mkdir } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { checkSessionOutcome, startSession } from './rehearse-ok170/session.mjs'

const sourceDir = fileURLToPath(new URL('./rehearse-ok170/session-runner/', import.meta.url))
const planted = { cookie: 'FAKE_COOKIE_170_PRIVATE', password: 'FAKE_PASSWORD_170_PRIVATE', secret: 'FAKE_CLIENT_SECRET_170_PRIVATE', transaction: 'FAKE_TRANSACTION_170_PRIVATE' }
const origin = 'https://console.ok-shared.internal'
const sessionPath = '/api/console/v0/auth/session'
const overview = '/api/console/v0/overview'
const clusters = '/api/console/v0/clusters'
let directory: string, moduleDir: string
let server: https.Server, first: http.Server, second: http.Server, third: http.Server, fourth: http.Server, idp: https.Server
let port: number, secondPort: number, thirdPort: number, fourthPort: number, idpPort: number, ingressPort: number
let epoch = 1, startedEpoch = 1, sessionEpoch = 1, issued = 0
let rejectionStatus = 401, rejectionCode = 'OIDC_TRANSACTION_INVALID', mintOnReject = false, denyProtected = true
let now = 0
const requests: { path: string; cookie: string; host: string; replica: string; peerPort?: number }[] = []
let config: { ingressAddress: string; ingressPort: number; ingressCaFile: string; oidc: { address: string; caFile: string; testIdentitiesFile: string; clientSecretFile: string; clientId: string } }
// Dynamic imports keep the same executable harness usable for one-site guard removal.
let Runner: typeof import('./rehearse-ok170/session-runner/runner.mjs').SessionRunner
let runner: InstanceType<typeof Runner>

// Each selector is unique in production source. Run one named test after removing
// the indicated guard; its nonzero exit is the acceptance discriminator.
const mutations: Record<string, [string, string, string]> = {
  output: ['runner.mjs', 'cookieSent: true, status: 200', 'cookieSent: state.cookie, status: 200'],
  tls: ['runner.mjs', 'rejectUnauthorized: true', 'rejectUnauthorized: false'],
  config: ['runner.mjs', 'requireValue(config?.oidc?.testIdentitiesFile && config.oidc.caFile && config.ingressCaFile && net.isIP(config.ingressAddress))', ''],
  configOptional: ['runner.mjs', 'requireValue((config.ingressPort === undefined || validPort(config.ingressPort)) && (config.oidc.address === undefined || net.isIP(config.oidc.address)))', ''],
  debug: ['runner.mjs', 'requireValue(!unsafeRuntime())', ''],
  keylogEnv: ['runner.mjs', '|| process.env.SSLKEYLOGFILE || /--', '|| /--'],
  keylogOption: ['runner.mjs', '/--(?:tls-keylog|inspect)/', '/--(?:inspect)/'],
  scheme: ['runner.mjs', "requireValue(url.protocol === 'https:' && !url.username && !url.password)", ''],
  host: ['runner.mjs', "requireValue(consoleHost || url.hostname === 'keycloak.ok-shared.internal')", ''],
  identity: ['runner.mjs', "requireValue(Array.isArray(identities) && typeof identity?.username === 'string' && identity.username.length && typeof identity.password === 'string' && identity.password.length)", ''],
  identityIndex: ['runner.mjs', 'requireValue(Number.isSafeInteger(index) && index >= 0)', ''],
  transaction: ['runner.mjs', 'requireValue(state.transactionValue)', ''],
  callback: ['runner.mjs', 'requireValue(callback.status === 303)', ''],
  callbackCode: ['runner.mjs', 'requireValue(state.callbackRequests === 1 && callback.code && !callback.error)', ''],
  callbackError: ['runner.mjs', ' && callback.code && !callback.error)', ' && callback.code)'],
  callbackState: ['runner.mjs', 'requireValue(callback.stateMatches)', ''],
  transactionMatch: ['runner.mjs', 'requireValue(callback.transactionValue === state.transactionValue)', ''],
  loginSession: ['runner.mjs', 'requireValue(session?.value === minted)', ''],
  loginCheck: ['runner.mjs', 'requireValue(check.status === 200)', ''],
  probeState: ['runner.mjs', "requireValue(state.cookie && ['valid', 'withdrawn', 'rejected'].includes(expectation))", ''],
  routes: ['runner.mjs', "requireValue(Array.isArray(routes) && routes.length > 0 && routes.every((route) => typeof route === 'string' && VIEW.test(route)) && new Set(routes).size === routes.length)", ''],
  routesUnique: ['runner.mjs', ' && new Set(routes).size === routes.length)', ')'],
  freshWithdrawnIngress: ['runner.mjs', '{ freshConnection: freshIngress }', '{}'],
  probeProgress: ['runner.mjs', "if (message.reportProbeTiming === true && output.writable)", "if (false)"],
  withdrawnUi: ['runner.mjs', "&& await page.getByText('Current', { exact: true }).count() === 0) // guard: run-withdrawn-ui", ') // guard: run-withdrawn-ui'],
  withdrawnUiCode: ['runner.mjs', "code === 'SOURCE_UNAVAILABLE' && await", 'true && await'],
  withdrawnUiShell: ['runner.mjs', "await page.locator('#main-content').count() === 0", 'true'],
  withdrawnRoutes: ['runner.mjs', "if (expectation === 'withdrawn') requireValue(routes.length === 4 && new Set(routes.map(viewKind)).size === 4)", ''],
  replicas: ['runner.mjs', 'requireValue(Array.isArray(replicas) && replicas.length === 2)', ''],
  replica: ['runner.mjs', "replicas.forEach((replica, slot) => requireValue(replica?.slot === slot && typeof replica.podName === 'string' && POD.test(replica.podName) && validPort(replica.port)))", ''],
  replicasDistinct: ['runner.mjs', 'requireValue(replicas[0].podName !== replicas[1].podName && replicas[0].port !== replicas[1].port)', ''],
  replicasDistinctPort: ['runner.mjs', ' && replicas[0].port !== replicas[1].port)', ')'],
  replicaPortMax: ['runner.mjs', 'port > 0 && port <= 65535', 'port > 0'],
  lifetime: ['runner.mjs', "if (this.now() - lastUsed >= IDLE_MS) return { ok: false, outcome: 'inconclusive', reason: 'IDLE_MARGIN', records }\n        const result", 'const result'],
  lifetimeAfter: ['runner.mjs', "if (finishedAt - lastUsed >= IDLE_MS) return { ok: false, outcome: 'inconclusive', reason: 'IDLE_MARGIN', records }\n        requireValue(result.status === status)", 'requireValue(result.status === status)'],
  status: ['runner.mjs', 'requireValue(result.status === status)', ''],
  resumeState: ['runner.mjs', 'requireValue(!state.cookie && !state.consumed)', ''],
  expired: ['runner.mjs', "if (this.now() - state.started >= 300000) return { ok: false, outcome: 'inconclusive', reason: 'PARK_EXPIRED', elapsedMs: this.now() - state.started }", ''],
  expiredDuring: ['runner.mjs', "if (elapsedMs >= 300000) return { ok: false, outcome: 'inconclusive', reason: 'PARK_EXPIRED', elapsedMs }", ''],
  loginLocation: ['runner.mjs', "requireValue(callback.headers.location === '/')", ''],
  loginSetCookie: ['runner.mjs', 'requireValue(minted)\n        const session', 'const session'],
  validFirst: ['runner.mjs', "if (expectation === 'rejected') requireValue(keys.every((key) => state.valid.has(key)))", ''],
  bodyCode: ['runner.mjs', 'if (code) requireValue(errorCode(result.body) === code)', ''],
  controlPassed: ['runner.mjs', 'requireValue(control || this.controlPassed)', ''],
  controlStatus: ['runner.mjs', "requireValue(callback.status === 303 && callback.headers.location === '/')", ''],
  controlSetCookie: ['runner.mjs', 'requireValue(minted)\n        requireValue((await', 'requireValue((await'],
  controlSession: ['runner.mjs', 'requireValue((await state.context.cookies(ORIGIN)).find((cookie) => cookie.name === SESSION)?.value === minted)', ''],
  denialCode: ['runner.mjs', "requireValue(errorCode(denial.body) === 'FORBIDDEN')", ''],
  portHost: ['runner.mjs', 'requireValue(!port || (consoleHost && validPort(port)))', ''],
  codeIssuedRecord: ['runner.mjs', 'codeIssued: state.callbackRequests > 0, elapsedMs', 'codeIssued: false, elapsedMs'],
  schemePassword: ['runner.mjs', '!url.username && !url.password)', '!url.username)'],
  identityPassword: ['runner.mjs', " && typeof identity.password === 'string' && identity.password.length)", ')'],
  rejectionCode: ['runner.mjs', "callback.status === 401 && errorCode(callback.body) === 'OIDC_TRANSACTION_INVALID'", 'callback.status === 401'],
  rejection: ['runner.mjs', "requireValue(callback.status === 401 && errorCode(callback.body) === 'OIDC_TRANSACTION_INVALID')", ''],
  newSession: ['runner.mjs', 'requireValue(!(await state.context.cookies(ORIGIN)).some((cookie) => cookie.name === SESSION && cookie.value))', ''],
  setSession: ['runner.mjs', "requireValue(!(callback.headers['set-cookie'] ?? []).some((cookie) => cookie.startsWith(`${SESSION}=`) && !cookie.startsWith(`${SESSION}=;`)))", ''],
  protected: ['runner.mjs', 'requireValue(denial.status === 403)', ''],
  handle: ['runner.mjs', 'requireValue(state)\n        await state.context.close()', 'await state.context.close()'],
  closeAll: ['runner.mjs', 'for (const connection of connections) connection.destroy()', ''],
  keylogUnderscore: ['runner.mjs', ".replaceAll('_', '-'))", ')'],
  closedRunner: ['runner.mjs', 'if (this.closed && !closeAll) fail()', ''],
  teardownRetry: ['runner.mjs', '(this.closed && !closeAll)', '(this.closed)'],
  teardownKeep: ['runner.mjs', 'try { await this.browser.close(); this.browser = undefined } catch { failed = true }', 'try { await this.browser.close() } catch { failed = true } finally { this.browser = undefined }'],
  playwrightSignals: ['runner.mjs', 'handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, ', ''],
  clearSessionLogin: ['runner.mjs', '// The jar may hold only a session this callback sets.\n        await state.context.clearCookies({ name: SESSION })', ''],
  clearSessionResume: ['runner.mjs', 'await state.context.clearCookies({ name: SESSION })\n      const callback = await submitFlow(state, await this.identity(state.identityIndex))', 'const callback = await submitFlow(state, await this.identity(state.identityIndex))'],
  startupQueue: ['runner.mjs', 'await (queue = queue.then(startup).catch(', 'await (startup().catch('],
  controlArmAfterClose: ['runner.mjs', 'await state.context.close()\n      if (armed) this.controlPassed = true', 'if (armed) this.controlPassed = true\n      await state.context.close()'],
  controlSingleClose: ['runner.mjs', 'armed = true\n', 'armed = true\n        await state.context.close()\n'],
  afterCallback: ['flows.mjs', "if (state.callback && !state.replaying) { await route.abort('blockedbyclient'); return }", ''],
  cleanupExit: ['runner.mjs', 'if (!closed) process.exitCode = 1', ''],
  cleanupRetry: ['runner.mjs', '!closed && attempt < 3', '!closed && attempt < 1'],
  sighup: ['runner.mjs', "process.once('SIGHUP', shutdown)", ''],
  startupCleanup: ['runner.mjs', '.catch(async (error) => { failure = error; shuttingDown = true; await cleanup() })', '.catch((error) => { failure = error })'],
  controlCheck: ['runner.mjs', 'requireValue(sessionCheck.status === 200)', ''],
  queuedAfterClose: ['runner.mjs', 'if (shuttingDown) {', 'if (false) {'],
  signalQueue: ['runner.mjs', "process.once('SIGTERM', shutdown)", "process.once('SIGTERM', () => { void cleanup() })"],
  codeSingle: ['flows.mjs', 'codes.length === 1 && ', ''],
  codeEmpty: ['flows.mjs', " && codes[0] !== ''", ''],
  stateSingle: ['flows.mjs', 'states.length === 1 && ', ''],
  cookieSingle: ['flows.mjs', 'return values.length === 1 && values[0] ?', 'return values[0] ?'],
  form: ['flows.mjs', "if (state.failed || state.callback || new URL(state.page.url()).hostname !== 'keycloak.ok-shared.internal') throw new Error('FLOW_INVALID')", ''],
  startState: ['flows.mjs', "if (state.startRequests !== 1 || !state.expectedState) throw new Error('FLOW_INVALID')", ''],
  submitted: ['flows.mjs', "if (state.failed || !state.callback) throw new Error('FLOW_INVALID')", ''],
}

const listen = async (target: http.Server) => {
  await new Promise<void>((resolve) => target.listen(0, '0.0.0.0', resolve))
  return (target.address() as net.AddressInfo).port
}
const close = (target: http.Server) => new Promise<void>((resolve) => { target.closeAllConnections(); target.close(() => resolve()) })
const cookie = `__Host-ok_console_session=${planted.cookie}`
const transaction = `__Host-ok_console_oidc=${planted.transaction}`
let omitTransaction = false, loginStatus = 303, omitSession = false, sessionStatus = 200
let formOnConsole = false, rejectCookieExpired = false
let advanceDuring = false
let probeCode: string | undefined
let loginLocation = '/'
let largeAsset = false
let foreignRedirect = false
let sessionAtStart = false
let sessionAtLanding = false
const goodCallback = 'code=FAKE_CODE_PRIVATE&state=FAKE_STATE_PRIVATE'
let withdrawnUi: boolean | 'wrong-code' | 'shell' | undefined
let withdrawn = false, startState = true, insecureSession = false, advanceOnLast = false, callbackQuery = goodCallback
let sessionCode: string | undefined, loginCookieExpired = false, doubleSession = false
let onCredentials: (() => Promise<void>) | undefined
const testCsrf = 'FIXTURE_PRIVATE_CSRF'
let liveFixture: { consumed: boolean; revoked: boolean; expired: boolean; callback503?: boolean; permitForbidden?: boolean } | undefined
const serveConsole = (replica: string): https.RequestListener => (request, response) => {
  const url = new URL(request.url!, origin)
  requests.push({ path: url.pathname, cookie: request.headers.cookie ?? '', host: request.headers.host!, replica, peerPort: request.socket.remotePort })
  if (liveFixture && url.pathname.endsWith('/oidc/start')) liveFixture.consumed = false
  if (liveFixture && url.pathname.endsWith('/oidc/callback')) {
    const error = (status: number, code: string) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code } }))
    const consumed = liveFixture.consumed
    liveFixture.consumed = true
    if (liveFixture.callback503) { error(503, 'OIDC_UNAVAILABLE'); return }
    if (consumed || request.headers.cookie !== transaction) { error(401, 'OIDC_TRANSACTION_INVALID'); return }
    if (url.searchParams.get('state') !== 'FAKE_STATE_PRIVATE') { error(401, 'OIDC_CALLBACK_REJECTED'); return }
    if (url.searchParams.get('code') === 'FAKE_UNMAPPED') { error(403, 'OIDC_SUBJECT_UNMAPPED'); return }
    liveFixture.revoked = false
    response.writeHead(303, { location: '/', 'set-cookie': [cookie + '; Path=/; Secure; HttpOnly', '__Host-ok_console_csrf=' + testCsrf + '; Path=/; Secure'] }).end()
    return
  }
  if (liveFixture && url.pathname === '/') {
    response.setHeader('content-type', 'text/html')
    response.end(`<nav aria-label="Primary navigation"><a href="#/clusters">Clusters</a></nav>
      <script>
        Promise.all(['${sessionPath}', '${overview}', '${clusters}'].map(path => fetch(path))).then(async replies => {
          if (replies.every(reply => reply.status === 200)) {
            const main = document.createElement('main');
            main.id = 'main-content';
            function show() { main.innerHTML = '<h1>' + (location.hash === '#/clusters' ? 'Clusters' : 'Overview') + '</h1>'; }
            addEventListener('hashchange', show);
            show(); document.body.append(main);
          }
        });
      </script>`)
    return
  }
  if (liveFixture && [sessionPath, overview, clusters].includes(url.pathname)) {
    if (request.method === 'DELETE' && url.pathname === sessionPath) {
      const refused = request.headers.origin !== origin || request.headers['x-csrf-token'] !== testCsrf
      if (refused && !liveFixture.permitForbidden) {
        response.writeHead(403).end(JSON.stringify({ error: { code: 'CSRF_REJECTED' } }))
      } else {
        liveFixture.revoked = true
        response.writeHead(204).end()
      }
      return
    }
    const valid = request.headers.cookie?.split(/;\s*/).includes(cookie) && !liveFixture.revoked && !liveFixture.expired
    const denied = url.pathname === sessionPath ? [401, 'UNAUTHENTICATED'] : [403, 'FORBIDDEN']
    response.writeHead(valid ? 200 : Number(denied[0])).end(JSON.stringify(valid ? { data: { subject: { id: 'fixed-identity', method: 'OIDC' }, scope: { tenantIds: ['fixture'] }, session: { issuedAt: '2026-12-10T00:00:00Z' } } } : { error: { code: denied[1] } }))
    return
  }
  if (url.pathname.endsWith('/oidc/start')) {
    startedEpoch = epoch
    const startCookies = [...(omitTransaction ? [] : [`${transaction}; Path=/; Secure; HttpOnly; SameSite=Lax`]), ...(sessionAtStart ? [`${cookie}; Path=/; Secure; HttpOnly; SameSite=Lax`] : [])]
    response.writeHead(302, { location: formOnConsole ? '/form?state=FAKE_STATE_PRIVATE' : `https://keycloak.ok-shared.internal:${idpPort}/form${startState ? '?state=FAKE_STATE_PRIVATE' : ''}`, ...(startCookies.length ? { 'set-cookie': startCookies } : {}) }).end()
  } else if (url.pathname === '/form') {
    response.setHeader('content-type', 'text/html')
    response.end('<form><input id="username"><input id="password"><button id="kc-login">Login</button></form>')
  } else if (url.pathname.endsWith('/oidc/callback')) {
    if (advanceDuring) now = 300000
    if (startedEpoch === epoch) {
      sessionEpoch = epoch
      // Real BFF: bff/security/oidc.mjs:88,173-175 (303, Location=/, session cookie).
      const minted = `${cookie}; Path=/; ${insecureSession ? '' : 'Secure; '}HttpOnly; SameSite=Lax${loginCookieExpired ? '; Max-Age=0' : ''}`
      response.writeHead(loginStatus, { location: loginLocation, ...(!omitSession ? { 'set-cookie': doubleSession ? [minted, '__Host-ok_console_session=SECOND; Path=/; Secure; HttpOnly'] : minted } : {}) }).end()
    } else {
      response.writeHead(rejectionStatus, { 'content-type': 'application/json', ...(mintOnReject ? { 'set-cookie': `${cookie}; Path=/; Secure; HttpOnly; ${rejectCookieExpired ? 'Max-Age=0;' : ''}` } : {}) }).end(JSON.stringify({ error: { code: rejectionCode } }))
    }
  } else if (url.pathname === sessionPath) {
    // The final request of a probe (session, last slot) can outlast the idle margin.
    if (advanceOnLast && replica === 'pod-b') now = 900000
    response.writeHead(epoch === sessionEpoch ? sessionStatus : 401, { 'content-type': 'application/json', ...(epoch === sessionEpoch ? {} : { 'set-cookie': '__Host-ok_console_session=; Path=/; Secure; Max-Age=0' }) }).end(JSON.stringify({ error: { code: sessionCode ?? probeCode ?? 'UNAUTHENTICATED' } }))
  } else if (url.pathname.startsWith('/api/')) {
    // Real BFF: authorization (app.mjs:309) precedes the source read (app.mjs:322).
    const valid = epoch === sessionEpoch
    response.writeHead(valid ? (withdrawn ? 503 : 200) : denyProtected ? 403 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: probeCode ?? (valid && withdrawn ? 'SOURCE_UNAVAILABLE' : 'FORBIDDEN') } }))
  } else if (url.pathname === '/' && withdrawnUi !== undefined) {
    response.setHeader('content-type', 'text/html')
    // Mirrors the Console's first-load LoadFailure (App.tsx: observation.error && !data).
    // Unsafe variants: exact Current, the data shell beside the alert, or another rendered code.
    const before = withdrawnUi === true ? '<p>Current</p>' : withdrawnUi === 'shell' ? '<main id="main-content"><p>Current, freshness-bound observation</p></main>' : ''
    const wrong = withdrawnUi === 'wrong-code'
    response.end(`<div id="app">${before}</div><script>
      fetch('${overview}').then(async (r) => {
        const code = ${wrong ? "'NETWORK_ERROR'" : '(await r.json()).error.code'}
        if (r.status !== 200) document.getElementById('app').insertAdjacentHTML('beforeend',
          '<main class="loading load-failure" role="alert"><h1>Platform data is unavailable</h1><p>${wrong ? 'SOURCE_UNAVAILABLE upstream.' : 'Source unavailable.'}</p><small>' + code + '</small></main>')
      })
    </script>`)
  } else if (url.pathname === '/large.js') { response.end(' '.repeat(3 * 1024 * 1024)) }
  else {
    // A valid same-value session set by the landing page, after the callback's own cookie.
    if (sessionAtLanding && url.pathname === '/') response.setHeader('set-cookie', `${cookie}; Path=/; Secure; HttpOnly`)
    response.setHeader('content-type', 'text/html'); response.end(`<html>Console${largeAsset ? '<script src="/large.js"></script>' : ''}</html>`)
  }
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ok170-session-test-'))
  moduleDir = await mkdtemp(join(sourceDir, '.guard-'))
  const mutate = process.env.OK170_SESSION_MUTATION
  if (mutate && !mutations[mutate]) throw new Error('Unknown mutation')
  for (const file of ['runner.mjs', 'flows.mjs', 'live-actions.mjs']) {
    let source = await readFile(join(sourceDir, file), 'utf8')
    if (mutate && mutations[mutate][0] === file) {
      const [, before, after] = mutations[mutate]
      expect(source.split(before).length, `unique site ${mutate}`).toBe(2)
      source = source.replace(before, after)
    }
    await writeFile(join(moduleDir, file), source)
  }
  Runner = (await import(pathToFileURL(join(moduleDir, 'runner.mjs')).href)).SessionRunner
  // Certificates and the explicitly supplied identity inputs are the only disk credentials.
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(directory, 'ca.key'), '-out', join(directory, 'ca.pem'), '-days', '1', '-subj', '/CN=Rehearsal Test CA'], { stdio: 'ignore' })
  execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(directory, 'server.key'), '-out', join(directory, 'server.csr'), '-subj', '/CN=console.ok-shared.internal'], { stdio: 'ignore' })
  await writeFile(join(directory, 'extensions'), 'subjectAltName=DNS:console.ok-shared.internal,DNS:keycloak.ok-shared.internal,DNS:foreign.internal\nextendedKeyUsage=serverAuth\n')
  execFileSync('openssl', ['x509', '-req', '-in', join(directory, 'server.csr'), '-CA', join(directory, 'ca.pem'), '-CAkey', join(directory, 'ca.key'), '-CAcreateserial', '-out', join(directory, 'server.pem'), '-days', '1', '-extfile', join(directory, 'extensions')], { stdio: 'ignore' })
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(directory, 'wrong.key'), '-out', join(directory, 'wrong.pem'), '-days', '1', '-subj', '/CN=Wrong CA'], { stdio: 'ignore' })
  const tls = { key: await readFile(join(directory, 'server.key')), cert: await readFile(join(directory, 'server.pem')) }
  server = https.createServer(tls, serveConsole('ingress'))
  first = http.createServer(serveConsole('pod-a'))
  second = http.createServer(serveConsole('pod-b'))
  third = http.createServer(serveConsole('pod-c'))
  fourth = http.createServer(serveConsole('pod-d'))
  idp = https.createServer(tls, (request, response) => {
    if (request.method === 'POST') {
      let body = ''
      request.on('data', (chunk) => { body += chunk })
      request.on('end', async () => {
        expect(new URLSearchParams(body).get('password')).toBe(planted.password)
        issued++
        // Lets a test inspect the runner's files while credentials are being submitted.
        await onCredentials?.()
        response.writeHead(302, { location: foreignRedirect ? 'https://foreign.internal/landing' : `${origin}/api/console/v0/auth/oidc/callback?${liveFixture && body.includes('username=unmapped') ? 'code=FAKE_UNMAPPED&state=FAKE_STATE_PRIVATE' : callbackQuery}` }).end()
      })
    } else { response.setHeader('content-type', 'text/html'); response.end('<form method="post"><input id="username" name="username"><input type="password" id="password" name="password"><button id="kc-login">Login</button></form>') }
  })
  // No privileged port or host mapping: the runner pins both hostnames to loopback.
  ingressPort = await listen(server as unknown as http.Server)
  port = await listen(first); secondPort = await listen(second); thirdPort = await listen(third); fourthPort = await listen(fourth); idpPort = await listen(idp)
  await writeFile(join(directory, 'identities.json'), JSON.stringify([{ username: 'test-user', password: planted.password }]))
  await writeFile(join(directory, 'client-secret'), planted.secret)
  config = { ingressAddress: '127.0.0.1', ingressPort, ingressCaFile: join(directory, 'ca.pem'), oidc: { address: '127.0.0.1', caFile: join(directory, 'ca.pem'), testIdentitiesFile: join(directory, 'identities.json'), clientSecretFile: join(directory, 'client-secret'), clientId: 'throwaway' } }
}, 30000)

beforeEach(() => {
  epoch = 1; sessionEpoch = 1; now = 0; issued = 0; requests.length = 0
  liveFixture = undefined
  rejectionStatus = 401; rejectionCode = 'OIDC_TRANSACTION_INVALID'; mintOnReject = false; denyProtected = true
  omitTransaction = false; loginStatus = 303; omitSession = false; sessionStatus = 200
  formOnConsole = false; rejectCookieExpired = false; advanceDuring = false
  probeCode = undefined; loginLocation = '/'; largeAsset = false; foreignRedirect = false; sessionAtStart = false; sessionAtLanding = false
  withdrawnUi = undefined
  withdrawn = false; startState = true; insecureSession = false; advanceOnLast = false; callbackQuery = goodCallback
  sessionCode = undefined; loginCookieExpired = false; doubleSession = false; onCredentials = undefined
  runner = new Runner(config, { now: () => now })

})
afterAll(async () => {
  await Promise.all([server, first, second, third, fourth, idp].filter(Boolean).map(close))
  if (moduleDir) await rm(moduleDir, { recursive: true, force: true })
  if (directory) await rm(directory, { recursive: true, force: true })
})
// Close browser processes even when an assertion fails.
import { afterEach, vi } from 'vitest'
afterEach(async () => { await runner?.execute({ action: 'close' }) })

const login = () => runner.execute({ action: 'login' })
const park = () => runner.execute({ action: 'park' })
const control = async () => { const parked = await park(); expect(await runner.execute({ action: 'resume-control', handle: parked.handle })).toMatchObject({ outcome: 'pass', control: true }); issued = 0 }
const pods = (a = 'pod-a', b = 'pod-b') => [{ slot: 0, podName: a, port }, { slot: 1, podName: b, port: secondPort }]
const probe = (handle: string, expectation = 'valid') => runner.execute({ action: 'probe', handle, expectation, replicas: pods() })
const resume = (handle: string) => runner.execute({ action: 'resume', handle })

describe('M4 ingress TLS and Pod HTTP protocol', () => {
  it('login and fixed probes retain the identical header in L240 order on both replicas', async () => {
    const result = await login()
    requests.length = 0
    expect(await probe(result.handle)).toMatchObject({ outcome: 'pass' })
    epoch++
    expect(await probe(result.handle, 'rejected')).toMatchObject({ outcome: 'pass', records: expect.arrayContaining([expect.objectContaining({ status: 403 }), expect.objectContaining({ status: 401 })]) })
    for (const replica of ['pod-a', 'pod-b']) {
      const captured = requests.filter((r) => r.replica === replica)
      expect(captured.map((r) => r.path)).toEqual([overview, clusters, sessionPath, overview, clusters, sessionPath])
      expect(captured.every((r) => r.cookie === cookie && r.host === 'console.ok-shared.internal')).toBe(true)
    }
    expect(await runner.execute({ action: 'fresh-login' })).toMatchObject({ outcome: 'pass', cookieSent: true })
    // codeIssued is observed from the callback count, not a literal.
    expect(runner.records.filter((r: { action?: string }) => r.action === 'login' || r.action === 'fresh-login')).toEqual(expect.arrayContaining([expect.objectContaining({ codeIssued: true })]))
  }, 30000)
  it('park issues no code; resume gives exact epoch rejection without a session', async () => {
    await control()
    const result = await park()
    expect(issued).toBe(0)
    expect(result).toMatchObject({ parked: true, codeIssued: false })
    epoch++
    expect(await resume(result.handle)).toMatchObject({ outcome: 'pass', transactionCookieSent: true, status: 401, protectedStatus: 403, newSession: false })
    expect(issued).toBe(1)
    expect(requests.find((r) => r.path.endsWith('/callback'))?.cookie).toBe(transaction)
  }, 20000)
  it('wrong ingress CA fails actual HTTPS verification', async () => {
    runner.config.ingressCaFile = join(directory, 'wrong.pem')
    try { await expect(runner.transport(new URL(origin))).rejects.toThrow() }
    finally { runner.config.ingressCaFile = join(directory, 'ca.pem') }
  })
  it('wrong IdP CA fails actual HTTPS verification', async () => {
    runner.config.oidc.caFile = join(directory, 'wrong.pem')
    try { await expect(runner.transport(new URL(`https://keycloak.ok-shared.internal:${idpPort}/form`))).rejects.toThrow() }
    finally { runner.config.oidc.caFile = join(directory, 'ca.pem') }
  })
  it('expired park is inconclusive before submitting, never pass', async () => {
    await control()
    const result = await park(); epoch++; now = 300000
    expect(await resume(result.handle)).toMatchObject({ outcome: 'inconclusive', reason: 'PARK_EXPIRED' })
    expect(issued).toBe(0)
  }, 20000)
  it('expiry during submission is inconclusive', async () => {
    await control()
    const result = await park(); epoch++; advanceDuring = true
    expect(await resume(result.handle)).toMatchObject({ outcome: 'inconclusive', reason: 'PARK_EXPIRED' })
  }, 20000)
  it.each([[401, 'UNAUTHORIZED'], [503, 'OIDC_TRANSACTION_INVALID'], [401, 'OIDC_UNAVAILABLE']])('generic rejection %i %s is not epoch evidence', async (status, code) => {
    await control()
    const result = await park(); epoch++; rejectionStatus = status; rejectionCode = code
    expect(await resume(result.handle)).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
  }, 20000)
  it('new session on rejection is rejected', async () => {
    await control()
    const result = await park(); epoch++
    // A session that appears in the jar after the pre-submit clear, without any Set-Cookie on the callback.
    const context = runner.handles.get(result.handle).context
    const clear = context.clearCookies.bind(context)
    context.clearCookies = async (options: object) => { await clear(options); await context.addCookies([{ name: '__Host-ok_console_session', value: planted.cookie, url: origin, secure: true, httpOnly: true }]) }
    expect(await resume(result.handle)).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
  }, 20000)
  it('even an expired Set-Cookie session on rejection is rejected', async () => {
    await control()
    const result = await park(); epoch++; mintOnReject = true; rejectCookieExpired = true
    expect(await resume(result.handle)).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
  }, 20000)
  it('protected access after rejection is rejected', async () => {
    await control()
    const result = await park(); epoch++; denyProtected = false
    expect(await resume(result.handle)).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
  }, 20000)
  it('missing transaction at park is rejected', async () => {
    omitTransaction = true
    expect(await park()).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
  }, 20000)
  it('non-redirect login callback is rejected', async () => {
    loginStatus = 200
    expect(await login()).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
  }, 20000)
  it('login without a session is rejected', async () => {
    omitSession = true
    expect(await login()).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
  }, 20000)
  it('login session check rejects 503', async () => {
    sessionStatus = 503
    expect(await login()).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
  }, 20000)
  it('form must be at IdP', async () => {
    formOnConsole = true
    expect(await park()).toMatchObject({ ok: false, reason: 'FLOW_INVALID', records: expect.any(Array) })
  }, 20000)
  it('stale session age is inconclusive', async () => {
    const result = await login(); now = 900000; requests.length = 0
    expect(await probe(result.handle)).toMatchObject({ outcome: 'inconclusive', reason: 'IDLE_MARGIN', records: [] })
    expect(requests).toEqual([])
  }, 20000)
  it('generic protected status is rejected', async () => {
    const result = await login(); epoch++
    expect(await probe(result.handle)).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
  }, 20000)
  it('invalid config is rejected', () => { expect(() => new Runner({ ...config, ingressAddress: 'foreign' })).toThrow('RUNNER_INVALID') })
  it('unsafe diagnostics are rejected', () => {
    const old = process.env.DEBUG
    process.env.DEBUG = 'pw:api'
    try { expect(() => new Runner(config)).toThrow() }
    finally { if (old === undefined) delete process.env.DEBUG; else process.env.DEBUG = old }
  })
  it('foreign authority is rejected', async () => {
    await expect(runner.transport(new URL(`https://foreign.internal:${idpPort}/form`))).rejects.toThrow('RUNNER_INVALID')
  })
  it('userinfo is rejected', async () => {
    await expect(runner.transport(new URL(`https://private@keycloak.ok-shared.internal:${idpPort}/form`))).rejects.toThrow('RUNNER_INVALID')
    await expect(runner.transport(new URL(`https://:private@keycloak.ok-shared.internal:${idpPort}/form`))).rejects.toThrow('RUNNER_INVALID')
  })
  it('invalid identity types are rejected', async () => {
    const file = config.oidc.testIdentitiesFile
    await writeFile(file, JSON.stringify([{ username: 'test-user', password: null }]))
    try { await expect(runner.identity()).rejects.toThrow('RUNNER_INVALID') }
    finally { await writeFile(file, JSON.stringify([{ username: 'test-user', password: planted.password }])) }
  })
  it('identity index must be an integer', async () => { await expect(runner.identity('0')).rejects.toThrow('RUNNER_INVALID') })
  it('empty routes are rejected', async () => {
    const result = await login()
    expect(await runner.execute({ action: 'probe', handle: result.handle, expectation: 'valid', routes: [], replicas: pods() })).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
  }, 20000)
  it('empty replicas are rejected', async () => {
    const result = await login()
    expect(await runner.execute({ action: 'probe', handle: result.handle, expectation: 'valid', replicas: [] })).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
  }, 20000)
  it('invalid replica label is rejected', async () => {
    const result = await login()
    expect(await runner.execute({ action: 'probe', handle: result.handle, expectation: 'valid', replicas: pods('BAD label') })).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
  }, 20000)
  it('invalid expectation is rejected before any request', async () => {
    const result = await login(); requests.length = 0
    expect(await probe(result.handle, 'anything')).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
    expect(requests).toEqual([])
  }, 20000)
  it('a parked handle cannot be probed', async () => {
    const parked = await park(); requests.length = 0
    expect(await probe(parked.handle)).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
    expect(requests).toEqual([])
  }, 20000)
  it('resume cannot consume a login handle', async () => {
    await control()
    const result = await login(); epoch++
    expect(await resume(result.handle)).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
  }, 20000)
  it('a parked flow resumes only once', async () => {
    await control()
    const result = await park(); epoch++
    expect(await resume(result.handle)).toMatchObject({ outcome: 'pass' })
    expect(await resume(result.handle)).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
  }, 20000)
  it('transaction header must actually be sent', async () => {
    await control()
    const result = await park(); epoch++
    await runner.handles.get(result.handle).context.clearCookies()
    expect(await resume(result.handle)).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) })
  }, 20000)
  it('submission must reach a callback', async () => {
    await control()
    const result = await park(); epoch++
    const state = runner.handles.get(result.handle)
    await state.page.route((url: URL) => url.pathname === '/form', async (route) => {
      if (route.request().method() === 'POST') await route.fulfill({ status: 200, contentType: 'text/html', body: `<meta http-equiv="refresh" content="0;url=${origin}">` })
      else await route.fallback()
    })
    expect(await resume(result.handle)).toMatchObject({ ok: false, reason: 'FLOW_INVALID', records: expect.any(Array) })
  }, 20000)
  // G8 survivors: one test per guard, each failing only on its own site.
  const invalid = { ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) }
  it('login redirect must land on /', async () => {
    loginLocation = '/elsewhere'
    expect(await login()).toMatchObject(invalid)
  }, 20000)
  it('login callback must itself set the session cookie', async () => {
    sessionAtStart = true; omitSession = true
    expect(await login()).toMatchObject(invalid)
  }, 20000)
  it('rejected probe requires an earlier valid probe of the same slots and routes', async () => {
    const result = await login(); epoch++
    expect(await probe(result.handle, 'rejected')).toMatchObject(invalid)
  }, 20000)
  it('rejected probe requires the exact error code', async () => {
    const result = await login()
    expect(await probe(result.handle)).toMatchObject({ outcome: 'pass' })
    epoch++; probeCode = 'OTHER'
    expect(await probe(result.handle, 'rejected')).toMatchObject(invalid)
  }, 30000)
  it('duplicate Pod names are rejected', async () => {
    const result = await login()
    expect(await runner.execute({ action: 'probe', handle: result.handle, expectation: 'valid', replicas: pods('pod-a', 'pod-a') })).toMatchObject(invalid)
  }, 20000)
  it('out-of-range replica port is rejected before any request', async () => {
    const result = await login(); requests.length = 0
    const before = runner.records.length
    expect(await runner.execute({ action: 'probe', handle: result.handle, expectation: 'valid', replicas: [{ slot: 0, podName: 'pod-a', port: 65536 }, { slot: 1, podName: 'pod-b', port: secondPort }] })).toMatchObject(invalid)
    expect(requests).toEqual([])
    expect(runner.records.length).toBe(before)
  }, 20000)
  it.each([['keycloak.ok-shared.internal', () => secondPort], ['console.ok-shared.internal', () => 1.5], ['console.ok-shared.internal', () => 65536], ['console.ok-shared.internal', () => -1]])('port-forward to %s port is rejected', async (host, value) => {
    await expect(runner.transport(new URL(`https://${host}/api/console/v0/overview`), { port: value() })).rejects.toThrow('RUNNER_INVALID')
  })
  it('resume without a passing control is rejected', async () => {
    const result = await park(); epoch++
    expect(await resume(result.handle)).toMatchObject(invalid)
    expect(issued).toBe(0)
  }, 20000)
  it.each([[200, '/'], [303, '/elsewhere']])('control callback %i %s is rejected', async (status, location) => {
    const parked = await park(); loginStatus = status; loginLocation = location
    expect(await runner.execute({ action: 'resume-control', handle: parked.handle })).toMatchObject(invalid)
  }, 20000)
  it('control without a session is rejected', async () => {
    const parked = await park(); omitSession = true
    expect(await runner.execute({ action: 'resume-control', handle: parked.handle })).toMatchObject(invalid)
  }, 20000)
  it('control without the transaction cookie is rejected', async () => {
    const parked = await park()
    await runner.handles.get(parked.handle).context.clearCookies()
    expect(await runner.execute({ action: 'resume-control', handle: parked.handle })).toMatchObject(invalid)
  }, 20000)
  it('resume denial requires the exact FORBIDDEN code', async () => {
    await control()
    const result = await park(); epoch++; probeCode = 'OTHER'
    expect(await resume(result.handle)).toMatchObject(invalid)
  }, 20000)
  // Round-3 review: rollover, withdrawal, replica identity, callback binding, key logging.
  const fourViews = [overview, clusters, `${clusters}/hosting`, '/api/console/v0/evidence/ev-1']
  const probeWith = (handle: string, expectation: string, routes: string[], replicas = pods()) => runner.execute({ action: 'probe', handle, expectation, routes, replicas, freshIngress: true })
  it('withdrawn views are valid-before proof that survives replacement Pods', async () => {
    const result = await login(); withdrawn = true; requests.length = 0
    const probed = await probeWith(result.handle, 'withdrawn', fourViews)
    expect(probed).toMatchObject({ outcome: 'pass' })
    expect(probed.records.filter((r: { route: string }) => r.route === 'protected').every((r: { status: number }) => r.status === 503)).toBe(true)
    expect(probed.records.filter((r: { route: string }) => r.route === 'session').every((r: { status: number }) => r.status === 200)).toBe(true)
    expect(new Set(requests.filter(({ replica }) => replica === 'ingress').map(({ peerPort }) => peerPort)).size).toBe(5)
    // Ingress observations carry no Pod attribution.
    expect(probed.records.filter((r: { attribution: string }) => r.attribution === 'ingress-tls')).toEqual(expect.arrayContaining([expect.objectContaining({ slot: null, podName: null })]))
    expect(probed.records.filter((r: { attribution: string }) => r.attribution === 'port-forward-http').map((r: { podName: string }) => r.podName)).toEqual(expect.arrayContaining(['pod-a', 'pod-b']))
    epoch++
    expect(await probeWith(result.handle, 'rejected', fourViews, pods('pod-c', 'pod-d'))).toMatchObject({ outcome: 'pass' })
  }, 30000)
  it.each([false, true, 'wrong-code', 'shell'] as const)('withdrawn UI uses post-apply data with unsafe variant=%s', async (current) => {
    const result = await login()
    const replicaTargets = pods()
    const message = { action: 'probe', handle: result.handle, expectation: 'withdrawn',
      routes: fourViews, replicas: replicaTargets, verifyUi: true, freshIngress: true }
    expect(await probeWith(result.handle, 'valid', fourViews, replicaTargets)).toMatchObject({
      outcome: 'pass', records: Array.from({ length: 15 }, () => expect.objectContaining({ status: 200 })),
    })
    withdrawn = true
    withdrawnUi = false
    // A successful earlier verdict must never satisfy the next request.
    expect(await runner.execute(message)).toMatchObject({ outcome: 'pass' })
    const browser = runner.browser
    const openContext = vi.spyOn(browser, 'newContext')
    requests.length = 0
    withdrawnUi = current
    const previousRecordCount = runner.records.length
    const postApplyElapsedMs = 400
    now += postApplyElapsedMs
    const milestones: string[] = []
    try {
      const outcome = await runner.execute(message, (name: string) => milestones.push(name))
      expect(openContext).toHaveBeenCalledTimes(1)
      expect(openContext).toHaveBeenCalledWith({ acceptDownloads: false, serviceWorkers: 'block' })
      expect(milestones).toEqual(['firstRecordMs', 'lastRecordMs', 'uiContextOpenMs', 'uiLoadDoneMs', 'uiTextFoundMs', 'uiVerdictMs'])
      const targets = ['ingress', 'pod-a', 'pod-b']
      expect(requests.slice(0, 15).map(({ replica, path }) => [replica, path])).toEqual(
        [...fourViews, sessionPath].flatMap((path) => targets.map((target) => [target, path])))
      expect(requests.slice(15)).toEqual(expect.arrayContaining([
        expect.objectContaining({ replica: 'ingress', path: '/', cookie }),
        expect.objectContaining({ replica: 'ingress', path: overview, cookie }),
      ]))
      const records = current ? outcome.records.slice(previousRecordCount) : outcome.records
      expect(records.map(({ attribution, slot, podName, route, status, cookieSent, elapsedMs }: Record<string, unknown>) =>
        [attribution, slot, podName, route, status, cookieSent, elapsedMs])).toEqual(
        [...fourViews, sessionPath].flatMap((path) => targets.map((target, index) =>
          [index ? 'port-forward-http' : 'ingress-tls', index ? index - 1 : null, index ? target : null,
            path === sessionPath ? 'session' : 'protected', path === sessionPath ? 200 : 503, true, postApplyElapsedMs])))
      if (current) {
        expect(outcome).toMatchObject(invalid)
        expect(() => checkSessionOutcome('g3-withdraw', 'probe', outcome)).toThrow('STOP g3-withdraw session-RUNNER_INVALID')
      } else expect(outcome).toMatchObject({ outcome: 'pass' })
    } finally { openContext.mockRestore() }
  }, 20000)
  it.each(['swapped slot', 'duplicate port'])('withdrawn rejects %s with both targets serving', async (fault) => {
    const result = await login()
    const replicas = pods()
    withdrawn = true
    expect(await probeWith(result.handle, 'withdrawn', fourViews, replicas)).toMatchObject({ outcome: 'pass' })
    const [left, right] = replicas
    const invalidReplicas = fault === 'swapped slot' ? [right, left] : [left, { ...right, port: left.port }]
    requests.length = 0
    const outcome = await probeWith(result.handle, 'withdrawn', fourViews, invalidReplicas)
    expect(() => checkSessionOutcome('g3-withdraw', 'probe', outcome)).toThrow('STOP g3-withdraw session-RUNNER_INVALID')
    expect(requests).toEqual([])
  }, 20000)
  it('withdrawn needs the four views', async () => {
    const result = await login(); withdrawn = true
    expect(await probeWith(result.handle, 'withdrawn', [overview, clusters, `${clusters}/a`, `${clusters}/b`])).toMatchObject(invalid)
  }, 20000)
  it('withdrawn rejects a serving view', async () => {
    const result = await login()
    const outcome = await probeWith(result.handle, 'withdrawn', fourViews)
    expect(outcome).toMatchObject(invalid)
    expect(() => checkSessionOutcome('g3-withdraw', 'probe', outcome)).toThrow('STOP g3-withdraw session-RUNNER_INVALID')
  }, 20000)
  it('withdrawn requires SOURCE_UNAVAILABLE', async () => {
    const result = await login(); withdrawn = true; probeCode = 'OTHER'
    const outcome = await probeWith(result.handle, 'withdrawn', fourViews)
    expect(outcome).toMatchObject(invalid)
    expect(() => checkSessionOutcome('g3-withdraw', 'probe', outcome)).toThrow('STOP g3-withdraw session-RUNNER_INVALID')
  }, 20000)
  it('duplicate routes are rejected', async () => {
    const result = await login()
    expect(await probeWith(result.handle, 'valid', [overview, overview])).toMatchObject(invalid)
  }, 20000)
  it('one replica cannot pass as two', async () => {
    const result = await login(); requests.length = 0
    expect(await runner.execute({ action: 'probe', handle: result.handle, expectation: 'valid', replicas: [pods()[0]] })).toMatchObject(invalid)
    expect(requests).toEqual([])
  }, 20000)
  it('two Pod names on one forwarded port are rejected', async () => {
    const result = await login()
    expect(await runner.execute({ action: 'probe', handle: result.handle, expectation: 'valid', replicas: [{ slot: 0, podName: 'pod-a', port }, { slot: 1, podName: 'pod-b', port }] })).toMatchObject(invalid)
  }, 20000)
  it('slots must be 0 and 1 in order', async () => {
    const result = await login()
    expect(await runner.execute({ action: 'probe', handle: result.handle, expectation: 'valid', replicas: [{ ...pods()[1], slot: 1 }, { ...pods()[0], slot: 0 }] })).toMatchObject(invalid)
  }, 20000)
  it('a probe that outlasts the idle margin on its final request is inconclusive', async () => {
    const result = await login(); advanceOnLast = true
    expect(await probe(result.handle)).toMatchObject({ outcome: 'inconclusive', reason: 'IDLE_MARGIN' })
  }, 20000)
  it('login session must be accepted by the browser', async () => {
    insecureSession = true
    expect(await login()).toMatchObject(invalid)
  }, 20000)
  it('callback state must match the authorization request', async () => {
    callbackQuery = 'code=FAKE_CODE_PRIVATE&state=OTHER_STATE'
    expect(await login()).toMatchObject(invalid)
  }, 20000)
  it('callback carrying an error is not a code', async () => {
    callbackQuery = `${goodCallback}&error=access_denied`
    expect(await login()).toMatchObject(invalid)
  }, 20000)
  it('error-only callback is not epoch evidence', async () => {
    await control()
    const result = await park(); epoch++; callbackQuery = 'error=access_denied&state=FAKE_STATE_PRIVATE'
    expect(await resume(result.handle)).toMatchObject(invalid)
  }, 20000)
  it('a different transaction cookie is not the parked flow', async () => {
    await control()
    const result = await park(); epoch++
    await runner.handles.get(result.handle).context.addCookies([{ name: '__Host-ok_console_oidc', value: 'OTHER_TRANSACTION', url: origin, secure: true, httpOnly: true }])
    expect(await resume(result.handle)).toMatchObject(invalid)
  }, 20000)
  it('authorization request without state is rejected', async () => {
    startState = false
    expect(await park()).toMatchObject({ ok: false, reason: 'FLOW_INVALID', records: expect.any(Array) })
  }, 20000)
  it('control session must be minted by its own callback', async () => {
    sessionAtStart = true
    const parked = await park(); omitSession = true
    expect(await runner.execute({ action: 'resume-control', handle: parked.handle })).toMatchObject(invalid)
  }, 20000)
  it('control session must be accepted by the browser', async () => {
    const parked = await park(); insecureSession = true
    expect(await runner.execute({ action: 'resume-control', handle: parked.handle })).toMatchObject(invalid)
  }, 20000)
  it.each([['SSLKEYLOGFILE', '/tmp/keys'], ['NODE_OPTIONS', '--tls-keylog=/tmp/keys'], ['NODE_OPTIONS', '--inspect']])('TLS key logging or inspection via %s is rejected', (name, value) => {
    const old = process.env[name]
    process.env[name] = value
    try { expect(() => new Runner(config)).toThrow('RUNNER_INVALID') }
    finally { if (old === undefined) delete process.env[name]; else process.env[name] = old }
  })
  it.each([['ingressPort 0', () => ({ ...config, ingressPort: 0 })], ['ingressPort 65536', () => ({ ...config, ingressPort: 65536 })], ['oidc.address hostname', () => ({ ...config, oidc: { ...config.oidc, address: 'keycloak' } })]])('invalid optional pin %s is rejected', (_name, build) => {
    expect(() => new Runner(build())).toThrow('RUNNER_INVALID')
  })
  it('an expiring callback cookie cannot reuse an earlier session', async () => {
    sessionAtStart = true
    const parked = await park(); loginCookieExpired = true
    expect(await runner.execute({ action: 'resume-control', handle: parked.handle })).toMatchObject(invalid)
  }, 20000)
  it('control session must be valid on the server', async () => {
    const parked = await park(); sessionStatus = 503
    expect(await runner.execute({ action: 'resume-control', handle: parked.handle })).toMatchObject(invalid)
    expect(requests.filter((r) => r.path === sessionPath).length).toBe(1)
  }, 20000)
  it.each([['repeated code', 'code=A&code=B&state=FAKE_STATE_PRIVATE'], ['empty code', 'code=&state=FAKE_STATE_PRIVATE'], ['absent code', 'state=FAKE_STATE_PRIVATE'], ['repeated state', 'code=A&state=FAKE_STATE_PRIVATE&state=FAKE_STATE_PRIVATE'], ['absent state', 'code=A'], ['empty state', 'code=A&state=']])('callback with %s is rejected', async (_name, query) => {
    callbackQuery = query
    expect(await login()).toMatchObject(invalid)
  }, 20000)
  it('transaction cookie must occur exactly once in the callback request', async () => {
    const { cookieValue } = await import(pathToFileURL(join(moduleDir, 'flows.mjs')).href)
    expect(cookieValue('a=1; __Host-ok_console_oidc=x', '__Host-ok_console_oidc')).toBe('x')
    expect(cookieValue('__Host-ok_console_oidc=x; __Host-ok_console_oidc=y', '__Host-ok_console_oidc')).toBeUndefined()
    expect(cookieValue('__Host-ok_console_oidc=', '__Host-ok_console_oidc')).toBeUndefined()
  })
  it('valid-before proof follows slots onto replacement Pods on new ports', async () => {
    const result = await login()
    expect(await probe(result.handle)).toMatchObject({ outcome: 'pass' })
    epoch++; requests.length = 0
    const replaced = [{ slot: 0, podName: 'pod-c', port: thirdPort }, { slot: 1, podName: 'pod-d', port: fourthPort }]
    expect(await runner.execute({ action: 'probe', handle: result.handle, expectation: 'rejected', replicas: replaced })).toMatchObject({ outcome: 'pass' })
    for (const replica of ['pod-c', 'pod-d']) {
      const captured = requests.filter((r) => r.replica === replica)
      expect(captured.map((r) => r.path)).toEqual([overview, clusters, sessionPath])
      expect(captured.every((r) => r.cookie === cookie)).toBe(true)
    }
    expect(requests.some((r) => r.replica === 'pod-a' || r.replica === 'pod-b')).toBe(false)
  }, 30000)
  it('valid-before proof for other routes does not count', async () => {
    const result = await login()
    expect(await probeWith(result.handle, 'valid', [overview])).toMatchObject({ outcome: 'pass' })
    epoch++
    expect(await probe(result.handle, 'rejected')).toMatchObject(invalid)
  }, 20000)
  it('rejected session needs UNAUTHENTICATED after the protected denials pass', async () => {
    const result = await login()
    expect(await probe(result.handle)).toMatchObject({ outcome: 'pass' })
    epoch++; sessionCode = 'OTHER'
    const rejected = await probe(result.handle, 'rejected')
    expect(rejected).toMatchObject(invalid)
    expect(rejected.records.filter((r: { route?: string; status?: number }) => r.route === 'protected' && r.status === 403).length).toBeGreaterThan(0)
  }, 30000)
  it.each([['NODE_OPTIONS', '--tls_keylog=/tmp/keys'], ['NODE_OPTIONS', '--inspect_brk']])('Node option spelling %s %s is rejected', (name, value) => {
    const old = process.env[name]
    process.env[name] = value
    try { expect(() => new Runner(config)).toThrow('RUNNER_INVALID') }
    finally { if (old === undefined) delete process.env[name]; else process.env[name] = old }
  })
  it('key logging on the command line is rejected in either spelling', () => {
    for (const flag of ['--tls-keylog=/tmp/keys', '--tls_keylog=/tmp/keys']) {
      process.execArgv.push(flag)
      try { expect(() => new Runner(config)).toThrow('RUNNER_INVALID') }
      finally { process.execArgv.pop() }
    }
  })
  it('an earlier jar session with the same value cannot stand in for a rejected login cookie', async () => {
    sessionAtStart = true; insecureSession = true
    expect(await login()).toMatchObject(invalid)
  }, 20000)
  it('an earlier jar session with the same value cannot stand in for a rejected control cookie', async () => {
    sessionAtStart = true
    const parked = await park(); insecureSession = true
    expect(await runner.execute({ action: 'resume-control', handle: parked.handle })).toMatchObject(invalid)
  }, 20000)
  it('two session cookies in one callback are rejected', async () => {
    doubleSession = true
    expect(await login()).toMatchObject(invalid)
  }, 20000)
  it('control is not armed when its context fails to close', async () => {
    const parked = await park()
    const state = runner.handles.get(parked.handle)
    state.context.close = async () => { throw new Error('close failed') }
    expect(await runner.execute({ action: 'resume-control', handle: parked.handle })).toMatchObject({ ok: false })
    expect(runner.controlPassed).toBe(false)
  }, 20000)
  it('a failed browser close can be retried until the profile is gone', async () => {
    await login()
    const browser = runner.browser
    const real = browser.close.bind(browser)
    let calls = 0
    browser.close = async () => { calls++; if (calls === 1) throw new Error('close failed'); return real() }
    const profile = runner.directory
    expect(await runner.execute({ action: 'close' })).toMatchObject({ ok: false })
    // Teardown still removed the profile; the browser stays recorded for the retry.
    await expect(stat(profile)).rejects.toThrow()
    expect(runner.browser).toBe(browser)
    expect(await runner.execute({ action: 'close' })).toMatchObject({ ok: true, closed: true })
    expect(calls).toBe(2)
    expect(runner.browser).toBeUndefined()
  }, 20000)
  it.each(['login', 'resume-control'] as const)('%s: a landing response cannot supply the session cookie', async (action) => {
    const parked = action === 'resume-control' ? await park() : undefined
    insecureSession = true; sessionAtLanding = true
    expect(await runner.execute({ action, ...(parked ? { handle: parked.handle } : {}) })).toMatchObject(invalid)
    expect(requests.map((r) => r.path)).not.toContain('/')
  }, 20000)
  it('a landing response cannot supply the control cookie even when the jar is read after it', async () => {
    const parked = await park()
    const state = runner.handles.get(parked.handle)
    const cookies = state.context.cookies.bind(state.context)
    // Read the jar only after the landing refresh had its chance to complete.
    state.context.cookies = async (...args: Parameters<typeof cookies>) => {
      await state.page.waitForURL(`${origin}/`, { timeout: 3000 }).catch(() => {})
      return cookies(...args)
    }
    insecureSession = true; sessionAtLanding = true
    expect(await runner.execute({ action: 'resume-control', handle: parked.handle })).toMatchObject(invalid)
    expect(runner.controlPassed).toBe(false)
    expect(requests.map((r) => r.path)).not.toContain('/')
  }, 20000)
  it('control closes its context exactly once, then arms', async () => {
    const parked = await park()
    const state = runner.handles.get(parked.handle)
    const real = state.context.close.bind(state.context)
    let calls = 0
    state.context.close = async () => { calls++; if (calls > 1) throw new Error('second close'); return real() }
    expect(await runner.execute({ action: 'resume-control', handle: parked.handle })).toMatchObject({ outcome: 'pass', control: true })
    expect(calls).toBe(1)
    expect(runner.controlPassed).toBe(true)
  }, 20000)
  it('close-all is terminal', async () => {
    expect(await runner.execute({ action: 'close' })).toMatchObject({ ok: true, closed: true })
    requests.length = 0
    expect(await login()).toMatchObject(invalid)
    expect(requests).toEqual([])
  })
  it('unknown close handle is rejected', async () => { expect(await runner.execute({ action: 'close', handle: 'missing' })).toMatchObject({ ok: false, reason: 'RUNNER_INVALID', records: expect.any(Array) }) })
})

it('UNIX socket survives clients; protocol and artifacts never disclose planted values', async () => {
  // Private sandbox for everything the runner could write: TMPDIR, HOME and cwd. Inputs live elsewhere.
  const sandbox = await mkdtemp(join(tmpdir(), 'ok170-leak-'))
  const [sandboxTmp, sandboxHome, sandboxCwd] = ['tmp', 'home', 'cwd'].map((name) => join(sandbox, name))
  for (const path of [sandboxTmp, sandboxHome, sandboxCwd]) await mkdir(path)
  const child = spawn(process.execPath, [join(moduleDir, 'runner.mjs'), '--socket'], {
    cwd: sandboxCwd,
    env: {
      ...process.env, TMPDIR: sandboxTmp, HOME: sandboxHome,
      // Use the parent's browser cache because the runner has a sandboxed HOME.
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), '.cache', 'ms-playwright'),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = '', stdout = '', wire = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  child.stdout.on('data', (chunk) => { stdout += chunk })
  const exit = new Promise<number | null>((resolve) => child.on('exit', resolve))
  const lines = createInterface({ input: child.stdout })
  const announced = await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('socket startup timed out')), 15000)
    lines.once('line', (line) => { clearTimeout(timeout); resolve(JSON.parse(line).socket) })
  })
  const exchange = async (message: object, progress: {milestone: string; elapsedMs: number}[] = []) => {
    const connection = net.createConnection(announced)
    try {
      const result = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => { connection.destroy(); reject(new Error('socket response timed out')) }, 20000)
        const input = createInterface({ input: connection })
        input.on('line', (line) => {
          wire += `${line}\n`
          const frame = JSON.parse(line)
          if (frame.probeTiming) { progress.push(frame.probeTiming); return }
          clearTimeout(timeout)
          resolve(line)
        })
        connection.on('error', reject)
        connection.once('connect', () => connection.write(`${JSON.stringify(message)}\n`))
      })
      return JSON.parse(result)
    } finally { connection.destroy() }
  }
  try {
    expect((await stat(announced)).mode & 0o777).toBe(0o600)
    expect((await stat(join(announced, '..'))).mode & 0o777).toBe(0o700)
    const loggedIn = await exchange({ action: 'login', config })
    expect(loggedIn).toMatchObject({ outcome: 'pass', cookieSent: true })
    // A separate client gets only an opaque handle, while the first client's cookie
    // remains in the long-lived process. The IdP/session canary was never in config.
    const progress: { milestone: string; elapsedMs: number }[] = []
    const probed = await exchange({ action: 'probe', handle: loggedIn.handle, expectation: 'valid', replicas: pods(), reportProbeTiming: true }, progress)
    expect(probed).toMatchObject({ outcome: 'pass' })
    expect(progress.map(({ milestone }) => milestone)).toEqual(['firstRecordMs', 'lastRecordMs'])
    expect(progress[0].elapsedMs).toBeGreaterThanOrEqual(0)
    expect(progress[1].elapsedMs).toBeGreaterThanOrEqual(progress[0].elapsedMs)
    // Scan the live profile, not only after close deletes it. Files may vanish mid-walk (ENOENT); any other error fails.
    const scanLive = async () => {
      const live: string[] = []
      const tolerate = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return null }
      const collect = async (path: string) => {
        for (const entry of (await readdir(path, { withFileTypes: true }).catch(tolerate)) ?? []) {
          const next = join(path, entry.name)
          if (entry.isDirectory()) await collect(next)
          else if (entry.isFile()) { const data = await readFile(next).catch(tolerate); if (data) live.push(data.toString('latin1')) }
        }
      }
      await collect(sandbox)
      expect(live.length).toBeGreaterThan(0)
      const text = live.join('\n')
      for (const value of Object.values(planted)) {
        for (const form of [value, JSON.stringify(value).slice(1, -1), Buffer.from(value).toString('base64')]) expect(text).not.toContain(form)
      }
      return live.length
    }
    let scannedDuringSubmission = 0
    let scanError: unknown
    onCredentials = async () => { try { scannedDuringSubmission = await scanLive() } catch (error) { scanError = error } }
    const controlled = await exchange({ action: 'park' })
    expect(await exchange({ action: 'resume-control', handle: controlled.handle })).toMatchObject({ outcome: 'pass', control: true })
    onCredentials = undefined
    if (scanError) throw scanError
    expect(scannedDuringSubmission).toBeGreaterThan(0)
    const parked = await exchange({ action: 'park' })
    await scanLive()
    epoch++
    expect(await exchange({ action: 'resume', handle: parked.handle })).toMatchObject({ outcome: 'pass', transactionCookieSent: true })
    // An idle client must not keep the service alive after close-all.
    const idle = net.createConnection(announced)
    await new Promise((resolve) => idle.once('connect', resolve))
    expect(await exchange({ action: 'close' })).toMatchObject({ ok: true, outcome: 'pass', closed: true })
    expect(await Promise.race([exit, new Promise((resolve) => setTimeout(() => resolve('alive'), 10000))])).toBe(0)
    idle.destroy()
    const artifacts: string[] = []
    const walk = async (path: string) => {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const next = join(path, entry.name)
        if (entry.isDirectory()) await walk(next)
        else if (entry.isFile()) artifacts.push(await readFile(next, 'utf8'))
      }
    }
    // The supplied identity, secret, TLS private keys are inputs, not artifacts.
    // The socket's private directory must be gone; Chromium's profile is ephemeral.
    expect((await readdir(sandboxTmp)).filter((name) => name.startsWith('ok170-session-') || name.startsWith('ok170-browser-'))).toEqual([])
    await walk(sandbox)
    await walk(moduleDir)
    const evidence = [stdout, stderr, wire, ...artifacts].join('\n')
    for (const value of Object.values(planted)) {
      for (const form of [value, JSON.stringify(value).slice(1, -1), Buffer.from(value).toString('base64')]) expect(evidence).not.toContain(form)
    }
    expect(evidence).not.toContain('FAKE_CODE_PRIVATE')
    expect(evidence).not.toContain('FAKE_STATE_PRIVATE')
  } finally {
    child.kill('SIGTERM')
    lines.close()
    await rm(sandbox, { recursive: true, force: true })
  }
}, 60000)

it('stdin: work queued behind close-all is refused, never run', async () => {
  const child = spawn(process.execPath, [join(moduleDir, 'runner.mjs')], { stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  const exit = new Promise((resolve) => child.on('exit', resolve))
  requests.length = 0
  child.stdin.end(`${JSON.stringify({ action: 'close', config })}\n${JSON.stringify({ action: 'login', config })}\n`)
  expect(await exit).toBe(0)
  expect(stdout.trim().split('\n').map((line) => JSON.parse(line))).toEqual([
    { ok: true, outcome: 'pass', closed: true },
    { ok: false, outcome: 'fail', reason: 'RUNNER_CLOSED', records: [] },
  ])
  expect(requests).toEqual([])
}, 20000)

const waitFor = async (check: () => Promise<boolean>, what: string) => {
  for (let i = 0; i < 500; i++) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 20)) }
  throw new Error(`timed out waiting for ${what}`)
}
it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('%s during browser launch: the launch completes, then everything closes', async (signal) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'ok170-signal-'))
  const child = spawn(process.execPath, [join(moduleDir, 'runner.mjs'), '--socket'], { env: { ...process.env, TMPDIR: sandbox }, stdio: ['pipe', 'pipe', 'pipe'] })
  const exit = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
  const lines = createInterface({ input: child.stdout })
  try {
    const announced = await new Promise<string>((resolve) => lines.once('line', (line) => resolve(JSON.parse(line).socket)))
    const connection = net.createConnection(announced)
    connection.on('error', () => {})
    const reply = new Promise<string>((resolve) => createInterface({ input: connection }).once('line', resolve))
    await new Promise((resolve) => connection.once('connect', resolve))
    requests.length = 0
    connection.write(`${JSON.stringify({ action: 'login', config })}\n`)
    // Launch boundary: the profile directory exists and the browser has not sent its first request yet.
    await waitFor(async () => (await readdir(sandbox)).some((name) => name.startsWith('ok170-browser-')), 'browser profile directory')
    expect(requests).toEqual([])
    child.kill(signal)
    expect(JSON.parse(await reply)).toMatchObject({ ok: true, outcome: 'pass', cookieSent: true })
    expect(await Promise.race([exit, new Promise((resolve) => setTimeout(() => resolve('alive'), 30000))])).toBe(0)
    expect((await readdir(sandbox)).filter((name) => name.startsWith('ok170-'))).toEqual([])
  } finally {
    child.kill('SIGKILL')
    lines.close()
    await rm(sandbox, { recursive: true, force: true })
  }
}, 45000)

it('SIGTERM during socket startup leaves no socket and exits', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'ok170-startup-'))
  // Slow only the socket directory creation, so the signal lands inside startup.
  const preload = join(sandbox, 'slow-mkdtemp.cjs')
  await writeFile(preload, "const fsp = require('node:fs/promises'); const real = fsp.mkdtemp; fsp.mkdtemp = (...args) => { process.stderr.write('MKDTEMP\\n'); return new Promise((resolve) => setTimeout(resolve, 1500)).then(() => real(...args)) }; require('node:module').syncBuiltinESMExports()\n")
  const child = spawn(process.execPath, ['--require', preload, join(moduleDir, 'runner.mjs'), '--socket'], { env: { ...process.env, TMPDIR: sandbox }, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const exit = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
  try {
    // serve() installs its signal handlers before startup calls mkdtemp.
    await waitFor(async () => stderr.includes('MKDTEMP'), 'socket mkdtemp')
    child.kill('SIGTERM')
    expect(await Promise.race([exit, new Promise((resolve) => setTimeout(() => resolve('alive'), 15000))])).toBe(0)
    expect(stdout).toBe('')
    expect((await readdir(sandbox)).filter((name) => name.startsWith('ok170-'))).toEqual([])
  } finally {
    child.kill('SIGKILL')
    await rm(sandbox, { recursive: true, force: true })
  }
}, 30000)

it('stdin returns only bounded failure for private malformed inputs', async () => {
  const child = spawn(process.execPath, [join(moduleDir, 'runner.mjs')], { stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const exit = new Promise((resolve) => child.on('exit', resolve))
  // A valid message with an unknown action, then a line that fails JSON parsing mid-secret.
  child.stdin.end(`${JSON.stringify({ action: planted.password, config: { ...config, ingressCaFile: planted.secret } })}\n{"action":"login","cookie":"${planted.cookie}","secret":${planted.secret}\n`)
  expect(await exit).toBe(0)
  expect(stdout.trim().split('\n').map((line) => JSON.parse(line))).toEqual([
    { ok: false, outcome: 'fail', reason: 'RUNNER_INVALID', records: [] },
    { ok: false, outcome: 'fail', reason: 'TRANSPORT_OR_INPUT_FAILED', records: [] },
  ])
  expect(stderr).toBe('')
  for (const value of Object.values(planted)) expect(stdout + stderr).not.toContain(value)
}, 20000)

// Fails the runner-owned profile removal (top-level directory only), transiently or persistently.
it.each([['transient', 2, 0, 0], ['persistent', 3, 1, 1]] as const)('SIGTERM shutdown with a %s profile removal failure: retries, then reports leftovers', async (kind, attempts, code, profiles) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'ok170-rm-'))
  const preload = join(sandbox, 'profile-rm.cjs')
  await writeFile(preload, [
    "const fsp = require('node:fs/promises'); const path = require('node:path'); const real = fsp.rm; let count = 0",
    "fsp.rm = (...args) => { if (/^ok170-browser-[^/]+$/.test(path.relative(process.env.TMPDIR, String(args[0])))) { count++; process.stderr.write('PROFILE_RM\\n'); if (process.env.RM_KIND === 'persistent' || count === 1) return Promise.reject(Object.assign(new Error('injected'), { code: 'EACCES' })) } return real(...args) }",
    "require('node:module').syncBuiltinESMExports()",
  ].join('\n'))
  const child = spawn(process.execPath, ['--require', preload, join(moduleDir, 'runner.mjs'), '--socket'], { env: { ...process.env, TMPDIR: sandbox, RM_KIND: kind }, stdio: ['pipe', 'pipe', 'pipe'] })
  const exit = new Promise<{ code: number | null, signal: string | null }>((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
  const lines = createInterface({ input: child.stdout })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  let connection: net.Socket | undefined
  try {
    const announced = await new Promise<string>((resolve) => lines.once('line', (line) => resolve(JSON.parse(line).socket)))
    connection = net.createConnection(announced)
    connection.on('error', () => {})
    const reply = new Promise<string>((resolve) => createInterface({ input: connection! }).once('line', resolve))
    connection.write(`${JSON.stringify({ action: 'park', config })}\n`)
    expect(JSON.parse(await reply)).toMatchObject({ ok: true, parked: true })
    child.kill('SIGTERM')
    expect(await Promise.race([exit, new Promise((resolve) => setTimeout(() => resolve('alive'), 15000))])).toEqual({ code, signal: null })
    expect(stderr.split('PROFILE_RM').length - 1).toBe(attempts)
    expect((await readdir(sandbox)).filter((name) => name.startsWith('ok170-browser-')).length).toBe(profiles)
    expect((await readdir(sandbox)).filter((name) => name.startsWith('ok170-session-'))).toEqual([])
  } finally {
    child.kill('SIGKILL')
    connection?.destroy()
    lines.close()
    await rm(sandbox, { recursive: true, force: true })
  }
}, 30000)

it('a startup failure after listen releases the socket and exits 1 on its own', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'ok170-startup-fail-'))
  const preload = join(sandbox, 'fail-chmod.cjs')
  await writeFile(preload, "const fsp = require('node:fs/promises'); const real = fsp.chmod; fsp.chmod = (...args) => String(args[0]).endsWith('/runner.sock') ? Promise.reject(new Error('injected')) : real(...args); require('node:module').syncBuiltinESMExports()\n")
  const child = spawn(process.execPath, ['--require', preload, join(moduleDir, 'runner.mjs'), '--socket'], { env: { ...process.env, TMPDIR: sandbox }, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  const exit = new Promise<{ code: number | null, signal: string | null }>((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
  try {
    expect(await Promise.race([exit, new Promise((resolve) => setTimeout(() => resolve('alive'), 10000))])).toEqual({ code: 1, signal: null })
    expect(stdout).toContain('STARTUP_FAILED')
    expect((await readdir(sandbox)).filter((name) => name.startsWith('ok170-'))).toEqual([])
  } finally {
    child.kill('SIGKILL')
    await rm(sandbox, { recursive: true, force: true })
  }
}, 20000)

describe('live-only session checks on the pinned loopback TLS fixture', () => {
  async function makeLive() {
    liveFixture = { consumed: false, revoked: false, expired: false }
    const identities = join(directory, 'live-identities.json')
    await writeFile(identities, JSON.stringify([
      { kind: 'mapped', username: 'mapped', password: planted.password },
      { kind: 'unmapped', username: 'unmapped', password: planted.password },
    ]), { mode: 0o600 })
    const settings = { ...config, live: true, oidc: { ...config.oidc, testIdentitiesFile: identities } }
    await runner.teardown()
    runner = new Runner(settings, { now: () => now })
  }

  it('drives a live action through the real session socket and outcome validator', async () => {
    await makeLive()
    const session = await startSession({ ...config, live: true }, 'G1', { latchStop: (error: Error) => error })
    try {
      expect(await session.request('G1', { action: 'live-unauthenticated' })).toMatchObject({
        ok: true, outcome: 'pass', records: [{ status: 403, cookieSent: false }, { status: 401, cookieSent: false }],
      })
      expect(requests.map(({ path, replica }) => [path, replica])).toEqual([[overview, 'ingress'], [sessionPath, 'ingress']])
      await expect(session.request('G1', { action: 'live-unauthenticated', url: 'https://foreign.internal' })).rejects.toThrow(/^STOP G1 session-/)
    } finally { await session.close('G1') }
  })

  it('reloads and navigates on the same browser context without a second sign-in', async () => {
    await makeLive()
    const login = await runner.execute({ action: 'fresh-login', retainBrowser: true })
    expect(login.ok).toBe(true)
    const probe = await runner.execute({ action: 'live-browser', handle: login.handle })
    expect(probe.ok).toBe(true)
    expect(issued).toBe(1)
    expect(probe.records.filter((record: { cookieSent: boolean }) => record.cookieSent)).toHaveLength(6)
  })

  it('rejects bad Origin and missing or wrong CSRF without revocation, then rejects the fixed header after logout', async () => {
    await makeLive()
    const login = await runner.execute({ action: 'fresh-login' })
    expect(login.ok).toBe(true)
    requests.length = 0
    const reply = await runner.execute({ action: 'live-logout', handle: login.handle, negatives: true })
    expect(reply.ok).toBe(true)
    expect(reply.records.map((record: { status: number }) => record.status)).toEqual([403, 200, 403, 200, 403, 200, 204, 403, 401])
    expect(requests.slice(-2).map(({ path, cookie: sent }) => [path, sent === cookie])).toEqual([[overview, true], [sessionPath, true]])
    expect(JSON.stringify(reply)).not.toContain(testCsrf)
    expect((await runner.execute({ action: 'fresh-login' })).ok).toBe(true)
  })

  it('stops if an invalid delete revokes the session', async () => {
    await makeLive()
    const login = await runner.execute({ action: 'fresh-login' })
    liveFixture!.permitForbidden = true
    expect((await runner.execute({ action: 'live-logout', handle: login.handle, negatives: true })).ok).toBe(false)
  })

  it.each([
    ['unmapped', 403], ['state-mismatch', 401], ['transaction-replay', 401],
  ])('rejects the isolated %s flow without exposing callback data', async (scenario, status) => {
    await makeLive()
    const result = await runner.execute({ action: 'live-isolated', scenario })
    expect(result).toMatchObject({ ok: true, status, transactionCookieSent: true, newSession: false })
    expect(JSON.stringify(result)).not.toMatch(/FAKE_CODE|FAKE_STATE|FAKE_TRANSACTION|PRIVATE_CSRF/)
  })

  it('records a 503 as inconclusive for an isolated check', async () => {
    await makeLive()
    liveFixture!.callback503 = true
    expect(await runner.execute({ action: 'live-isolated', scenario: 'state-mismatch' })).toMatchObject({ ok: false, outcome: 'inconclusive', status: 503 })
  })

  it('uses an untouched cookie and requires strictly more than 15 minutes for expiry', async () => {
    await makeLive()
    const login = await runner.execute({ action: 'fresh-login' })
    expect(login.ok).toBe(true)
    const message = { action: 'live-expired', handle: login.handle }
    now = 900000
    expect((await runner.execute(message)).ok).toBe(false)
    liveFixture!.expired = true
    now++
    expect(await runner.execute(message)).toMatchObject({ ok: true, records: [
      { status: 403, cookieSent: true }, { status: 401, cookieSent: true, elapsedMs: 900001 },
    ] })
  })

  it.each([
    {}, { scenario: null }, { scenario: 5 }, { scenario: 'state-mismatch', url: 'https://foreign.internal' },
    { scenario: 'https://foreign.internal' },
  ])('refuses malformed action input before browser requests: %j', async (input) => {
    await makeLive()
    expect((await runner.execute({ action: 'live-isolated', ...input })).ok).toBe(false)
    expect(requests).toEqual([])
  })
})
