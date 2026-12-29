// Run in a child so its disposable CA is trusted without weakening TLS checks.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { createServer } from 'node:https'
import { createServer as createHttpServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { format } from 'node:util'
import { execFileSync, spawn } from 'node:child_process'
import { scenarioBudgetsMs, setupBudgetMs, fixtureBudgetMs } from './oidcCallbackBudgets.mjs'
import { issueTestCertificate } from './certificates.mjs'
import { createOidcHttpHandler, createOidcProtocolClient, createStaticOidcIdentityMapper } from '../security/oidc.mjs'
import { oidcTransactionCookie } from '../security/oidcTransactionStore.mjs'
import { createSecuritySettingsHandler } from '../security/securitySettingsHttp.mjs'
import { digestSessionValue } from '../security/session.mjs'
import { InMemorySessionStore } from '../security/session.mjs'

const clientId = 'callback-fixture'
const clientSecret = 'disposable-fixture-secret'
const callbackPath = '/api/console/v0/auth/oidc/callback'
const redirectUri = 'https://console.invalid' + callbackPath
const clearedTransaction = '__Host-ok_console_oidc=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0'
const opaque = () => randomBytes(32).toString('base64url')
const challenge = value => createHash('sha256').update(value).digest('base64url')
// Fixed openssl-derived vectors: all three base64 encodings differ from
// unpadded base64url (including SHA-384, whose half digest has no padding).
const hashVectorToken = 'oidc-hash-fixture-Q3pV8m1JtL5K2bwX'
const validHashModes = {
  'valid-at-hash-rs256': { alg: 'RS256', atHash: 'liHg8Rcj5fM9Jowr7Mum0g' },
  'valid-at-hash-rs384': { alg: 'RS384', atHash: 'ivvhCAIPPdiKaQfSrLGJMJd1tkSud_Nw' },
  'valid-at-hash-rs512': { alg: 'RS512', atHash: 'PU4Lv_pB-3RFN5930VbLjW8_I_y2tgLhbDJ9kF-QeUk' },
}
// Sign-in assurance policy (OK_CONSOLE_OIDC_REQUIRED_AMR=pwd,otp): the signed amr claim per mode; undefined omits it.
const REQUIRED_AMR = ['pwd', 'otp']
const amrModes = { 'amr-mfa': ['otp', 'pwd'], 'amr-password-only': ['pwd'], 'amr-missing': undefined, 'amr-malformed': 'pwd otp', 'amr-non-string': ['pwd', 1] }
const securityModes = ['security-fresh', 'security-stale', 'security-missing-auth-time', 'security-no-otp']
const modes = [...Object.keys(amrModes), ...securityModes, 'positive', 'wrong-iss', 'wrong-aud', 'multi-aud-no-azp', 'multi-aud-foreign-azp', 'nonce', 'state', 'pkce', 'redirect', 'expired', 'future-iat', 'non-finite-iat', 'iat-at-tolerance', 'future-nbf', 'token-untrusted-tls', 'token-wrong-name', 'http-issuer', 'replay', 'single-aud-foreign-azp', 'single-aud-null-azp', 'bad-at-hash', 'null-at-hash', 'non-ascii-at-hash', ...Object.keys(validHashModes), 'missing-id-token', 'nonstring-sub', 'wrong-signature', 'unknown-kid', 'alg-none', 'alg-hs256', 'missing-jwks-uri', 'jwks-non-200', 'jwks-stalled', 'jwks-rotation']


let activeChild
const killGroup = child => {
  if (!child?.pid) return
  try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
}

const runChild = (root, mode, env) => new Promise((resolve, reject) => {
  const started = performance.now()
  const remainingMs = fixtureBudgetMs - performance.now()
  const scenarioBudgetMs = mode === 'setup' ? setupBudgetMs : scenarioBudgetsMs[mode]
  if (!Number.isFinite(scenarioBudgetMs) || scenarioBudgetMs <= 0) throw new Error('Missing or invalid fixture budget for ' + mode)
  const budgetMs = Math.max(0, Math.min(remainingMs, scenarioBudgetMs))
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), mode], {
    detached: true, // Own a process group, including setup's openssl descendants.
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    env: { ...env, OIDC_CALLBACK_TLS_DIR: root, ...(['setup', 'untrusted-tls'].includes(mode) ? {} : { NODE_EXTRA_CA_CERTS: join(root, 'ca.crt') }) },
  })
  activeChild = child
  const chunks = [[], [], []]
  for (const [index, stream] of [child.stdout, child.stderr, child.stdio[3]].entries()) stream.on('data', chunk => chunks[index].push(chunk))
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; killGroup(child) }, budgetMs)
  child.on('error', error => { clearTimeout(timer); reject(error) })
  child.on('close', code => {
    clearTimeout(timer)
    killGroup(child)
    activeChild = undefined
    try {
      const [stdout, stderr, material] = chunks.map(parts => Buffer.concat(parts).toString())
      // A killed writer can leave a partial fd-3 line; name its scenario without logging material.
      let malformed = false
      const candidates = material.trim().split('\n').filter(Boolean).flatMap(line => {
        try { return JSON.parse(line) } catch { malformed = true; return [] }
      })
      const rawLeaks = scanLeaks(stdout + stderr, candidates)
      if (rawLeaks.length) throw new Error('Child raw output disclosed: ' + rawLeaks.join(', '))
      if (malformed) {
        const reason = 'Malformed private material line from ' + mode
        process.stdout.write(JSON.stringify({ mode, fixtureError: reason }) + '\n')
        resolve(reason)
        return
      }
      process.stderr.write(stderr)
      if (timedOut || child.fixtureStopReason) {
        if (mode === 'setup') {
          if (performance.now() >= fixtureBudgetMs) { resolve('total deadline during setup'); return }
          throw new Error('Fixture setup exceeded ' + budgetMs + 'ms')
        }
        // Name the hung mode; the parent emits not-run records for remaining modes.
        // Other child failures are infrastructure errors and reject beforeAll.
        process.stdout.write(JSON.stringify({ mode, fixtureError: 'Scenario exceeded ' + budgetMs + 'ms', elapsedMs: Math.ceil(performance.now() - started) }) + '\n')
      } else {
        if (code !== 0) throw new Error('Scenario process failed: ' + mode + ' exit=' + code)
        if (mode === 'setup') {
          process.stdout.write(stdout)
          resolve()
          return
        }
        for (const line of stdout.trim().split('\n')) {
          const result = JSON.parse(line)
          process.stdout.write(JSON.stringify({ ...result, elapsedMs: Math.ceil(performance.now() - started) }) + '\n')
        }
      }
      resolve((timedOut || child.fixtureStopReason) ? mode + ' timed out after ' + budgetMs + 'ms' : undefined)
    } catch (error) { reject(error) }
  })
})

