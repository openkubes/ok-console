// Only the disposable TLS fixture server imports this module. No standard BFF route.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { digestSessionValue, readSessionCookie, validateCsrf } from '../../../bff/security/session.mjs'

const target = ['okai-wp06-a', 'okai-diagnostics-synthetic', 'wp14-history']
const refs = ['wp14-history-fault', 'wp14-history-event', 'wp14-history-recovery']
const uids = { cluster_uid: 'synthetic-cluster-uid', namespace_uid: 'synthetic-namespace-uid', deployment_uid: 'synthetic-deployment-uid' }
const tool = 'read_investigation_evidence'
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right)
const forbidden = () => { throw new Error('Denied') }
const worker = fileURLToPath(new URL('./turn.py', import.meta.url))

export function localTurn(runtime, session, { python, directory, env, permitted }) {
  const expected = 'sha256:' + digestSessionValue(readSessionCookie(session.cookie))
  // Local launcher opt-in only. One chat owns exactly one result, bounded from admission.
  const fixtureWindow = process.env.WP15_FOUNDER === '1'
  const limit = fixtureWindow ? 20 : 3
  const maxAge = fixtureWindow ? Math.min(30 * 60000, 10 * 60000, 5 * 60000) : 120000
  let active
  let draining

  async function authorize(request) {
    const { context, decision } = await runtime.sessionRuntime.investigationAuthorizer({ request, starting: true })
    if (!decision.allowed || context?.sessionId !== expected || context.subject.method !== 'OIDC'
      || context.subject.id !== 'fixture-operator' || context.subject.subjectId !== 'fixture-operator'
      || context.subject.providerId !== 'okai-fixture-issuer' || decision.scope.environmentId !== 'community-preview'
      || !same(decision.scope.tenantIds, ['platform']) || permitted({ target, uids, refs, tool }) !== true
      || !validateCsrf({ method: request.method, origin: request.headers.origin, expectedOrigin: runtime.origin,
        token: request.headers['x-csrf-token'], context })) forbidden()
    const sessionEnd = Math.min(Date.parse(context.session.idleExpiresAt), Date.parse(context.session.absoluteExpiresAt))
    if (!Number.isFinite(sessionEnd) || sessionEnd <= Date.now()) forbidden()
    return { sessionEnd, identity: context.subject.id, provider: context.subject.providerId, subject: context.subject.subjectId,
      session: context.sessionId, epoch: context.deploymentEpoch, environment: decision.scope.environmentId,
      tenants: decision.scope.tenantIds, method: context.subject.method }
  }

  function sameOwner(owner, turn) {
    // Background Console refresh can touch idle expiry. Never adopt a later deadline.
    return owner.sessionEnd >= turn.ends && same({ ...owner, sessionEnd: turn.owner.sessionEnd }, turn.owner)
  }

  function retire(turn) {
    if (!turn || active !== turn) return
    active = undefined
    clearTimeout(turn.timer)
    draining = turn.done
    turn.child.stdin.end()
    if (turn.state === 'asking') turn.child.kill('SIGTERM')
    turn.done.finally(() => { draining = undefined })
  }

  function start(owner, id, question) {
    const started = Date.now()
    const ends = Math.min(owner.sessionEnd, started + maxAge)
    const child = spawn(python, ['-B', '-u', worker], { env, cwd: directory, stdio: ['pipe', 'pipe', 'inherit'] })
    child.stdin.on('error', () => {})
    const turn = { id, child, owner, state: 'asking', done: once(child, 'close').catch(() => {}),
      lines: createInterface({ input: child.stdout })[Symbol.asyncIterator](), ends, started, clock: performance.now(), expires: Math.min(ends, started + 85000) }
    arm(turn, turn.expires)
    active = turn
    child.stdin.write(JSON.stringify({ owner: { ...owner, sessionEnd: undefined }, question, ends, fixtureWindow }) + '\n')
    return turn
  }

  function arm(turn, expiry) {
    clearTimeout(turn.timer)
    turn.expires = Math.min(expiry, turn.ends)
    turn.timer = setTimeout(() => retire(turn), Math.min(turn.expires - Date.now(),
      turn.expires - turn.started - (performance.now() - turn.clock)))
  }

  function expired(turn) {
    return Date.now() >= turn.expires || performance.now() - turn.clock >= turn.expires - turn.started
  }

  async function handle(request, response) {
    const reply = (code, data = { state: 'unavailable' }) => {
      if (response.destroyed) return
      response.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
      response.end(JSON.stringify(data))
    }
    const action = request.headers['x-wp15-action']
    const id = request.headers['x-wp15-turn']
    if (request.method !== 'POST' || request.url !== '/__wp15' || request.headers.origin !== runtime.origin
      || request.headers['transfer-encoding'] || request.headers['content-length'] !== '0'
      || typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) return reply(403)
    const encoded = request.headers['x-wp15-question']
    let question
    if (action === 'ask' || action === 'follow') {
      if (typeof encoded !== 'string' || encoded.length > 2800 || !/^[A-Za-z0-9_-]+$/.test(encoded)) return reply(400)
      question = Buffer.from(encoded, 'base64url').toString('utf8').trim()
      if (!question || question.length > 500 || /[\u0000-\u001f\u007f\ufffd]/.test(question)) return reply(400)
    } else if (encoded !== undefined) return reply(400)
    if (action === 'ask' && draining) await Promise.race([draining, new Promise(resolve => setTimeout(resolve, 2000))])
    const owner = await authorize(request).catch(() => null)
    if (!owner) {
      // Retire only the affected session. A denied read must not revive after rights return.
      if (active?.id === id && readSessionCookie(request.headers.cookie) === readSessionCookie(session.cookie)) retire(active)
      return reply(403)
    }
    if (response.destroyed) return
    if (action === 'ask' && (active || draining)) return reply(409)
    const turn = action === 'ask' ? start(owner, id, question) : active
    if (!turn || turn.id !== id) return reply(403)
    if (!sameOwner(owner, turn) || expired(turn)) {
      retire(turn)
      return reply(403)
    }
    function current() {
      if (turn !== active || response.destroyed || expired(turn)) forbidden()
    }
    if (action === 'cancel') {
      retire(turn)
      return reply(200, { state: 'cancelled' })
    }
    if (action === 'check') return reply(200, { state: 'active' })
    if (turn.busy) return reply(409)
    if (action !== 'ask') {
      const decision = turn.state === 'pending' && ['approve', 'deny'].includes(action)
        && request.headers['x-wp15-decision'] === turn.nonce
      const cite = turn.state === 'observed' && refs.includes(action)
      const follow = action === 'follow' && turn.state === 'observed' && turn.count < limit
      if (!decision && !cite && !follow) return reply(403)
      if (decision) {
        turn.state = 'deciding'
        delete turn.nonce
        // The worker still enforces the decision deadline before the one lookup.
        if (fixtureWindow && action === 'approve') arm(turn, turn.ends)
      }
      if (expired(turn)) {
        retire(turn)
        return reply(403)
      }
      turn.child.stdin.write((follow ? JSON.stringify({ question }) : action) + '\n')
    }
    turn.busy = true
    const disconnect = () => retire(turn)
    response.once('close', disconnect)
    try {
      for (;;) {
        const { value, done } = await turn.lines.next()
        if (done || value.length > 8192) forbidden()
        const data = JSON.parse(value)
        if (!sameOwner(await authorize(request), turn)) forbidden()
        current()
        if (data.check === true) {
          if (!same(data.target, target) || !same(data.uids, uids) || !same(data.refs, refs)
            || data.tool !== tool || (turn.binding && !same(turn.binding, data))) forbidden()
          turn.binding = data
          turn.child.stdin.write('allowed\n')
          continue
        }
        if (action === 'ask' && data.state === 'pending' && turn.binding && data.action === tool
          && data.result === turn.binding.result && same(data.target, target) && typeof data.nonce === 'string' && data.nonce.length === 36
          && Number.isFinite(data.expires) && data.expires > Date.now()) {
          turn.state = 'pending'
          turn.nonce = data.nonce
          arm(turn, Math.min(data.expires, Date.now() + (fixtureWindow ? 120000 : 30000)))
          current()
          data.expires = turn.expires
          data.limit = limit
        } else if (['approve', 'follow'].includes(action) && data.state === 'observed'
          && same(data.support, refs.slice(0, 2)) && same(data.counter, refs.slice(2))) {
          turn.count = (turn.count ?? 0) + 1
          if (data.index !== turn.count || turn.count > limit) forbidden()
          turn.state = 'observed'
          data.expires = turn.expires
        } else if (action === 'follow' && data.state === 'abstained' && data.index === turn.count + 1) {
          turn.count++
          data.expires = turn.expires
        } else if (action === 'deny' && data.state === 'denied' || ['ask','approve','follow'].includes(action) && data.state === 'abstained') {
          retire(turn)
        } else if (!(refs.includes(action) && data.state === 'citation' && data.id === action)) forbidden()
        return reply(200, data)
      }
    } catch {
      retire(turn)
      return reply(503)
    } finally {
      response.off('close', disconnect)
      turn.busy = false
    }
  }

  // Wrap only this fixture instance. Prevent access to the ordinary scenario/result surface.
  const listeners = runtime.server.listeners('request')
  if (listeners.length !== 1) forbidden()
  const [handler] = listeners
  runtime.server.off('request', handler)
  runtime.server.on('request', (req, res) => {
    // Match the BFF's URL parser, and reject non-canonical or cross-origin targets.
    let url
    try { url = new URL(req.url, runtime.origin) } catch { res.writeHead(400).end(); return }
    if (url.origin !== runtime.origin || req.url !== url.pathname + url.search ||
        req.headers.host !== url.host ||
        Object.keys(req.headers).some(key => key === 'forwarded' || key.startsWith('x-forwarded-'))) {
      res.writeHead(403).end()
    } else if (req.url === '/__wp15') {
      handle(req, res).catch(() => res.destroy())
    } else if (!req.url.startsWith('/') || req.url.includes('%') || req.url.includes('\\') || req.url.includes('..')
      || url.pathname.startsWith('/api/console/v0/investigations')) {
      res.writeHead(404).end()
    } else handler(req, res)
  })
  return async () => {
    const turn = active
    retire(turn)
    await draining
  }
}
