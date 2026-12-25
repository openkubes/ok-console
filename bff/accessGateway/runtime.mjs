import { randomUUID, X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { createServer } from 'node:https'
import { createAccessGateway } from '../../access-gateway/http.mjs'
import { connectDelegatedWorker } from '../../access-gateway/delegatedWorker.mjs'
import { canonicalLocalAccess, KUBERNETES_LOCAL_PROFILE } from '../deploymentPolicy.mjs'
import { startTargetWorker } from '../../access-gateway/worker.mjs'

const CHECK_INTERVAL_MS = 2000

async function readGatewayPem(file) {
  if (!file?.startsWith('/')) throw new Error('The Local access gateway requires an absolute CA path.')
  const bytes = await readFile(file)
  if (!bytes.length || bytes.length > 65_536) throw new Error('Invalid Local access gateway CA.')
  return bytes
}

async function readPublicCa(file) {
  const bytes = await readGatewayPem(file)
  for (const pem of bytes.toString().trim().split(/(?<=-----END CERTIFICATE-----)\s+(?=-----BEGIN CERTIFICATE-----)/)) {
    if (!/^-----BEGIN CERTIFICATE-----\r?\n(?:[a-zA-Z0-9+/=]+\r?\n)+-----END CERTIFICATE-----$/.test(pem) ||
        !new X509Certificate(pem).ca) throw new Error('The Local access gateway requires public CA certificates.')
  }
  return bytes.toString('base64')
}

export function createLocalGatewayRuntime({ load, tls, host, port, outboundPort, expectedOrigin, env }) {
  const canonical = canonicalLocalAccess(env)
  const delegated = env.OK_CONSOLE_PROFILE === KUBERNETES_LOCAL_PROFILE
  let gateway
  let active
  let running = false
  let timer
  let pending
  let lastStatus
  const report = status => {
    if (status !== lastStatus) console.log('Local access gateway ' + status)
    lastStatus = status
  }
  const isActive = state => active === state && state.listener.listening && state.target.alive()
  const retire = state => {
    if (active === state) {
      active = undefined
      if (running) report('unavailable')
    }
    state.listener?.close()
    state.listener?.closeAllConnections()
    void state.target?.close()
  }
  const verify = state => {
    state.probe ??= (async () => {
      try {
        if (state.target.alive() && (!delegated || await gateway.ready()) && (await state.target.probe()).status === 200) return true
      } catch { /* Credential and transport failures retire the whole activation. */ }
      retire(state)
      return false
    })().finally(() => { state.probe = undefined })
    return state.probe
  }
  const activate = async () => {
    const state = { generation: randomUUID() }
    let stage = 'configuration'
    try {
      const configured = env.OK_CONSOLE_LOCAL_GATEWAY_PORT
      const listenPort = Number(configured)
      if (!/^[1-9][0-9]{3,4}$/.test(configured ?? '') || listenPort < 1024 || listenPort > 65535 ||
          listenPort === port || listenPort === outboundPort) throw new Error('Invalid Local access gateway port.')
      const origin = new URL(delegated ? env.OK_CONSOLE_LOCAL_GATEWAY_ORIGIN : expectedOrigin)
      if (canonical) {
        if (env.OK_CONSOLE_LOCAL_GATEWAY_ORIGIN !== expectedOrigin || origin.protocol !== 'https:') {
          throw new Error('Canonical Local access requires the existing Console HTTPS origin.')
        }
      } else if (delegated && (origin.protocol !== 'https:' || origin.origin !== env.OK_CONSOLE_LOCAL_GATEWAY_ORIGIN ||
          origin.origin === expectedOrigin)) throw new Error('The delegated gateway requires a distinct HTTPS origin.')
      if (!delegated) origin.port = configured
      const pathPrefix = canonical ? '/ok258-kubernetes' : ''
      state.publicOrigin = origin.origin + pathPrefix
      state.serverCa = await readPublicCa(env.OK_CONSOLE_LOCAL_GATEWAY_CA_FILE)
      const listenerTls = delegated ? { ...tls, cert: await readGatewayPem(env.OK_CONSOLE_LOCAL_GATEWAY_TLS_CERT_FILE),
        key: await readGatewayPem(env.OK_CONSOLE_LOCAL_GATEWAY_TLS_KEY_FILE) } : tls
      if (delegated) {
        const leaf = new X509Certificate(listenerTls.cert)
        const hostname = origin.hostname.replace(/^\[|\]$/g, '')
        if (!(isIP(hostname) ? leaf.checkIP(hostname) : leaf.checkHost(hostname, { subject: 'never', wildcards: false }))) {
          throw new Error('The gateway serving certificate does not match the advertised origin.')
        }
      }
      gateway ??= await load()
      stage = 'storage'
      if (!await gateway.ready()) throw new Error('Local access gateway storage is unavailable.')
      if (!running) return
      stage = 'target worker'
      const unavailable = () => retire(state)
      state.target = delegated
        ? await connectDelegatedWorker(env, gateway.profile.revision, unavailable)
        : await startTargetWorker(gateway.file, gateway.profile.revision, unavailable)
      stage = 'target health'
      if (!running || !await verify(state) || !state.target.alive()) throw new Error('Local access gateway target is unavailable.')
      const authorize = async token => {
        if (!isActive(state)) return null
        const grant = await gateway.authorize(token)
        return isActive(state) ? grant : null
      }
      const target = { read: async operation => {
        if (!isActive(state)) throw new Error('Local access gateway is unavailable.')
        const result = await state.target.read(operation)
        if (result.status === 401) retire(state)
        return result
      } }
      const audit = delegated ? async event => {
        try { await gateway.audit(event) }
        catch (error) { retire(state); throw error }
      } : gateway.audit
      state.listener = createServer({ ...listenerTls, requestTimeout: 5000, headersTimeout: 3500, maxHeaderSize: 8192 },
        createAccessGateway({ profile: gateway.profile, authorize, audit, target, pathPrefix }))
      state.listener.maxConnections = 32
      stage = 'listener'
      await new Promise((resolve, reject) => {
        state.listener.once('error', reject)
        state.listener.listen(listenPort, host, resolve)
      })
      state.listener.on('error', () => retire(state))
      state.listener.once('close', () => {
        if (active === state) retire(state)
      })
      if (!running || !state.target.alive()) throw new Error('Local access gateway activation ended.')
      active = state
      report('available')
    } catch {
      retire(state)
      if (running) report('unavailable (' + stage + ')')
    }
  }
  const check = () => {
    if (!running) return
    pending = (active ? verify(active) : activate()).finally(() => {
      if (running) timer = setTimeout(check, CHECK_INTERVAL_MS)
    })
  }
  return {
    /** R1 readiness gate (OK-269 B): an active gateway for exactly this cluster; otherwise cached decisions are not used. */
    available(clusterId) {
      const state = active
      return Boolean(state && isActive(state) && gateway?.profile && clusterId === gateway.profile.clusterId)
    },
    // R1: a Kubernetes decision for the Gateway operator's own assignment, asked inside the isolated worker with a
    // SelfSubjectAccessReview as the impersonated subject. Only the boolean decision crosses back. Anything that is not
    // exactly the active profile's cluster, namespace and user, an inactive gateway or any failure denies.
    async review({ clusterId, namespace, principal } = {}, resource) {
      const state = active
      const profile = gateway?.profile
      if (!state || !isActive(state) || !profile || clusterId !== profile.clusterId || !namespace ||
          namespace !== profile.namespace || principal?.kind !== 'User' || principal.name !== profile.username) return false
      try {
        const result = await state.target.read({ kind: 'review', resource })
        if (result?.status === 401) retire(state)
        return result?.status === 201 && result.allowed === true
      } catch { return false }
    },
    start() {
      if (running) return
      running = true
      check()
    },
    async close() {
      running = false
      clearTimeout(timer)
      if (active) retire(active)
      await pending
    },
    async browser(request, response) {
      // OK-261: revoking and listing credentials must not depend on gateway or worker health.
      if (/\/local-kubeconfig-(?:revoke|credentials)(?:[?#]|$)/.test(request.url ?? '')) {
        if (!gateway) return void response.writeHead(503, { 'Cache-Control': 'no-store' }).end()
        return gateway.revokeHandler({ request, response })
      }
      const state = active
      if (!state || !isActive(state)) {
        response.writeHead(503, { 'Cache-Control': 'no-store' }).end()
        return
      }
      await gateway.browserHandler({ request, response, publicOrigin: state.publicOrigin, serverCa: state.serverCa,
        verify: () => verify(state), isActive: () => isActive(state),
        ...(delegated ? { onStorageFailure: () => retire(state) } : {}) })
    },
  }
}
