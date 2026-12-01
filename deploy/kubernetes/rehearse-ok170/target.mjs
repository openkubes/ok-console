import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { parse } from '../recovery-image.mjs'
import { isIP } from 'node:net'
import { isDeepStrictEqual } from 'node:util'
import { stop, readJson, kubeconfigPath } from './config.mjs'
import { prettyJson, sha256 } from './common.mjs'

const hashes = new WeakMap()
export function serverUrl(value) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) stop('target', 'server URL') // guard: target-url
  return `https://${url.hostname.toLowerCase()}:${url.port || '443'}`
}
export function lookupHost(host) {
  host = host.replace(/^\[|\]$/g, '')
  if (isIP(host)) return [host]
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', "import {lookup} from 'node:dns/promises'; console.log(JSON.stringify(await lookup(process.argv[1], {all:true})))", host], { encoding: 'utf8' })
  if (result.status !== 0) stop('target', 'DNS lookup failed') // guard: target-dns
  return JSON.parse(result.stdout).map((entry) => entry.address)
}
export const context = 'ok-shared-admin@ok-shared'
export function targetEnvironment(config, inherited = process.env) {
  kubeconfigPath(config.kubeconfig)
  if (Object.keys(inherited).some((key) => key.startsWith('KUBECTL_') && !(key === 'KUBECTL_KUBERC' && inherited[key] === 'false'))) stop('target', 'KUBECTL environment') // guard: target-kubectl-env
  if (inherited.KUBECONFIG !== undefined && inherited.KUBECONFIG !== config.kubeconfig) stop('target', 'KUBECONFIG environment') // guard: target-kube-env
  return { ...inherited, KUBECONFIG: config.kubeconfig, KUBECTL_KUBERC: 'false' }
}
export function kubectl(config, args, input, inherited = process.env, { nonce, setup = false, onDispatch } = {}) {
  if (hashes.get(config) !== sha256(readFileSync(config.kubeconfig))) stop('target', 'kubeconfig changed or unchecked') // guard: target-hash
  if (args[0] !== 'get' && !(args[0] === 'config' && args[1] === 'view')) checkTarget(config, { nonce, setup, inherited }) // guard: target-kubectl-write-check
  return targetRead(config, args, input, inherited, onDispatch)
}
function targetRead(config, args, input, inherited, onDispatch) {
  const bounded = [...args], separator = bounded.indexOf('--')
  const flagEnd = separator < 0 ? bounded.length : separator
  if (!bounded.slice(0, flagEnd).some((arg) => arg === '--request-timeout' || arg.startsWith('--request-timeout='))) bounded.splice(flagEnd, 0, '--request-timeout=15s') // guard: target-request-timeout
  const options = { env: targetEnvironment(config, inherited), input, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
  // Allow the longest seed wait (300s) to finish, while bounding even a stuck client.
  options.timeout = 330_000 // guard: target-process-timeout
  options.killSignal = 'SIGKILL' // guard: target-process-kill
  const result = spawnSync('kubectl', ['--context', context, ...bounded], options)
  if (result.pid) onDispatch?.() // guard: run-delete-dispatched
  if (result.error || result.status !== 0) stop('target', 'kubectl command failed') // guard: target-command
  return result.stdout
}
export function checkKubeconfig(config, document) {
  if (document?.clusters?.length !== 1 || document?.users?.length !== 1 || document?.contexts?.length !== 1) stop('target', 'one cluster user context required') // guard: target-counts
  const selected = document.contexts[0]
  if (selected.name !== context || document['current-context'] !== context || selected.context?.cluster !== document.clusters[0].name || selected.context?.user !== document.users[0].name) stop('target', 'context binding') // guard: target-context
  const cluster = document.clusters[0].cluster
  if (Object.hasOwn(cluster ?? {}, 'insecure-skip-tls-verify')) stop('target', 'insecure TLS') // guard: target-insecure
  if (['proxy-url', 'tls-server-name'].some((key) => Object.hasOwn(cluster ?? {}, key))) stop('target', 'TLS override') // guard: target-override
  if (typeof cluster?.['certificate-authority-data'] !== 'string' || !cluster['certificate-authority-data'].trim()) stop('target', 'CA data required') // guard: target-ca
  if (cluster.server !== config.expectedServer) stop('target', 'server mismatch') // guard: target-server
  if (config.forbiddenServers.some((server) => serverUrl(server) === serverUrl(cluster.server))) stop('target', 'forbidden server') // guard: target-forbidden
}
export function checkTarget(config, { nonce, setup = false, inherited = process.env, run = targetRead, lookup = lookupHost } = {}) {
  if (run === kubectl) run = targetRead // guard: target-default-reader
  hashes.delete(config) // guard: target-invalidate
  const initialHash = sha256(readFileSync(config.kubeconfig))
  targetEnvironment(config, inherited)
  if (!setup && (typeof nonce !== 'string' || !nonce.trim())) stop('target', 'marker nonce required') // guard: target-required-nonce
  const documents = parse('yaml', readFileSync(config.kubeconfig, 'utf8'), 'STOP target kubeconfig YAML')
  if (documents.length !== 1) stop('target', 'single kubeconfig document') // guard: target-document
  const [document] = documents
  checkKubeconfig(config, document)
  const addresses = lookup(new URL(config.expectedServer).hostname)
  const forbidden = config.forbiddenServers.flatMap((server) => lookup(new URL(server).hostname))
  if (!addresses.length || !forbidden.length || addresses.some((address) => forbidden.includes(address))) stop('target', 'forbidden server address') // guard: target-address
  const call = (args) => run(config, args, undefined, inherited)
  const resolved = parse('json', call(['config', 'view', '--raw', '--minify', '-o', 'json']), 'STOP target kubectl config JSON')
  checkKubeconfig(config, resolved)
  if (!isDeepStrictEqual(resolved.clusters[0].cluster, document.clusters[0].cluster) || !isDeepStrictEqual(resolved.users[0].user, document.users[0].user)) stop('target', 'kubectl config differential') // guard: target-differential
  const uid = call(['get', 'namespace', 'kube-system', '-o', 'jsonpath={.metadata.uid}']).trim()
  if (uid !== config.expectedKubeSystemUid) stop('target', 'kube-system UID') // guard: target-uid
  const nodes = JSON.parse(call(['get', 'nodes', '-o', 'json']))
  if (!Array.isArray(nodes.items) || nodes.items.length === 0) stop('target', 'empty nodes') // guard: target-empty
  if (nodes.items.some((node) => typeof node.metadata?.name !== 'string' || !node.metadata.name.startsWith(config.nodePrefix))) stop('target', 'node prefix') // guard: target-prefix
  if (setup && call(['get', 'configmap', 'ok170-rehearsal-marker', '-n', 'kube-system', '--ignore-not-found', '-o', 'json']).trim()) stop('target', 'setup marker exists') // guard: target-setup-marker
  if (!setup) verifyMarker(config, nonce, run, inherited)
  if (sha256(readFileSync(config.kubeconfig)) !== initialHash) stop('target', 'kubeconfig changed during check') // guard: target-stable
  hashes.set(config, initialHash)
  return { server: config.expectedServer, kubeSystemUid: uid }
}
export function verifyMarker(config, nonce, run = kubectl, inherited = process.env) {
  const marker = JSON.parse(run(config, ['get', 'configmap', 'ok170-rehearsal-marker', '-n', 'kube-system', '-o', 'json'], undefined, inherited))
  if (typeof nonce !== 'string' || !nonce.trim() || marker.data?.runNonce !== nonce) stop('target', 'marker nonce') // guard: target-marker
  return marker
}
function identity(object) {
  const { apiVersion, kind, metadata } = object ?? {}
  if (typeof apiVersion !== 'string' || typeof kind !== 'string' || typeof metadata?.name !== 'string' || !/^[A-Za-z][A-Za-z0-9]*$/.test(kind) || !/^[a-z0-9][a-z0-9.-]*$/.test(metadata.name) || (metadata.namespace !== undefined && !/^[a-z0-9][a-z0-9.-]*$/.test(metadata.namespace))) stop('target', 'object identity') // guard: target-identity
  return { apiVersion, kind, name: metadata.name, ...(metadata.namespace ? { namespace: metadata.namespace } : {}) }
}
const resource = (id) => `${id.kind}${id.apiVersion.includes('/') ? `.${id.apiVersion.split('/')[0]}` : ''}/${id.name}`
const scope = (id) => id.namespace ? ['-n', id.namespace] : []
export function assertSetupAbsent(config, rendered, run = kubectl) {
  checkTarget(config, { setup: true, run }) // guard: target-setup-check
  const objects = [{ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'ok170-rehearsal-marker', namespace: 'kube-system' } },
    { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'openkubes-console' } },
    ...rendered.filter((object) => ['ClusterRole', 'ClusterRoleBinding', 'Namespace'].includes(object.kind))]
  for (const object of objects) {
    const id = identity(object)
    const found = run(config, ['get', resource(id), ...scope(id), '--ignore-not-found', '-o', 'json'])
    if (found.trim()) stop('target', `setup object exists ${id.kind}/${id.name}`) // guard: target-existing
  }
}
export function recordCreatedObject(path, object) {
  const id = identity(object)
  if (typeof object.metadata.uid !== 'string' || !object.metadata.uid) stop('target', 'created UID required') // guard: target-created-uid
  const records = existsSync(path) ? readJson(path) : []
  if (!Array.isArray(records) || records.some((entry) => entry.kind === id.kind && entry.name === id.name && entry.namespace === id.namespace)) stop('target', 'duplicate created record') // guard: target-duplicate
  records.push({ ...id, uid: object.metadata.uid })
  writeFileSync(path, prettyJson(records), { mode: 0o600 })
}
export function createMarker(config, nonce, recordPath, run = kubectl) {
  if (typeof nonce !== 'string' || !nonce.trim()) stop('target', 'marker nonce required') // guard: target-create-nonce
  checkTarget(config, { setup: true, run }) // guard: target-create-check
  const marker = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'ok170-rehearsal-marker', namespace: 'kube-system' }, data: { runNonce: nonce } }
  const created = JSON.parse(run(config, ['create', '-f', '-', '-o', 'json'], JSON.stringify(marker), process.env, { setup: true }))
  recordCreatedObject(recordPath, created)
  return created
}
// Kubernetes DeleteOptions carries the UID precondition atomically; a GET followed by
// ordinary kubectl delete would allow a replacement object to be removed in the race.
export function deleteCreatedObjects(config, recordPath, nonce, run = kubectl, onProcessed = () => {}) {
  checkTarget(config, { nonce, run }) // guard: target-delete-check
  const records = readJson(recordPath)
  if (!Array.isArray(records)) stop('target', 'created records') // guard: target-records
  for (const entry of [...records].reverse()) {
    const id = identity({ apiVersion: entry.apiVersion, kind: entry.kind, metadata: entry })
    if (typeof entry.uid !== 'string' || !entry.uid) stop('target', 'record UID required') // guard: target-record-uid
    const raw = run(config, ['get', resource(id), ...scope(id), '--ignore-not-found', '-o', 'json'])
    if (!raw.trim()) { onProcessed(false); continue }
    const current = JSON.parse(raw)
    if (current.metadata?.uid !== entry.uid) stop('target', 'delete UID mismatch') // guard: target-delete-uid
    // Discovery supplies the plural resource rather than guessing English plurals.
    const api = id.apiVersion.includes('/') ? `/apis/${id.apiVersion}` : `/api/${id.apiVersion}`
    const discovery = JSON.parse(run(config, ['get', '--raw', api]))
    const matches = discovery.resources.filter((item) => item.kind === id.kind && !item.name.includes('/') && item.namespaced === Boolean(id.namespace))
    if (matches.length !== 1) stop('target', 'delete discovery') // guard: target-discovery
    const url = `${api}${id.namespace ? `/namespaces/${id.namespace}` : ''}/${matches[0].name}/${id.name}`
    const onDispatch = () => onProcessed(true)
    // Injected runners represent the dispatch itself. The default runner
    // dispatches only after rechecking the target and starting kubectl.
    if (run !== kubectl) onDispatch()
    run(config, ['delete', '--raw', url, '-f', '-'], JSON.stringify({ apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid: entry.uid } }), process.env, { nonce, onDispatch: run === kubectl ? onDispatch : undefined })
  }
}