// Secret material travels only over the private pipe, never stdout or evidence logs.
const leakCandidates = material => Object.entries(material).flatMap(([label, values]) => values.flatMap(value => {
  const variants = [value, Buffer.from(value).toString('base64'), Buffer.from(value).toString('base64url')]
  if (label === 'id_token') variants.push(...value.split('.'))
  if (['access_token', 'code', 'code_verifier', 'session_id', 'csrf_token'].includes(label)) variants.push(value.slice(0, 16))
  return variants.map(value => ({ label, value }))
})).concat({ label: 'basic', value: 'Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64') })
const scanLeaks = (text, candidates) => [...new Set(candidates.filter(({ value }) => text.includes(value)).map(({ label }) => label))]

export const createCallbackIssuer = async (root, mode = 'positive') => {
  const signingAlg = validHashModes[mode]?.alg ?? 'RS256'
  const signingKey = kid => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    return { privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: signingAlg, use: 'sig' } }
  }
  let signer = signingKey('callback-key')
  // Wrong-signature: sign with a key other than the published one with the same kid.
  let published = [mode === 'wrong-signature' ? signingKey(signer.jwk.kid).jwk
    : mode === 'unknown-kid' ? { ...signer.jwk, kid: 'different-key' } : signer.jwk]
  const invalidAlg = { 'alg-none': 'none', 'alg-hs256': 'HS256' }[mode]
  const codes = new Map()
  const records = { discovery: 0, jwks: 0, tokenRequests: 0, redemptions: 0, idTokens: [], accessTokens: [], rejected: [] }
  let issuer
  let tokenEndpoint
  const handler = async (request, response) => {
    const json = (status, body) => { response.writeHead(status, { 'Content-Type': 'application/json', ...(request.url === '/token' ? { 'Cache-Control': 'no-store' } : {}) }); response.end(JSON.stringify(body)) }
    if (request.method === 'GET' && request.url === '/.well-known/openid-configuration') {
      records.discovery++
      json(200, { issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: tokenEndpoint ?? issuer + '/token', ...(mode === 'missing-jwks-uri' ? {} : { jwks_uri: issuer + '/jwks' }), response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: [signingAlg, ...(invalidAlg ? [invalidAlg] : [])], token_endpoint_auth_methods_supported: ['client_secret_basic'] })
    } else if (request.method === 'GET' && request.url === '/jwks') {
      records.jwks++
      if (mode === 'jwks-stalled') return // The client's deadline must close the request.
      if (mode === 'jwks-non-200') return json(503, { error: 'temporarily_unavailable' })
      json(200, { keys: published })
    } else if (request.method === 'POST' && request.url === '/token') {
      records.tokenRequests++
      const basic = request.headers.authorization
      let credentials = []
      try {
        if (basic?.startsWith('Basic ')) credentials = Buffer.from(basic.slice(6), 'base64').toString().split(':').map(value => decodeURIComponent(value.replaceAll('+', ' ')))
      } catch { /* Malformed credentials fail closed below. */ }
      if (credentials.length !== 2 || credentials[0] !== clientId || credentials[1] !== clientSecret) { records.rejected.push('client'); return json(401, { error: 'invalid_client' }) }
      let body = ''
      for await (const chunk of request) body += chunk
      const parameters = new URLSearchParams(body)
      const code = parameters.get('code')
      const bound = codes.get(code)
      codes.delete(code)
      const rejected = !bound ? 'code' : parameters.get('grant_type') !== 'authorization_code' ? 'grant_type' : parameters.get('redirect_uri') !== bound.redirectUri ? 'redirect_uri' : challenge(parameters.get('code_verifier') ?? '') !== bound.challenge ? 'pkce' : null
      if (rejected) { records.rejected.push(rejected); return json(400, { error: 'invalid_grant' }) }
      records.redemptions++
      const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
      const vector = validHashModes[bound.mode]
      const accessToken = vector ? hashVectorToken : opaque() + (bound.mode === 'non-ascii-at-hash' ? '\u00e9' : '')
      const claims = { iss: issuer, aud: clientId, sub: 'fixture-subject', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300, nonce: bound.nonce, ...bound.claims }
      if (vector) claims.at_hash = vector.atHash
      if (bound.mode === 'bad-at-hash') claims.at_hash = createHash('sha256').update(accessToken + '-different', 'ascii').digest().subarray(0, 16).toString('base64url')
      if (bound.mode === 'null-at-hash') claims.at_hash = null
      if (amrModes[bound.mode] !== undefined) claims.amr = amrModes[bound.mode]
      if (bound.mode === 'non-ascii-at-hash') claims.at_hash = createHash('sha256').update(accessToken, 'utf8').digest().subarray(0, 16).toString('base64url')
      const payload = encode(claims)
      // Invalid algorithm modes still sign with RSA: only the declared algorithm changes.
      const input = encode({ alg: invalidAlg ?? signingAlg, kid: signer.jwk.kid, typ: 'JWT' }) + '.' + payload
      const idToken = input + '.' + sign(`RSA-SHA${signingAlg.slice(2)}`, Buffer.from(input), signer.privateKey).toString('base64url')
      records.idTokens.push(idToken); records.accessTokens.push(accessToken)
      json(200, { token_type: 'Bearer', access_token: accessToken, ...(bound.mode === 'missing-id-token' ? {} : { id_token: idToken }), expires_in: 300 })
    } else json(404, { error: 'not_found' })
  }
  const tls = name => ({ key: readFileSync(join(root, name + '.key')), cert: readFileSync(join(root, name + '.crt')) })
  const server = mode === 'http-issuer' ? createHttpServer(handler) : createServer(tls('server'), handler)
  let tokenServer
  if (mode.startsWith('token-')) {
    tokenServer = createServer(tls(mode === 'token-untrusted-tls' ? 'untrusted-server' : 'wrong-name'), handler)
    await new Promise(resolve => tokenServer.listen(0, '127.0.0.1', resolve))
    tokenEndpoint = `https://127.0.0.1:${tokenServer.address().port}/token`
  }
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  issuer = `${mode === 'http-issuer' ? 'http' : 'https'}://127.0.0.1:${server.address().port}`
  return {
    issuer, records,
    rotate: () => { signer = signingKey('next-key'); published = [...published, signer.jwk] },
    mint: bound => { const code = opaque(); codes.set(code, bound); return code },
    close: async () => {
      for (const listener of [server, tokenServer].filter(Boolean)) {
        listener.closeAllConnections(); await new Promise(resolve => listener.close(resolve))
      }
    },
  }
}

