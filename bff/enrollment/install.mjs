#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { isLoopbackOrigin, LocalIdentityClient, protectedPrompt } from '../cli/localIdentityTransport.mjs'

class InstallError extends Error {}
// The step in progress, named in the failure message when an unexpected error has no safe detail of its own.
let stage = 'start'

process.umask(0o077)
const digest = value => createHash('sha256').update(value)
const args = parseArgs({ options: { origin: { type: 'string' }, intent: { type: 'string' }, context: { type: 'string' } } }).values
const https = (value) => {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new InstallError('Expected a trusted HTTPS endpoint.')
  return url
}
// The Console's declarative VM inventory configuration: 1–16 unique namespace names for list-only Roles.
const vmNamespaces = (value) => {
  const namespaces = value?.namespaces
  if (!Array.isArray(namespaces) || !namespaces.length || namespaces.length > 16 || new Set(namespaces).size !== namespaces.length ||
    namespaces.some(name => typeof name !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name))) {
    throw new InstallError('The VM inventory configuration is invalid.')
  }
  return namespaces
}
const origin = https(args.origin)
if (origin.pathname !== '/' || !/^[0-9a-f-]{36}$/.test(args.intent ?? '') || !args.context) {
  throw new InstallError('Provide the Console HTTPS origin, enrollment reference and Kubernetes context.')
}
const run = (binary, parameters, options = {}) => {
  try { return execFileSync(binary, parameters, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 125_000, ...options }) }
  catch { throw new InstallError(`${binary} could not complete its authorized installation step. Check the target context and access.`) }
}
const k = (...parameters) => run('kubectl', ['--context', args.context, '--request-timeout=12s', ...parameters])
const terminalRequest = async (data) => {
  const response = await fetch(new URL('/api/console/v0/enrollment/terminal', origin), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ intent: args.intent, ...data }),
    redirect: 'error', signal: AbortSignal.timeout(8_000),
  })
  if (!response.ok) throw new InstallError('The enrollment request was refused. Check the signed-in identity and request lifetime.')
  return response.json()
}

