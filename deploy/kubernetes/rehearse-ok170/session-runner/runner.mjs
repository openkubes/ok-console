/** M4 JSONL protocol (stdin/stdout, or one JSONL connection to --socket).
 * First login/park/fresh-login supplies {config: runConfig, identity: index=0}.
 * Identity file: JSON array of {username,password}. Never read clientSecretFile.
 * probe: {handle, replicas:[{replicaId,port}], expectation:'valid'|'rejected',
 * routes?: ['/api/console/v0/overview', '/api/console/v0/clusters', ...]}.
 * Ports are already-running per-Pod loopback TLS port-forwards owned by M5.
 * resume: {handle}. close: {handle?}; omitting handle closes the whole runner.
 * --socket emits {socket:<path>} once, creates its own 0700 directory, and removes
 * only its own socket/directory at shutdown. Cookies never cross the protocol.
 */
import https from 'node:https'
import net from 'node:net'
import { readFile, mkdtemp, chmod, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { chromium } from '@playwright/test'
import { openFlow, submitFlow } from './flows.mjs'

const ORIGIN = 'https://console.ok-shared.internal'
const SESSION = '__Host-ok_console_session'
const TRANSACTION = '__Host-ok_console_oidc'
const SESSION_PATH = '/api/console/v0/auth/session'
const DEFAULT_ROUTES = ['/api/console/v0/overview', '/api/console/v0/clusters']
const fail = () => { throw new Error('RUNNER_INVALID') }
const requireValue = (value) => { if (!value) fail() }

export class SessionRunner {
  constructor(config, { now = () => performance.now() } = {}) {
    requireValue(config?.oidc?.testIdentitiesFile && config.oidc.caFile && config.ingressCaFile && net.isIP(config.ingressAddress))
    requireValue(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' && !process.env.DEBUG && !process.env.PWDEBUG && !process.env.NODE_DEBUG)
    this.config = config
    this.now = now
    this.handles = new Map()
  }

  async transport(url, { method = 'GET', headers = {}, body, port } = {}) {
    requireValue(url.protocol === 'https:' && !url.username && !url.password)
    const consoleHost = url.hostname === 'console.ok-shared.internal'
    requireValue(consoleHost || url.hostname === 'keycloak.ok-shared.internal')
    const ca = await readFile(consoleHost ? this.config.ingressCaFile : this.config.oidc.caFile)
    return new Promise((resolve, reject) => {
      const request = https.request(url, {
        method, headers: { ...headers, host: url.host, 'accept-encoding': 'identity' }, ca,
        rejectUnauthorized: true, servername: url.hostname,
        ...(consoleHost ? { hostname: port ? '127.0.0.1' : this.config.ingressAddress, port: port ?? (url.port || 443) } : {}),
        timeout: 10000,
      }, (response) => {
        const chunks = []
        let size = 0
        response.on('data', (chunk) => {
          size += chunk.length
          if (size > 2 * 1024 * 1024) request.destroy(new Error('RESPONSE_LIMIT'))
          else chunks.push(chunk)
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

  async flow(action, index) {
    this.browser ??= await chromium.launch({ headless: true })
    let state
    try {
      const started = this.now()
      state = await openFlow(this.browser, this.transport.bind(this), ORIGIN)
      state.started = started
      state.identityIndex = index
      const cookies = await state.context.cookies(ORIGIN)
      requireValue(cookies.some((cookie) => cookie.name === TRANSACTION && cookie.value))
      if (action !== 'park') {
        const callback = await submitFlow(state, await this.identity(index))
        requireValue(callback.status === 302)
        const session = (await state.context.cookies(ORIGIN)).find((cookie) => cookie.name === SESSION && cookie.value)
        requireValue(session)
        state.cookie = `${SESSION}=${session.value}`
        state.loggedIn = this.now()
        // Freeze the header before any session endpoint can clear the browser jar.
        const check = await this.transport(new URL(SESSION_PATH, ORIGIN), { headers: { cookie: state.cookie } })
        requireValue(check.status === 200)
        await state.context.close()
      }
      const handle = randomUUID()
      this.handles.set(handle, state)
      return { outcome: 'pass', handle, ...(action === 'park' ? { parked: true, codeIssued: false } : { cookieSent: true, status: 200 }), elapsedMs: this.now() - state.started }
    } catch (error) {
      await state?.context.close().catch(() => {})
      throw error
    }
  }

  async probe(state, message) {
    requireValue(state.cookie && ['valid', 'rejected'].includes(message.expectation))
    const routes = message.routes ?? DEFAULT_ROUTES
    requireValue(Array.isArray(routes) && routes.length > 0 && routes.every((route) => typeof route === 'string' && /^\/api\/console\/v0\/(?:overview|clusters(?:\/[A-Za-z0-9_-]+)?|evidence\/[A-Za-z0-9_-]+)$/.test(route)))
    requireValue(Array.isArray(message.replicas) && message.replicas.length > 0 && new Set(message.replicas.map((replica) => replica.replicaId)).size === message.replicas.length)
    const records = []
    for (const replica of message.replicas) {
      requireValue(typeof replica.replicaId === 'string' && /^[a-z0-9][a-z0-9.-]{0,252}$/.test(replica.replicaId) && Number.isInteger(replica.port) && replica.port > 0 && replica.port <= 65535)
      for (const route of [...routes, SESSION_PATH]) {
        const elapsedMs = this.now() - state.loggedIn
        requireValue(elapsedMs < 15 * 60 * 1000)
        const result = await this.transport(new URL(route, ORIGIN), { headers: { cookie: state.cookie }, port: replica.port })
        const expected = message.expectation === 'valid' ? 200 : route === SESSION_PATH ? 401 : 403
        records.push({ replicaId: replica.replicaId, route: route === SESSION_PATH ? 'session' : 'protected', status: result.status, cookieSent: true, elapsedMs })
        requireValue(result.status === expected)
      }
    }
    return { outcome: 'pass', records }
  }

  async resume(state) {
    requireValue(!state.cookie && !state.consumed)
    state.consumed = true
    try {
      if (this.now() - state.started >= 300000) return { outcome: 'inconclusive', reason: 'PARK_EXPIRED', elapsedMs: this.now() - state.started }
      const callback = await submitFlow(state, await this.identity(state.identityIndex))
      const elapsedMs = this.now() - state.started
      if (elapsedMs >= 300000) return { outcome: 'inconclusive', reason: 'PARK_EXPIRED', elapsedMs }
      const result = JSON.parse(callback.body.toString('utf8'))
      requireValue(callback.transactionCookieSent)
      requireValue(callback.status === 401 && result?.error?.code === 'OIDC_TRANSACTION_INVALID')
      requireValue(!(await state.context.cookies(ORIGIN)).some((cookie) => cookie.name === SESSION && cookie.value))
      requireValue(!(callback.headers['set-cookie'] ?? []).some((cookie) => cookie.startsWith(`${SESSION}=`) && !cookie.startsWith(`${SESSION}=;`)))
      const transaction = (await state.context.cookies(ORIGIN)).find((cookie) => cookie.name === TRANSACTION)
      const denial = await this.transport(new URL('/api/console/v0/overview', ORIGIN), { headers: { ...(transaction ? { cookie: `${TRANSACTION}=${transaction.value}` } : {}) } })
      requireValue(denial.status === 403)
      return { outcome: 'pass', status: callback.status, protectedStatus: denial.status, transactionCookieSent: true, newSession: false, elapsedMs }
    } finally {
      await state.context.close()
    }
  }

  async execute(message) {
    if (message.action === 'close') {
      if (message.handle) {
        const state = this.handles.get(message.handle)
        requireValue(state)
        await state.context.close().catch(() => {})
        this.handles.delete(message.handle)
      } else {
        this.handles.clear()
        await this.browser?.close()
      }
      return { outcome: 'pass', closed: true }
    }
    if (['login', 'fresh-login', 'park'].includes(message.action)) return this.flow(message.action, message.identity ?? 0)
    const state = this.handles.get(message.handle)
    requireValue(state)
    if (message.action === 'probe') return this.probe(state, message)
    if (message.action === 'resume') return this.resume(state)
    fail()
  }
}

export async function serve({ socket = false } = {}) {
  let runner, server, directory
  let queue = Promise.resolve()
  const cleanup = async () => {
    await runner?.execute({ action: 'close' })
    server?.close()
    if (directory) await rm(directory, { recursive: true, force: true })
  }
  const listen = (input, output) => {
    const lines = createInterface({ input })
    lines.on('line', (line) => {
      queue = queue.then(async () => {
        let closing = false
        let result
        try {
          const message = JSON.parse(line)
          requireValue(message && typeof message === 'object')
          runner ??= new SessionRunner(message.config)
          result = await runner.execute(message)
          closing = message.action === 'close' && !message.handle
        } catch { result = { outcome: 'fail', reason: 'RUNNER_FAILED' } }
        output.write(`${JSON.stringify(result)}\n`)
        if (closing) { lines.close(); await cleanup(); input.destroy() }
      })
    })
    if (!socket) lines.on('close', () => { queue = queue.then(cleanup) })
  }
  process.once('SIGTERM', () => { void cleanup() })
  process.once('SIGINT', () => { void cleanup() })
  if (socket) {
    directory = await mkdtemp(join(tmpdir(), 'ok170-session-'))
    await chmod(directory, 0o700)
    const path = join(directory, 'runner.sock')
    server = net.createServer((connection) => listen(connection, connection))
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve) })
    await chmod(path, 0o600)
    process.stdout.write(`${JSON.stringify({ socket: path })}\n`)
  } else listen(process.stdin, process.stdout)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  serve({ socket: process.argv[2] === '--socket' }).catch(() => {
    process.stdout.write('{"outcome":"fail","reason":"RUNNER_FAILED"}\n')
    process.exitCode = 1
  })
}