const flow = async (root, mode) => {
  const fixture = await createCallbackIssuer(root, mode)
  const securityMode = securityModes.includes(mode)
  const transactions = new Map(), audit = [], lines = []
  const originals = Object.fromEntries(['error', 'warn', 'log', 'info', 'debug'].map(method => [method, console[method]]))
  const realNow = Date.now
  const base = Math.floor(realNow() / 1000) * 1000
  const setTime = seconds => { Date.now = () => base + seconds * 1000 }
  try {
    if (['jwks-rotation', 'future-iat', 'iat-at-tolerance'].includes(mode)) setTime(0)
    for (const method of Object.keys(originals)) console[method] = (...args) => lines.push(format(...args))
    let protocol
    try {
      protocol = await createOidcProtocolClient({ issuer: fixture.issuer, clientId, clientSecret, ...(mode in amrModes || securityMode ? { requiredAmr: REQUIRED_AMR } : {}) })
    } catch (error) {
      if (!['untrusted-tls', 'http-issuer'].includes(mode)) throw error
      // Discovery fails before a handler/session store can be constructed.
      let cause = error
      while (cause.cause) cause = cause.cause
      return { mode, discoveryRejected: true, causeCode: cause.code, discoveryRequests: fixture.records.discovery }
    }
    if (['untrusted-tls', 'http-issuer'].includes(mode)) return { mode, discoveryRejected: false }
    // Capture random values before the store formats cookies; expected values
    // must not be derived from the headers being tested.
    const generated = []
    const sessionStore = new InMemorySessionStore({ random: size => {
      const bytes = randomBytes(size)
      generated.push(bytes.toString('base64url'))
      return bytes
    } })
    const sessionMaterial = { session_id: [], csrf_token: [] }
    const createSession = sessionStore.create.bind(sessionStore)
    // The verified amr the callback records for each session (kept apart from assurance labels).
    const verifiedAmr = []
    // v1.2.7: whether the callback recorded the validated issuer (compared here; the value itself is not reported).
    const issuerRecorded = []
    sessionStore.create = async authorization => {
      verifiedAmr.push(authorization.verifiedAmr)
      issuerRecorded.push(authorization.authenticatedIssuer === undefined ? 'absent'
        : authorization.authenticatedIssuer === fixture.issuer ? 'configured' : 'other')
      const issued = await createSession(authorization)
      sessionMaterial.session_id.push(generated.at(-2))
      sessionMaterial.csrf_token.push(generated.at(-1))
      return issued
    }
    const transactionStore = {
      create: async payload => { const reference = opaque(); transactions.set(reference, payload); return { cookie: oidcTransactionCookie(reference) } },
      consume: async cookie => {
        const reference = cookie?.split(';')[0].split('=')[1]
        const payload = transactions.get(reference)
        transactions.delete(reference)
        return payload
      },
    }
    const identityMapper = createStaticOidcIdentityMapper({ providerId: 'fixture', environmentId: 'test', authorizationRevision: '1', subjects: [{ providerSubject: 'fixture-subject', identityId: 'user', displayName: 'Fixture', assurance: ['Federated'], tenantIds: ['test'], permissions: ['platform.read'] }] })
    let mappings = 0
    let policyChanges = 0
    const securityPath = '/api/console/v0/auth/oidc/reauth/security'
    const securityOrigin = new URL(redirectUri).origin
    const policy = { management: 'console', revision: 'policy-1', idleMinutes: 60, maximumMinutes: 120, localTotp: 'required', requiredAmr: REQUIRED_AMR }
    const securityCsrf = opaque()
    const securityAuthorizer = async request => request.headers.cookie?.split('; ').includes('fixture-console-session=active')
      ? { decision: { allowed: true }, context: { subject: { id: 'user', method: 'OIDC',
        providerId: 'fixture', subjectId: 'fixture-subject' }, securityPolicyRevision: policy.revision,
        sessionId: 'fixture-console-session', csrfDigest: digestSessionValue(securityCsrf) } }
      : { decision: { allowed: false } }
    const securityReauthentication = securityMode ? createSecuritySettingsHandler({
      floor: policy, identity: () => null, expectedOrigin: securityOrigin, oidcProvider: 'fixture', authorize: securityAuthorizer,
      store: { current: async () => policy, apply: async ({ recheck }) => { await recheck(); policyChanges++ } },
    }) : null
    const handler = createOidcHttpHandler({ protocol, transactionStore, sessionStore,
      identityMapper: claims => { mappings++; return identityMapper(claims) }, redirectUri,
      securityReauthentication, ...(securityMode ? { policyRevision: async () => policy.revision } : {}),
      audit: async event => { audit.push(event) } })
    const invoke = async (pathname, url, cookie) => {
      const result = { headers: {} }
      const reauth = pathname === securityPath
      const request = { method: reauth ? 'POST' : 'GET', url, headers: { cookie, host: 'request-host.invalid',
        'x-forwarded-host': 'forwarded-host.invalid', 'x-forwarded-proto': 'http',
        ...(reauth ? { origin: securityOrigin, 'content-type': 'application/json', 'x-csrf-token': securityCsrf } : {}) } }
      await handler({ pathname, correlationId: 'corr-00000000-0000-4000-8000-000000000163', request,
        readJson: async () => ({ revision: policy.revision, localTotp: 'required', idleMinutes: 30, maximumMinutes: 90 }),
        response: { setHeader(name, value) { result.headers[name] = value },
          writeHead(status, headers) { result.status = status; Object.assign(result.headers, headers) },
          end(body) { result.body = body } },
      })
      return result
    }
    const startPath = securityMode ? securityPath : '/api/console/v0/auth/oidc/start'
    const login = async ({ replay = false, allowSession = false } = {}) => {
      const initiator = securityMode ? 'fixture-console-session=active' : undefined
      const start = await invoke(startPath, startPath, initiator)
      if (start.status !== (securityMode ? 200 : 302) || transactions.size !== 1) throw new Error('Fixture start failed')
      const location = new URL(securityMode ? JSON.parse(start.body).data.authorizationUrl : start.headers.Location)
      const reference = start.headers['Set-Cookie'].split(';')[0]
      const cookie = initiator ? reference + '; ' + initiator : reference
      const transaction = [...transactions.values()][0]
      const claims = {}
      if (securityMode) {
        claims.amr = mode === 'security-no-otp' ? ['pwd'] : REQUIRED_AMR
        if (mode !== 'security-missing-auth-time') {
          claims.auth_time = mode === 'security-stale' ? transaction.security.requestedAt - 60 : transaction.security.requestedAt
        }
      }
      if (mode === 'nonstring-sub') claims.sub = 123
      if (mode === 'wrong-iss') claims.iss = 'https://foreign.invalid'
      if (mode === 'wrong-aud') claims.aud = 'foreign-client'
      if (mode.startsWith('multi-aud')) claims.aud = [clientId, 'foreign-client']
      if (mode.endsWith('foreign-azp')) claims.azp = 'foreign-client'
      if (mode === 'single-aud-null-azp') claims.azp = null
      if (mode === 'iat-at-tolerance') claims.azp = clientId
      if (mode === 'nonce') claims.nonce = opaque()
      if (mode === 'expired') claims.exp = Math.floor(Date.now() / 1000) - 60
      if (mode === 'future-iat') claims.iat = Math.floor(Date.now() / 1000) + 31
      if (mode === 'non-finite-iat') claims.iat = JSON.rawJSON('-1e400')
      if (mode === 'iat-at-tolerance') claims.iat = Math.floor(Date.now() / 1000) + 30
      if (mode === 'future-nbf') claims.nbf = Math.floor(Date.now() / 1000) + 120
      const code = fixture.mint({ mode, nonce: location.searchParams.get('nonce'), challenge: mode === 'pkce' ? challenge(opaque()) : location.searchParams.get('code_challenge'), redirectUri: mode === 'redirect' ? 'https://foreign.invalid/callback' : location.searchParams.get('redirect_uri'), claims })
      const state = mode === 'state' ? opaque() : location.searchParams.get('state')
      const url = callbackPath + '?' + new URLSearchParams({ code, state })
      audit.length = 0; lines.length = 0
      const snapshot = result => {
        const setCookie = result.headers['Set-Cookie']
        const cookies = Array.isArray(setCookie) ? setCookie : [setCookie]
        const responseHeaders = Object.fromEntries(Object.entries(result.headers).map(([name, value]) => [name,
          name.toLowerCase() === 'set-cookie' && result.status === 303 && allowSession
            ? cookies.filter(cookie => !/^__Host-ok_console_(session|csrf)=/.test(cookie)) : value,
        ]))
        const serialized = JSON.stringify({ audit, lines, body: result.body, headers: responseHeaders })
        const material = { clientSecret: [clientSecret], ...sessionMaterial, code: [code], state: [state, transaction.state], nonce: [transaction.nonce, ...(claims.nonce ? [claims.nonce] : [])], code_verifier: [transaction.codeVerifier], id_token: fixture.records.idTokens, access_token: fixture.records.accessTokens }
        const candidates = leakCandidates(material)
        writeSync(3, JSON.stringify(candidates) + '\n')
        const cookieStrings = cookies.map(cookie => {
          for (const value of sessionMaterial.session_id) cookie = cookie.replace(value, '<session-id>')
          for (const value of sessionMaterial.csrf_token) cookie = cookie.replace(value, '<csrf-token>')
          return cookie
        })
        const diagnostic = lines.map(line => JSON.parse(line)).find(event => event.event === 'OIDC_CALLBACK_FAILED')?.errorCode
        return { cookieStrings, status: result.status, error: result.body ? JSON.parse(result.body).error?.code : null, cookieNames: cookies.map(value => value.split('=')[0]), onlyClearTransaction: cookies.length === 1 && cookies[0] === clearedTransaction, mappings, sessions: sessionStore.sessions.size, transactions: transactions.size, audit: structuredClone(audit), leaks: scanLeaks(serialized, candidates), tokenRequests: fixture.records.tokenRequests, redemptions: fixture.records.redemptions, signedTokens: fixture.records.idTokens.length, jwks: fixture.records.jwks, diagnostic, verifiedAmr: verifiedAmr.at(-1) ?? null, issuerRecorded: issuerRecorded.at(-1) ?? null, ...(securityMode ? { policyChanges } : {}) }
      }
      const first = snapshot(await invoke(callbackPath, url, cookie))
      let second
      if (replay) {
        audit.length = 0; lines.length = 0
        second = snapshot(await invoke(callbackPath, url, cookie))
      }
      return { start: { status: start.status, method: location.searchParams.get('code_challenge_method'), challengeMatches: location.searchParams.get('code_challenge') === challenge(transaction.codeVerifier), stateMatches: location.searchParams.get('state') === transaction.state, nonceMatches: location.searchParams.get('nonce') === transaction.nonce, redirectMatches: location.searchParams.get('redirect_uri') === redirectUri,
        ...(securityMode ? { freshRequested: location.searchParams.get('max_age') === '0' && location.searchParams.get('prompt') === 'login' } : {}) },
        first, replay: second }
    }
    // Keep unexpected grants observable in assertion/mutation runs without printing raw cookies.
    const initial = await login({ replay: mode === 'replay', allowSession: Boolean(validHashModes[mode]) || mode in amrModes || ['positive', 'replay', 'single-aud-foreign-azp', 'single-aud-null-azp', 'future-iat', 'non-finite-iat', 'iat-at-tolerance', 'bad-at-hash', 'null-at-hash', 'non-ascii-at-hash', 'jwks-rotation'].includes(mode) })
    if (mode !== 'jwks-rotation') return { mode, rejected: fixture.records.rejected, ...initial }
    setTime(1)
    const warm = (await login({ allowSession: true })).first
    fixture.rotate()
    setTime(59)
    const earlyMiss = (await login()).first
    setTime(60)
    const refreshed = (await login({ allowSession: true })).first
    setTime(359)
    const beforeExpiry = (await login({ allowSession: true })).first
    setTime(360)
    const expired = (await login({ allowSession: true })).first
    return { mode, ...initial, rotation: { warm, earlyMiss, refreshed, beforeExpiry, expired } }
  } finally {
    Date.now = realNow
    Object.assign(console, originals)
    await fixture.close()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.env.OIDC_CALLBACK_TLS_DIR) {
    const root = mkdtempSync(join(tmpdir(), 'ok-oidc-callback-'))
    let stopping
    const stop = signal => {
      stopping = signal
      if (activeChild) activeChild.fixtureStopReason = signal
      killGroup(activeChild)
    }
    const onTerm = () => stop('SIGTERM')
    const onInt = () => stop('SIGINT')
    process.on('SIGTERM', onTerm)
    process.on('SIGINT', onInt)
    // performance.now() measures from Node's own start, including static imports.
    const deadline = setTimeout(() => stop('total deadline'), Math.max(0, fixtureBudgetMs - performance.now()))
    try {
      // Node TLS and proxy settings must not silently change the trust boundary.
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        !/^(NODE_TLS_REJECT_UNAUTHORIZED|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|NODE_USE_ENV_PROXY|NODE_OPTIONS|NODE_EXTRA_CA_CERTS|OIDC_CALLBACK_TLS_DIR|OIDC_CALLBACK_UNTRUSTED)$/i.test(name)))
      if (performance.now() >= fixtureBudgetMs) stopping = 'total deadline'
      if (!stopping) stopping = await runChild(root, 'setup', env)
      for (const mode of [...modes, 'untrusted-tls']) {
        if (performance.now() >= fixtureBudgetMs) stopping ??= 'total deadline'
        if (stopping) process.stdout.write(JSON.stringify({ mode, fixtureError: 'not run: ' + stopping }) + '\n')
        else stopping = await runChild(root, mode, env)
      }
    } finally {
      clearTimeout(deadline)
      // runChild settles on close, after killing the whole group, before removing keys.
      killGroup(activeChild)
      rmSync(root, { recursive: true, force: true })
      process.off('SIGTERM', onTerm)
      process.off('SIGINT', onInt)
    }
  } else {
    const mode = process.argv[2]
    if (mode === 'setup') {
      const root = process.env.OIDC_CALLBACK_TLS_DIR
      for (const name of ['ca', 'untrusted-ca', 'server', 'untrusted-server', 'wrong-name']) {
        execFileSync('openssl', ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', name + '.key', '-out', name + '.csr', '-subj', '/CN=' + (name.endsWith('ca') ? name : 'localhost')], { cwd: root, stdio: 'ignore' })
        issueTestCertificate({ root, name, issuer: name === 'untrusted-server' ? 'untrusted-ca' : name.endsWith('ca') ? name : 'ca', selfSigned: name.endsWith('ca'), extensions: name.endsWith('ca') ? 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n' : `basicConstraints=CA:FALSE\nsubjectAltName=${name === 'wrong-name' ? 'DNS:localhost' : 'IP:127.0.0.1'}\nextendedKeyUsage=serverAuth\n` })
      }
    } else {
      if (![...modes, 'untrusted-tls'].includes(mode)) throw new Error('Unknown scenario')
      console.log(JSON.stringify(await flow(process.env.OIDC_CALLBACK_TLS_DIR, mode)))
    }
  }
}