const loopbackCode = async (authorize) => {
  const verifier = randomBytes(32).toString('base64url')
  const state = randomBytes(32).toString('base64url')
  const challenge = digest(verifier).digest('base64url')
  const callback = createServer()
  await new Promise((resolve, reject) => callback.once('error', reject).listen(0, '127.0.0.1', resolve))
  const redirect = `http://127.0.0.1:${callback.address().port}/callback`
  let timer
  try {
    const code = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new InstallError('Terminal authorization expired. Check your signed-in Console browser.')), 120_000)
      callback.on('request', (request, response) => {
        const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Type': 'text/plain' }
        const url = new URL(request.url, redirect)
        const received = url.searchParams.get('code')
        if (request.method !== 'GET' || request.headers.host !== new URL(redirect).host || url.pathname !== '/callback' ||
          url.searchParams.get('state') !== state || !received || received.length > 4096) {
          response.writeHead(400, headers).end('Invalid authorization callback.')
          return
        }
        const scriptNonce = randomBytes(18).toString('base64url')
        response.writeHead(200, {
          ...headers, 'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${scriptNonce}'; frame-ancestors 'none'`,
        }).end(`<!doctype html><meta charset="utf-8"><title>OpenKubes authorization</title><p>Authorization received. Continue in your terminal.</p><script nonce="${scriptNonce}">history.replaceState(null, '', '/complete')</script>`, () => resolve(received))
      })
      authorize({ redirect, state, challenge })
    })
    return { code, verifier, redirect }
  } finally {
    clearTimeout(timer)
    callback.close()
    callback.closeAllConnections()
  }
}

const consoleProof = async (clusterUid, certificate) => {
  const launch = process.platform === 'darwin' ? 'open' : process.platform === 'linux' ? 'xdg-open' : null
  if (!launch) throw new InstallError('Run the installer on a workstation with the signed-in Console browser.')
  const { code, verifier } = await loopbackCode(({ redirect, state, challenge }) => {
    const browser = new URL('/', origin)
    browser.hash = `/terminal-enrollment?${new URLSearchParams({
      intent: args.intent, clusterUid, peer: certificate.fingerprint256, challenge, redirect, state,
    })}`
    process.stdout.write('Confirming enrollment through the signed-in Console browser.\n')
    run(launch, [browser.href], { timeout: 8000 })
  })
  return { grant: code, verifier }
}

const terminalIdentity = async (plan, nonce) => {
  const issuer = https(plan.issuer)
  const discovery = await fetch(`${issuer.href.replace(/\/$/, '')}/.well-known/openid-configuration`, {
    redirect: 'error', signal: AbortSignal.timeout(8_000),
  })
  if (!discovery.ok) throw new InstallError('The Console identity provider is unavailable.')
  const metadata = await discovery.json()
  const auth = https(metadata.authorization_endpoint)
  const exchange = https(metadata.token_endpoint)
  if (metadata.issuer !== plan.issuer || auth.origin !== issuer.origin || exchange.origin !== issuer.origin) {
    throw new InstallError('The identity issuer returned endpoints outside its trust domain.')
  }
  const { code, verifier, redirect } = await loopbackCode(({ redirect, state, challenge }) => {
    auth.search = new URLSearchParams({
      client_id: plan.clientId, response_type: 'code', scope: 'openid', redirect_uri: redirect, state, nonce,
      code_challenge_method: 'S256', code_challenge: challenge,
    }).toString()
    process.stdout.write(`Sign in with the same account that requested enrollment. Open this URL in your browser:\n${auth.href}\n`)
  })
  const tokenResponse = await fetch(exchange, { method: 'POST', body: new URLSearchParams({
    grant_type: 'authorization_code', client_id: plan.clientId, code, redirect_uri: redirect, code_verifier: verifier,
  }), redirect: 'error', signal: AbortSignal.timeout(8_000) })
  if (!tokenResponse.ok) throw new InstallError('Terminal sign-in could not be completed.')
  const { id_token: assertion } = await tokenResponse.json()
  if (typeof assertion !== 'string' || assertion.length > 12_288) throw new InstallError('Terminal sign-in returned an invalid assertion.')
  return assertion
}

async function install() {
  stage = 'enrollment request'
  const plan = await terminalRequest({})
  if (plan.authentication === 'Local' && !plan.outboundUrl && !isLoopbackOrigin(origin.origin)) {
    throw new InstallError('Terminal sign-in as a Local administrator needs the Console at a loopback address (https://localhost, https://127.0.0.1 or https://[::1]). Open the Console there and request a new command, or use OIDC sign-in or the Outbound connector.')
  }
  stage = 'cluster identity'
  const clusterUid = k('get', 'namespace', 'kube-system', '-o', 'jsonpath={.metadata.uid}').trim()
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(clusterUid) || !/^[A-Za-z0-9.-]{1,253}$/.test(plan.hostname) ||
    (plan.expectedClusterUid && plan.expectedClusterUid !== clusterUid)) {
    throw new InstallError('The Kubernetes context or enrollment route has an invalid identity.')
  }
  process.stdout.write(`Installing read-only observations for ${plan.clusterName} in Kubernetes context ${args.context}.\n`)
  const root = await mkdtemp(join(tmpdir(), 'openkubes-enrollment-'))
  const name = 'openkubes-observer'
  const key = join(root, 'tls.key')
  const cert = join(root, 'tls.crt')
  const ca = join(root, 'client-ca.crt')
  const secretName = `${name}-${args.intent.slice(0, 12)}`
  let localClient
  try {
    stage = 'observer certificate'
    const existing = k('-n', plan.namespace, 'get', 'secret', secretName, '--ignore-not-found', '-o', 'json')
    if (existing) {
      const data = JSON.parse(existing).data
      await writeFile(key, Buffer.from(data['tls.key'], 'base64'), { mode: 0o600 })
      await writeFile(cert, Buffer.from(data['tls.crt'], 'base64'), { mode: 0o600 })
    } else {
      run('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', '-sha256', '-nodes', '-days', '30',
        '-keyout', key, '-out', cert, '-subj', '/CN=OpenKubes Observer', '-addext', 'basicConstraints=critical,CA:FALSE',
        '-addext', `extendedKeyUsage=${plan.outboundUrl ? 'clientAuth' : 'serverAuth'}`, '-addext', 'keyUsage=critical,digitalSignature',
        ...(plan.outboundUrl ? [] : ['-addext', `subjectAltName=${isIP(plan.hostname) ? 'IP' : 'DNS'}:${plan.hostname}`])])
    }
    const certificate = new X509Certificate(await readFile(cert))
    const nonce = digest(JSON.stringify(['openkubes.cluster-connection/v0alpha1', args.intent, clusterUid, certificate.fingerprint256])).digest('base64url')
    const proof = { clusterUid, certificate: certificate.toString() }
    stage = plan.outboundUrl ? 'browser confirmation' : plan.authentication === 'Local' ? 'Local administrator sign-in' : 'OIDC sign-in'
    if (plan.outboundUrl) Object.assign(proof, await consoleProof(clusterUid, certificate))
    else if (plan.authentication === 'Local') {
      localClient = new LocalIdentityClient({ origin: origin.origin })
      const username = await protectedPrompt('Local administrator username')
      const password = await protectedPrompt('Local administrator password')
      await localClient.request('/api/console/v0/local-identity/login', { username, password, code: await protectedPrompt('Authenticator code') })
    } else {
      proof.assertion = await terminalIdentity(plan, nonce)
    }
    stage = 'chart download'
    await writeFile(ca, plan.outboundUrl ? plan.receiverCa : plan.clientCa, { mode: 0o600 })
    const chart = join(root, 'producer.tgz')
    const archive = await fetch(https(plan.chart.archive), { signal: AbortSignal.timeout(20_000), redirect: 'follow' })
    if (!archive.ok || new URL(archive.url).protocol !== "https:") throw new InstallError('The approved chart archive could not be downloaded.')
    const chunks = []
    let size = 0
    for await (const chunk of archive.body) {
      size += chunk.length
      if (size > 2 * 1024 * 1024) throw new InstallError('Chart archive exceeds the expected size.')
      chunks.push(chunk)
    }
    const bytes = Buffer.concat(chunks)
    if (digest(bytes).digest('hex') !== plan.chart.sha256) throw new InstallError('Chart digest verification failed.')
    await writeFile(chart, bytes, { mode: 0o600 })
    const values = join(root, 'values.json')
    await writeFile(values, JSON.stringify({ image: plan.chart.image,
      clusterName: plan.clusterName, environmentId: plan.environmentId, tenantId: plan.tenantId,
      tls: { existingSecret: secretName, clientIdentity: plan.clientIdentity }, ingress: { from: plan.ingressPeers },
      ...(plan.outboundUrl ? { outbound: { url: https(plan.outboundUrl).href,
        ...(plan.receiverAddress ? { receiverAddress: plan.receiverAddress } : {}) } } : {}),
      workloadInventory: plan.workloadInventory, hosting: plan.hosting,
      ...(plan.vmInventory === undefined ? {} : { vmInventory: { namespaces: vmNamespaces(plan.vmInventory) } }) }), { mode: 0o600 })
    stage = 'registration'
    if (localClient) await localClient.request('/api/console/v0/enrollment/terminal', { intent: args.intent, ...proof })
    else await terminalRequest(proof)
    stage = 'Producer installation'
    if (!k('get', 'namespace', plan.namespace, '--ignore-not-found', '-o', 'name').trim()) k('create', 'namespace', plan.namespace)
    if (!existing) k('-n', plan.namespace, 'create', 'secret', 'generic', secretName, '--type=kubernetes.io/tls',
      `--from-file=tls.crt=${cert}`, `--from-file=tls.key=${key}`, `--from-file=client-ca.crt=${ca}`)
    run('helm', ['upgrade', '--install', name, chart, '--kube-context', args.context, '--namespace', plan.namespace,
      '--values', values, '--wait', '--timeout', '90s'])
    process.stdout.write('Producer enrolled. The Console will show the cluster after its first verified observation.\n')
  } finally {
    if (localClient) await localClient.close().catch(() => process.stderr.write('Terminal sign-out could not be confirmed.\n'))
    await rm(root, { recursive: true, force: true })
  }
}

try { await install() } catch (error) {
  process.stderr.write(`${error instanceof InstallError ? error.message : `Enrollment failed during the ${stage} step. No further detail is shown to protect credentials.`}\n`)
  process.exitCode = 1
}
