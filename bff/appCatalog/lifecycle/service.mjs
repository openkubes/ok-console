// App Catalog M2 orchestration (docs/architecture/app-catalog-m2.md §4–§12): preflight with a safe preview and a private
// plan, confirmed install/upgrade/uninstall with the final-write guard and post-verification, explicit personal re-check,
// interruption handling from database facts only, and the catalog anchor cleanup.
//
// Identities: the user's personal Developer mapping for every target action (reads, dry runs, Helm); the native issuer
// only to create and delete the per-operation anchor and to request the token. Never the shared Super Admin account,
// the writer or another user's identity. Tokens live only in memory and in the Helm process environment.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import yaml from 'js-yaml'
import { GitError } from '../../gitConnector/connector.mjs'
import { loadApp } from '../discovery.mjs'
import { OperationTokenRefused } from '../../nativeAccess/service.mjs'
import { HelmError } from './helm.mjs'
import { fetchExternalChart, gitInputs, InputError } from './inputs.mjs'
import { createKubeClient, driftOf, KubeError, ownedByRelease, supportedVersion } from './kube.mjs'
import { filesDigest, ManifestError, objectSetDigest, parseManifest } from './manifest.mjs'
import { classify, preview } from './outcome.mjs'
import { checkChartFiles, checkRendering } from './rules.mjs'

export const HELM_START_BUDGET_SECONDS = 450
const READ_BUDGET_SECONDS = 120
const VERIFY_MS = 30_000
const NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const ACTIONS = new Set(['install', 'upgrade', 'uninstall'])

export class LifecycleError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.name = 'LifecycleError'
    this.status = status
    this.code = code
    this.details = details
  }
}
const fail = (status, code, message, details) => { throw new LifecycleError(status, code, message, details) }
// Why a recorded state refuses a new upgrade or uninstall (#374): only a transitional state means another operation is
// running; NeedsAttention needs a re-check; Uninstalled and Failed are ended, with nothing left to change.
const stateRefusal = (state) => state === 'Deployed' ? null
  : state === 'NeedsAttention' ? new LifecycleError(409, 'CATALOG_RECHECK_REQUIRED', 'Re-check this deployment first.')
    : state === 'Uninstalled' ? new LifecycleError(409, 'CATALOG_RELEASE_UNINSTALLED', 'This deployment is already uninstalled. Nothing was changed.')
      : state === 'Failed' ? new LifecycleError(409, 'CATALOG_RELEASE_FAILED', 'This install failed and left nothing to change. Nothing was changed. Install the app again from the catalog.')
        : new LifecycleError(409, 'CATALOG_OPERATION_IN_PROGRESS', 'Another operation is running for this deployment.')
const auditUnavailable = () => new LifecycleError(503, 'CATALOG_AUDIT_UNAVAILABLE', 'The operation could not be recorded, so nothing was changed. Try again shortly.')
// Requested names in the audit of a preflight: printable ASCII, bounded; never values content.
const auditText = (value, max) => (typeof value === 'string' ? value.replace(/[^\x20-\x7e]/g, '').slice(0, max) || null : null)

const REFUSED = {
  forbidden: [403, 'FORBIDDEN', 'This session cannot use personal cluster access.'],
  'not-offered': [404, 'CATALOG_NOT_OFFERED', 'Deployments are not offered for this cluster.'],
  'issuer-starting': [503, 'CATALOG_TEMPORARILY_UNAVAILABLE', 'Personal cluster access is starting. Try again shortly.'],
  'cluster-not-current': [503, 'CATALOG_TEMPORARILY_UNAVAILABLE', 'The cluster is not currently observed. Try again shortly.'],
  ambiguous: [409, 'CATALOG_MAPPING_AMBIGUOUS', 'You have more than one personal mapping on this cluster; ask an administrator to keep one.'],
  'no-mapping': [403, 'CATALOG_NO_PERSONAL_MAPPING', 'You need your own Developer assignment on this cluster to deploy.'],
}
const TOKEN_REFUSED = {
  overlong: 'CATALOG_TOKEN_OVERLONG', 'insufficient-lifetime': 'CATALOG_TOKEN_LIFETIME', 'claims-mismatch': 'CATALOG_TOKEN_MISMATCH',
  'anchor-unknown': 'CATALOG_TOKEN_UNAVAILABLE', 'anchor-refused': 'CATALOG_TOKEN_UNAVAILABLE', 'mint-refused': 'CATALOG_TOKEN_UNAVAILABLE',
}

// Maps failures of the steps to API errors. Raw Kubernetes, Helm and Git texts never leave the BFF.
function mapError(error) {
  if (error instanceof LifecycleError) return error
  if (error instanceof OperationTokenRefused) return new LifecycleError(503, TOKEN_REFUSED[error.reason] ?? 'CATALOG_TOKEN_UNAVAILABLE', 'A personal credential for this operation could not be issued safely.')
  if (error instanceof KubeError) {
    if (error.code === 'FORBIDDEN' || error.code === 'UNAUTHORIZED') return new LifecycleError(403, 'CATALOG_KUBERNETES_REFUSED', 'Kubernetes refused your access in this namespace.')
    return new LifecycleError(502, 'CATALOG_KUBERNETES_UNAVAILABLE', 'The cluster could not be read.')
  }
  if (error instanceof HelmError) {
    if (error.code === 'CATALOG_BUSY') return new LifecycleError(503, 'CATALOG_BUSY', 'Another catalog operation is running. Try again shortly.')
    if (error.code === 'FORBIDDEN' || error.code === 'UNAUTHORIZED') return new LifecycleError(403, 'CATALOG_KUBERNETES_REFUSED', 'Kubernetes refused your access in this namespace.')
    if (error.code === 'RENDER_FAILED') return new LifecycleError(422, 'CATALOG_RENDER_FAILED', 'The chart could not be rendered.')
    return new LifecycleError(502, `CATALOG_HELM_${error.code}`.slice(0, 64), 'Helm could not complete the request.')
  }
  if (error instanceof ManifestError) return new LifecycleError(422, 'CATALOG_CONTRACT_REFUSED', error.message, [error.message])
  if (error instanceof InputError) return new LifecycleError(422, `CATALOG_INPUT_${error.code}`.slice(0, 64), error.message)
  if (error instanceof GitError) return new LifecycleError(['REF_NOT_FOUND', 'REF_INVALID', 'REF_NOT_LISTED'].includes(error.code) ? 404 : 502, `SOURCE_${error.code}`, error.message)
  return new LifecycleError(500, 'INTERNAL_ERROR', 'The operation failed unexpectedly.')
}

const actorOf = (context) => ({ actorId: `${context.subject.method}:${context.subject.id}`, actorDisplay: String(context.subject.displayName ?? context.subject.subjectId ?? 'User').slice(0, 200) })
const bindingKey = (t) => t.binding?.kind === 'Local' ? `local:${t.binding.clusterUid}` : `enrollment:${t.enrollment?.intent_id ?? ''}:${t.enrollment?.route_id ?? ''}`
const sameMapping = (a, b) => a.serviceAccount.name === b.serviceAccount.name && a.serviceAccount.uid === b.serviceAccount.uid
const objectRef = (item, resource) => ({ key: item.key, identity: item.identity, apiVersion: item.object.apiVersion, resource })

function chartMeta(files) {
  let chart
  try { chart = yaml.load(files['Chart.yaml'].toString('utf8'), { schema: yaml.CORE_SCHEMA }) } catch { chart = null }
  const name = typeof chart?.name === 'string' ? chart.name : null
  const version = chart?.version === undefined ? null : String(chart.version)
  if (!name || !/^[a-z0-9]([-a-z0-9_.]{0,61}[a-z0-9])?$/.test(name) || !version || !/^v?[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/.test(version)) {
    throw new LifecycleError(422, 'CATALOG_CONTRACT_REFUSED', 'Chart.yaml needs a valid name and version.', ['Chart.yaml needs a valid name and version.'])
  }
  return { name, version, appVersion: chart.appVersion === undefined ? null : String(chart.appVersion).slice(0, 100) }
}

// §8.3: Chart.yaml with the original name, version and appVersion, manifest.yaml with the confirmed objects (canonical
// JSON documents, which are YAML) and one template that returns the file without evaluating it again.
export function confirmedChart(meta, objects) {
  return {
    'Chart.yaml': Buffer.from(`apiVersion: v2\nname: ${JSON.stringify(meta.name)}\nversion: ${JSON.stringify(meta.version)}\n` +
      `${meta.appVersion === null ? '' : `appVersion: ${JSON.stringify(meta.appVersion)}\n`}type: application\n`),
    'manifest.yaml': Buffer.from(objects.map(item => `---\n${item.canonical}\n`).join('')),
    'templates/manifest.yaml': Buffer.from('{{ .Files.Get "manifest.yaml" }}\n'),
  }
}

async function writeTree(root, files) {
  for (const [path, data] of Object.entries(files)) {
    const target = join(root, path)
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await writeFile(target, data, { mode: 0o600 })
  }
}
async function readTree(root, paths) {
  return Object.fromEntries(await Promise.all(paths.map(async path => [path, await readFile(join(root, path))])))
}

export function createLifecycleService({ store, sources, connector, native, helm, tenantId, protectedNamespaces, plans,
  fetchExternal = fetchExternalChart, kubeClient = createKubeClient, now = () => Date.now(), log = () => {} }) {
  const running = new Set()

  // ---- events and anchors ---------------------------------------------------------------------------------------------
  function operation({ operationId = randomUUID(), deploymentId = null, clusterId, clusterUid, namespace, release, action, context, mapping, correlationId }) {
    const op = { operationId, deploymentId, token: null, base: { operationId, tenantId, clusterId, clusterUid, namespace, release, action,
      ...actorOf(context), serviceAccount: mapping?.serviceAccount.name ?? null, serviceAccountUid: mapping?.serviceAccount.uid ?? null, correlationId } }
    op.event = (type, extra = {}) => store.event({ ...op.base, deploymentId: op.deploymentId, type,
      ...(op.token && ['preflight_completed', 'preflight_rejected', 'operation_outcome', 'recheck'].includes(type)
        ? { tokenJti: op.token.jti, requestedSeconds: op.token.requestedSeconds, actualSeconds: op.token.actualSeconds } : {}), ...extra })
    return op
  }

  // Records the anchor cleanup of one operation: deleted by UID and confirmed absent, or cleanup_required.
  async function cleanupAnchor(op, clusterId, anchorName, anchorUid, refusal) {
    try {
      if (!anchorUid) {
        if (refusal === 'anchor-refused') await op.event('anchor_absent', { anchorName, errorCode: 'anchor-refused' })
        else if (refusal === 'anchor-unknown') await op.event('cleanup_required', { anchorName, errorCode: 'anchor-unknown' })
        return
      }
      const result = await native.deleteAnchor(clusterId, anchorName, anchorUid)
      if (result === 'absent') {
        await op.event('anchor_deleted', { anchorName, anchorUid })
        await op.event('anchor_absent', { anchorName, anchorUid })
      } else await op.event('cleanup_required', { anchorName, anchorUid, errorCode: result === 'conflict' ? 'uid-mismatch' : `delete-${result}` })
    } catch { log({ event: 'CATALOG_ANCHOR_CLEANUP_DEFERRED', operationId: op.operationId }) }
  }

  // One per-operation token around `work`. The start event naming `anchorName` must already be committed.
  async function withToken(op, t, mapping, anchorName, minRemainingSeconds, work) {
    let anchorUid = null
    let refusal = null
    try {
      const minted = await native.mint(t, mapping, { anchorName, operationId: op.operationId, minRemainingSeconds,
        onAnchor: async (uid) => { anchorUid = uid; await op.event('anchor_created', { anchorName, anchorUid: uid }) } })
      op.token = { jti: minted.jti, requestedSeconds: minted.requestedSeconds, actualSeconds: minted.actualSeconds }
      // M2 §6 step 5: the verified jti (not secret) is journaled before the credential is used, so even an interrupted
      // operation correlates with the target's audit log. Without that record the token is never used (fail closed);
      // the anchor is still deleted by UID below.
      try {
        await op.event('token_issued', { anchorName, anchorUid, tokenJti: minted.jti, requestedSeconds: minted.requestedSeconds, actualSeconds: minted.actualSeconds })
      } catch {
        throw auditUnavailable()
      }
      const credential = { apiServer: t.profile.apiServer, ca: native.apiTarget(t).apiCa, token: minted.token, expiresAt: minted.expiresAt }
      return await work(credential)
    } catch (error) {
      if (error instanceof OperationTokenRefused) refusal = error.reason
      throw error
    } finally {
      await cleanupAnchor(op, t.native.clusterId, anchorName, anchorUid, refusal)
    }
  }
  const anchorNameFor = (mapping) => `${mapping.serviceAccount.name}-cred-${randomUUID().replaceAll('-', '')}`

  async function resolvePersonal(clusterId, incoming, context) {
    const resolved = await native.resolve(clusterId, incoming, context)
    if (resolved.refused) {
      const [status, code, message] = REFUSED[resolved.refused] ?? REFUSED.forbidden
      throw new LifecycleError(status, code, message)
    }
    return resolved
  }

  // ---- cluster reads with the personal token -------------------------------------------------------------------------
  const kubeFor = (credential, t, deadlineMs) => kubeClient({ target: native.apiTarget(t), token: credential.token,
    deadline: () => Math.min(deadlineMs ?? Infinity, credential.expiresAt - 5000), now })

  async function observeRelease(dir, credential, { release, namespace }) {
    const history = await helm.history(dir, { release, namespace, credential })
    if (!history || !history.length) return null
    const latest = history.at(-1)
    const manifest = await helm.manifest(dir, { release, namespace, revision: latest.revision, credential })
    const hooks = await helm.hooks(dir, { release, namespace, revision: latest.revision, credential })
    const objects = parseManifest(manifest, namespace)
    return { history, latest, objects, digest: objectSetDigest(objects), hooksEmpty: !hooks.trim() }
  }

  async function liveObjects(kube, refs, namespace) {
    const live = new Map()
    for (const ref of refs) if (!live.has(ref.key)) live.set(ref.key, await kube.get(ref.apiVersion, ref.resource, namespace, ref.identity.name))
    return live
  }

  // §9: the release exactly as recorded — revision, status, no hooks, digest; every recorded object with its UID and Helm
  // ownership; no drift in managed fields (server-side apply dry run as the recorded field manager); new objects absent.
  async function verifyOwned(kube, record, observed, newObjects) {
    if (!observed || observed.latest.revision !== record.revision || observed.latest.status !== 'deployed' || !observed.hooksEmpty ||
      observed.digest !== record.objectSetDigest) fail(409, 'CATALOG_RELEASE_FOREIGN', 'Changed outside the Console: the release is not as the Console recorded it.')
    const live = await liveObjects(kube, record.objects, record.namespace)
    const drifted = []
    for (const item of record.objects) {
      const object = live.get(item.key)
      if (!object || object.metadata?.uid !== item.uid || !ownedByRelease(object, { release: record.release, namespace: record.namespace })) {
        fail(409, 'CATALOG_RELEASE_FOREIGN', 'Changed outside the Console: a recorded object is missing, replaced or not owned by this release.', [`${item.identity.kind}/${item.identity.name}`])
      }
      const rendered = observed.objects.find(candidate => candidate.key === item.key)
      if (!rendered) fail(409, 'CATALOG_RELEASE_FOREIGN', 'Changed outside the Console: the release no longer contains a recorded object.')
      const reason = await driftOf(kube, { object: rendered.object, resource: item.resource, fieldManager: item.fieldManager,
        release: record.release, namespace: record.namespace, live: object })
      if (reason) drifted.push(`${item.identity.kind}/${item.identity.name} (${reason})`)
    }
    if (drifted.length) fail(409, 'CATALOG_RELEASE_DRIFTED', 'Changed outside the Console: fields the release sets were changed.', drifted)
    const recorded = new Set(record.objects.map(item => item.key))
    const introduced = newObjects.filter(item => !recorded.has(item.key))
    const present = []
    for (const item of introduced) if (await kube.get(item.apiVersion, item.resource, record.namespace, item.identity.name)) present.push(`${item.identity.kind}/${item.identity.name}`)
    if (present.length) fail(409, 'CATALOG_RELEASE_FOREIGN', 'An object this version introduces already exists.', present)
    return new Map(record.objects.map(item => [item.key, live.get(item.key).metadata.uid]))
  }

  async function verifyAbsent(kube, observed, objects, namespace) {
    if (observed) fail(409, 'CATALOG_RELEASE_EXISTS', 'A release with this name already exists in the namespace.')
    const present = []
    for (const item of objects) if (await kube.get(item.apiVersion, item.resource, namespace, item.identity.name)) present.push(`${item.identity.kind}/${item.identity.name}`)
    if (present.length) fail(409, 'CATALOG_RELEASE_EXISTS', 'Objects of this release already exist in the namespace.', present)
  }

  // ---- inputs and rendering (credential-free) ---------------------------------------------------------------------
  async function loadInputs({ sourceId, appName, ref, environment }) {
    const source = await sources.get(sourceId)
    if (!source) fail(404, 'NOT_FOUND', 'Unknown source.')
    const refs = await connector.refs(source)
    const resolved = await connector.resolve(source, ref ?? source.defaultRef, { listed: refs })
    if (ref !== undefined && ref !== source.defaultRef && resolved.kind === 'commit' &&
      ![refs.head, ...refs.tags.map(item => item.commit), ...refs.branches.map(item => item.commit)].includes(resolved.commit)) {
      throw new GitError('REF_NOT_LISTED', 'Choose a listed tag or branch of this source.')
    }
    const snapshot = await connector.snapshot(source, resolved.commit)
    const loaded = loadApp(snapshot, appName)
    if (!loaded.app) fail(422, 'CATALOG_APP_INVALID', 'The app does not satisfy the catalog contract at this revision.', loaded.problems)
    if (loaded.app.spec.install.scope !== 'Namespaced') fail(422, 'CATALOG_CONTRACT_REFUSED', 'Cluster-scoped apps are out of scope.', ['spec.install.scope must be Namespaced.'])
    const inputs = gitInputs(snapshot, loaded.app, loaded.dir, environment)
    let chartFiles = inputs.chartFiles
    let chartDigest
    if (loaded.app.spec.chart.kind === 'external') {
      const fetched = await fetchExternal(loaded.app.spec.chart)
      chartFiles = fetched.files
      chartDigest = fetched.archiveDigest
    } else chartDigest = filesDigest(chartFiles)
    return { source, ref: ref ?? source.defaultRef, commit: inputs.commit, tree: inputs.tree, app: loaded.app, values: inputs.values,
      chartFiles, chartDigest, environment: environment ?? null }
  }

  // Phase A: contract checks on the chart files, `helm template`, normalization and scope checks, then the confirmed
  // chart, rendered again and compared by object-set digest.
  async function render(dir, kube, { inputs, release, namespace }) {
    const problems = checkChartFiles(inputs.chartFiles)
    if (problems.length) fail(422, 'CATALOG_CONTRACT_REFUSED', 'The chart does not satisfy the restricted chart contract.', problems)
    const meta = chartMeta(inputs.chartFiles)
    const version = await kube.version()
    if (!supportedVersion(version)) fail(422, 'CATALOG_KUBERNETES_UNSUPPORTED', `Kubernetes ${version.gitVersion} is outside the supported 1.34–1.37.`)
    const apiVersions = await kube.apiVersions()
    await writeTree(join(dir, 'chart'), inputs.chartFiles)
    const valuesFiles = []
    for (const [index, value] of inputs.values.entries()) {
      const path = join(dir, 'values', `${String(index).padStart(2, '0')}.yaml`)
      await writeTree(join(dir, 'values'), { [`${String(index).padStart(2, '0')}.yaml`]: value.data })
      valuesFiles.push(path)
    }
    const text = await helm.render(dir, { release, chartDir: join(dir, 'chart'), namespace, valuesFiles, kubeVersion: version.gitVersion, apiVersions })
    const parsed = parseManifest(text, namespace)
    const kinds = new Map()
    for (const item of parsed) {
      const key = `${item.object.apiVersion}/${item.object.kind}`
      if (!kinds.has(key)) kinds.set(key, await kube.resolve(item.object.apiVersion, item.object.kind))
    }
    const checked = checkRendering(parsed, { targetNamespace: namespace, protectedNamespaces,
      resolve: (identity, apiVersion) => kinds.get(`${apiVersion}/${identity.kind}`) ?? null })
    if (checked.problems.length) fail(422, 'CATALOG_CONTRACT_REFUSED', 'The rendering does not satisfy the restricted chart contract or the namespace scope.', checked.problems)
    if (!checked.objects.length) fail(422, 'CATALOG_CONTRACT_REFUSED', 'The chart renders no objects.', ['The chart renders no objects.'])
    const digest = objectSetDigest(checked.objects)
    const files = confirmedChart(meta, checked.objects)
    await writeTree(join(dir, 'confirmed'), files)
    const again = parseManifest(await helm.render(dir, { release, chartDir: join(dir, 'confirmed'), namespace, kubeVersion: version.gitVersion, apiVersions }), namespace)
    if (objectSetDigest(again) !== digest) fail(422, 'CATALOG_CONFIRMATION_MISMATCH', 'The confirmed chart does not reproduce the rendering.')
    const objects = checked.objects.map(item => ({ ...item, ref: objectRef(item, kinds.get(`${item.object.apiVersion}/${item.object.kind}`).resource) }))
    return { meta, version, objects, digest, files, confirmedChartDigest: filesDigest(files), removedTests: checked.removed.length }
  }

  // ---- reads ----------------------------------------------------------------------------------------------------------
  const interrupt = async () => {
    const count = await store.interrupt(running, randomUUID()).catch(() => 0)
    await recoverPreflights().catch(() => {})
    return count
  }
  // A preflight start left without an outcome (lost acknowledgement, failed outcome write, restart) and not running here
  // receives exactly one rejection, attributed like its start. Recovery only records: its plan, if any, was already
  // discarded, nothing is executed, and an outcome that did commit is kept (the write is idempotent per operation).
  async function recoverPreflights() {
    for (const start of await store.orphanedPreflights()) {
      if (running.has(start.operationId)) continue
      const written = await store.event({ operationId: start.operationId, deploymentId: start.deploymentId, tenantId: start.tenantId,
        clusterId: start.clusterId, clusterUid: start.clusterUid, namespace: start.namespace, release: start.release, action: start.action,
        actorId: start.actorId, actorDisplay: start.actorDisplay, serviceAccount: start.serviceAccount, serviceAccountUid: start.serviceAccountUid,
        type: 'preflight_rejected', errorCode: 'INTERRUPTED', correlationId: randomUUID() })
      if (written) log({ event: 'CATALOG_PREFLIGHT_RECOVERED', operationId: start.operationId })
    }
  }

  // ---- preflight ------------------------------------------------------------------------------------------------------
  // M2 §8.4 and §17 S-8: a preflight that names an attributable target (pinned cluster UID, valid namespace) commits
  // `preflight_started` before any state, Git, input, contract or cluster step and ends with `preflight_completed` or
  // `preflight_rejected`. A response is given only when its outcome is recorded (else 503 CATALOG_AUDIT_UNAVAILABLE, and a
  // completed plan is discarded). The outcome write is idempotent per operation, so a rejection after an unclear completion
  // commit never contradicts it, and recovery closes a start whose outcome is missing (v1.2.6 G3). Identity resolution
  // (session, mapping, fence; no cluster request) runs first, so the start names the ServiceAccount and the anchor; its
  // refusal is raised inside the audited part, in the earlier order.
  // Requests without such a target (unknown action, deployment, namespace or cluster) are request validation only.
  async function preflight({ incoming, context, clusterId, namespace, action, sourceId, app: appName, ref, environment, deploymentId, correlationId }) {
    if (!ACTIONS.has(action)) fail(400, 'VALIDATION_FAILED', 'Choose install, upgrade or uninstall.')
    await interrupt()
    let record = null
    if (action !== 'install') {
      record = deploymentId ? await store.get(deploymentId) : null
      if (!record || record.tenantId !== tenantId) fail(404, 'NOT_FOUND', 'Unknown deployment.')
      clusterId = record.clusterId
      namespace = record.namespace
    }
    if (typeof namespace !== 'string' || !NAMESPACE.test(namespace)) fail(400, 'VALIDATION_FAILED', 'Choose a namespace.')
    const clusterUid = record?.clusterUid ?? native.clusterUidOf(clusterId)
    // No pinned cluster UID: nothing to attribute; the resolver's refusal stands as before.
    if (!clusterUid) { await resolvePersonal(clusterId, incoming, context); fail(404, 'CATALOG_NOT_OFFERED', 'Deployments are not offered for this cluster.') }
    const refusedByState = record ? stateRefusal(record.state) : null
    let resolved = null
    let refusal = null
    try { resolved = await resolvePersonal(clusterId, incoming, context) } catch (error) { refusal = error }
    const mapping = resolved?.mapping ?? null
    const op = operation({ deploymentId: record?.id ?? null, clusterId, clusterUid, namespace,
      release: record?.release ?? auditText(appName, 53) ?? 'unknown', action, context, mapping, correlationId })
    const anchorName = mapping ? anchorNameFor(mapping) : null
    // The request as given (names only, bounded); the resolved pins follow in preflight_completed.
    const requested = action === 'uninstall' ? null : { sourceId: auditText(record?.sourceId ?? sourceId, 253), app: auditText(record?.app ?? appName, 253),
      ref: auditText(ref, 253), environment: auditText(environment, 63) }
    running.add(op.operationId)
    try {
      await op.event('preflight_started', { anchorName, inputs: requested, revisionBefore: record?.revision ?? null })
    } catch {
      running.delete(op.operationId)
      log({ event: 'CATALOG_AUDIT_WRITE_FAILED', operationId: op.operationId, type: 'preflight_started' })
      throw auditUnavailable()
    }
    let workspace = null
    let minting = false
    try {
      if (refusedByState) throw refusedByState
      if (refusal) throw refusal
      const { target: t } = resolved
      if (record && record.clusterUid !== t.profile.clusterUid) fail(409, 'CATALOG_RELEASE_FOREIGN', 'The cluster changed identity.')
      const inputs = action === 'uninstall' ? null
        // Input refusals (links, escapes, sizes, digests, refs) keep their code at the HTTP boundary (G3 S6, S23).
        : await loadInputs({ sourceId: record?.sourceId ?? sourceId, appName: record?.app ?? appName, ref, environment: environment ?? undefined })
          .catch(error => { throw mapError(error) })
      if (inputs && inputs.app.spec.install.namespace !== 'selectable' && inputs.app.spec.install.namespace !== namespace) {
        fail(422, 'CATALOG_CONTRACT_REFUSED', `This app installs only into ${inputs.app.spec.install.namespace}.`, [`spec.install.namespace is ${inputs.app.spec.install.namespace}.`])
      }
      const release = record?.release ?? inputs.app.spec.install.releaseName
      op.base.release = release
      const inputsEvent = inputs ? { sourceId: inputs.source.id, app: inputs.app.metadata.name, ref: inputs.ref, commit: inputs.commit, tree: inputs.tree,
        chartDigest: inputs.chartDigest, values: inputs.values.map(value => ({ path: value.path, digest: value.digest })), environment: inputs.environment } : null
      workspace = await helm.workspace()
      minting = true
      const result = await withToken(op, t, mapping, anchorName, READ_BUDGET_SECONDS, async (credential) => {
        const kube = kubeFor(credential, t)
        let rendered = null
        if (inputs) rendered = await render(workspace.dir, kube, { inputs, release, namespace })
        const observed = await observeRelease(workspace.dir, credential, { release, namespace })
        let liveUids = new Map()
        let previousObjects = null
        if (action === 'install') {
          if (await store.live({ tenantId, clusterUid, namespace, release }).then(row => row && row.state !== 'Failed')) {
            fail(409, 'CATALOG_RELEASE_EXISTS', 'The Console already records a deployment of this release.')
          }
          await verifyAbsent(kube, observed, rendered.objects.map(item => item.ref), namespace)
        } else {
          liveUids = await verifyOwned(kube, record, observed, rendered ? rendered.objects.map(item => item.ref) : [])
          previousObjects = observed.objects
        }
        // Advisory server-side dry run of every new object with the personal token (RBAC and admission now).
        if (rendered) {
          const recorded = new Set((record?.objects ?? []).map(item => item.key))
          for (const item of rendered.objects.filter(candidate => !recorded.has(candidate.key))) {
            const object = { ...item.object, metadata: { ...item.object.metadata, namespace } }
            const outcome = await kube.dryRunApply(object, item.ref.resource, 'helm')
            if (outcome.conflict) fail(409, 'CATALOG_RELEASE_EXISTS', 'An object of this release already exists.', [`${item.identity.kind}/${item.identity.name}`])
          }
        }
        return { rendered, observed, liveUids, previousObjects }
      })
      const { rendered, observed, liveUids, previousObjects } = result
      const plan = plans.put({
        preflightOperationId: op.operationId, action, deploymentId: record?.id ?? null, tenantId, clusterId, clusterUid, bindingKey: bindingKey(t),
        namespace, release, actor: { providerId: context.subject.providerId, subjectId: context.subject.subjectId, id: context.subject.id, method: context.subject.method },
        serviceAccount: { ...mapping.serviceAccount }, inputs: inputsEvent, chart: rendered?.meta ?? null,
        confirmedFiles: rendered?.files ?? null, confirmedChartDigest: rendered?.confirmedChartDigest ?? null, objectSetDigest: rendered?.digest ?? null,
        objects: rendered ? rendered.objects.map(item => item.ref) : [],
        observed: observed ? { revision: observed.latest.revision, status: observed.latest.status, digest: observed.digest } : null,
        liveUids: Object.fromEntries(liveUids), previousState: record?.state ?? null,
      })
      try {
        await op.event('preflight_completed', { inputs: inputsEvent, revisionBefore: observed?.latest.revision ?? null,
          observed: { objectSetDigest: rendered?.digest ?? null, confirmedChartDigest: rendered?.confirmedChartDigest ?? null, objects: plan.objects.length } })
      } catch {
        plans.take(plan.id) // an unrecorded preflight never yields a usable plan
        log({ event: 'CATALOG_AUDIT_WRITE_FAILED', operationId: op.operationId, type: 'preflight_completed' })
        throw auditUnavailable()
      }
      return {
        planId: plan.id, expiresAt: new Date(plan.expiresAt).toISOString(), action, release, namespace, clusterId,
        commit: inputs?.commit ?? record?.commit ?? null, tree: inputs?.tree ?? record?.tree ?? null, chartDigest: inputs?.chartDigest ?? record?.chartDigest ?? null,
        chart: rendered?.meta ?? null, environment: inputs?.environment ?? record?.environment ?? null,
        values: inputsEvent?.values ?? record?.valuesDigests ?? [], confirmedChartDigest: rendered?.confirmedChartDigest ?? null,
        objectSetDigest: rendered?.digest ?? null, revision: observed?.latest.revision ?? null,
        kubernetesVersion: rendered?.version.gitVersion ?? null, removedTestHooks: rendered?.removedTests ?? 0,
        preview: action === 'uninstall' ? preview(previousObjects, []) : preview(previousObjects, rendered.objects),
      }
    } catch (error) {
      const mapped = mapError(error)
      try {
        // Refused before the token step: the anchor named by the start was never created; recorded absent (as for
        // anchor-refused) so the reconciler never flags it.
        if (anchorName && !minting) await op.event('anchor_absent', { anchorName, errorCode: 'anchor-not-created' })
        await op.event('preflight_rejected', { errorCode: mapped.code, observed: mapped.details ? { problems: mapped.details.slice(0, 50) } : null })
      } catch {
        log({ event: 'CATALOG_AUDIT_WRITE_FAILED', operationId: op.operationId, type: 'preflight_rejected', code: mapped.code })
        throw auditUnavailable()
      }
      throw mapped
    } finally {
      running.delete(op.operationId)
      await workspace?.dispose().catch(() => {})
    }
  }

  // ---- confirmation -----------------------------------------------------------------------------------------------------
  async function confirm({ incoming, context, planId, typedName, correlationId }) {
    const plan = plans.take(planId)
    if (!plan) fail(409, 'CATALOG_PLAN_STALE', 'This preview expired or was already used. Preview again.')
    if (plan.actor.id !== context.subject.id || plan.actor.method !== context.subject.method || plan.actor.providerId !== context.subject.providerId) {
      fail(409, 'CATALOG_PLAN_STALE', 'This preview belongs to another session. Preview again.')
    }
    if (plan.action !== 'install' && typedName !== plan.release) fail(400, 'VALIDATION_FAILED', 'Type the release name to confirm.')
    await interrupt()
    const operationId = randomUUID()
    const deploymentId = plan.deploymentId ?? randomUUID()
    const mapping = { serviceAccount: plan.serviceAccount }
    const op = operation({ operationId, deploymentId, clusterId: plan.clusterId, clusterUid: plan.clusterUid, namespace: plan.namespace,
      release: plan.release, action: plan.action, context, mapping, correlationId })
    const record = plan.deploymentId ? await store.get(plan.deploymentId) : null
    const previousState = plan.action === 'install' ? ((await store.live({ tenantId, clusterUid: plan.clusterUid, namespace: plan.namespace, release: plan.release }))?.state === 'Failed' ? 'Failed' : 'Uninstalled') : 'Deployed'
    const previous = { state: previousState, revision: record?.revision ?? null, objectSetDigest: record?.objectSetDigest ?? null, objects: record?.objects ?? [] }
    const previousKeys = new Set(previous.objects.map(item => item.key))
    const targetKeys = new Set(plan.objects.map(item => item.key))
    const expected = { action: plan.action, previous,
      target: plan.action === 'uninstall' ? null : { revision: (record?.revision ?? 0) + 1, confirmedChartDigest: plan.confirmedChartDigest,
        objectSetDigest: plan.objectSetDigest, objects: plan.objects },
      create: plan.objects.filter(item => !previousKeys.has(item.key)).map(item => item.identity),
      keep: plan.objects.filter(item => previousKeys.has(item.key)).map(item => item.identity),
      delete: plan.action === 'uninstall' ? previous.objects.map(item => item.identity) : previous.objects.filter(item => !targetKeys.has(item.key)).map(item => item.identity) }
    const anchorName = anchorNameFor(mapping)
    const startEvent = { ...op.base, type: 'operation_started', anchorName, inputs: plan.inputs, expected, revisionBefore: previous.revision }
    running.add(operationId)
    let claimed
    try {
      claimed = plan.action === 'install'
        ? await store.claimInstall({ id: deploymentId, tenantId, clusterId: plan.clusterId, clusterUid: plan.clusterUid, namespace: plan.namespace,
          release: plan.release, sourceId: plan.inputs.sourceId, app: plan.inputs.app, environment: plan.inputs.environment, createdBy: op.base.actorId }, startEvent)
        : await store.claim(plan.deploymentId, plan.action, startEvent)
    } catch (error) {
      running.delete(operationId)
      throw mapError(error)
    }
    if (claimed.conflict) {
      running.delete(operationId)
      if (claimed.conflict === 'exists') fail(409, 'CATALOG_RELEASE_EXISTS', 'The Console already records a deployment of this release.')
      // A refusal before the claim (§11, S10): the current state says why (#374); a stale plan for an ended deployment is
      // not reported as a running operation.
      const current = plan.deploymentId ? await store.get(plan.deploymentId).catch(() => null) : null
      throw (current && stateRefusal(current.state)) ?? new LifecycleError(409, 'CATALOG_OPERATION_IN_PROGRESS', 'Another operation is running for this release.')
    }
    op.deploymentId = claimed.record.id
    let helmStarted = false
    let outcome = null
    const workspace = await helm.workspace()
    try {
      const abort = (code, message, details) => { throw new LifecycleError(409, code, message, details) }
      // Fresh identity: the same personal mapping (ServiceAccount UID), the same cluster and registration fence.
      let resolved
      try { resolved = await resolvePersonal(plan.clusterId, incoming, context) } catch (error) {
        abort('CATALOG_PLAN_STALE', 'Your access changed since the preview. Preview again.', [mapError(error).code])
      }
      const { target: t, mapping: current } = resolved
      if (!sameMapping(current, mapping) || t.profile.clusterUid !== plan.clusterUid || bindingKey(t) !== plan.bindingKey) {
        abort('CATALOG_PLAN_STALE', 'Your access changed since the preview. Preview again.', ['IDENTITY_CHANGED'])
      }
      outcome = await withToken(op, t, current, anchorName, HELM_START_BUDGET_SECONDS, async (credential) => {
        const kube = kubeFor(credential, t)
        // Fresh checks against the plan (§8.5 step 4): any difference aborts before Helm.
        try {
          const observed = await observeRelease(workspace.dir, credential, plan)
          const observedKey = observed ? { revision: observed.latest.revision, status: observed.latest.status, digest: observed.digest } : null
          if (JSON.stringify(observedKey) !== JSON.stringify(plan.observed)) abort('CATALOG_PLAN_STALE', 'The release changed since the preview. Preview again.', ['RELEASE_CHANGED'])
          if (plan.action === 'install') await verifyAbsent(kube, observed, plan.objects, plan.namespace)
          else {
            const uids = await verifyOwned(kube, record, observed, plan.objects)
            if (JSON.stringify(Object.fromEntries(uids)) !== JSON.stringify(plan.liveUids)) abort('CATALOG_PLAN_STALE', 'Objects changed since the preview. Preview again.', ['UID_CHANGED'])
          }
        } catch (error) {
          if (error instanceof LifecycleError && error.status === 409) throw new LifecycleError(409, error.code === 'CATALOG_PLAN_STALE' ? error.code : 'CATALOG_PLAN_STALE',
            'The release or its objects changed since the preview. Preview again.', [error.code, ...(error.details ?? [])])
          throw error
        }
        // Final-write guard: Helm receives exactly the confirmed bytes, re-read from disk and compared by digest.
        const chartDir = join(workspace.dir, 'confirmed')
        if (plan.action !== 'uninstall') {
          await writeTree(chartDir, plan.confirmedFiles)
          const onDisk = await readTree(chartDir, Object.keys(plan.confirmedFiles))
          if (filesDigest(onDisk) !== plan.confirmedChartDigest) abort('CATALOG_PLAN_STALE', 'The confirmed chart could not be reproduced.', ['FINAL_WRITE_GUARD'])
        }
        if (credential.expiresAt - now() < HELM_START_BUDGET_SECONDS * 1000) {
          throw new OperationTokenRefused('insufficient-lifetime')
        }
        let helmError = null
        try {
          await helm.execute(workspace.dir, { action: plan.action, release: plan.release, chartDir, namespace: plan.namespace,
            deploymentId: op.deploymentId, credential, onStart: () => { helmStarted = true } })
        } catch (error) {
          if (!helmStarted) throw error
          helmError = error
        }
        // Post-verification with the same token, at most 30 s and within its lifetime.
        let observation
        try {
          const verify = kubeFor(credential, t, now() + VERIFY_MS)
          const after = await observeRelease(workspace.dir, credential, plan)
          const refs = [...previous.objects, ...plan.objects]
          observation = { release: after, live: await liveObjects(verify, refs, plan.namespace) }
        } catch {
          return { state: 'NeedsAttention', outcome: 'needs_attention', code: helmError?.code ?? 'VERIFICATION_INCOMPLETE', helmError }
        }
        const result = classify(expected, observation, plan)
        const killed = helmError?.killed === true
        if (killed || result.state === 'NeedsAttention') {
          return { state: 'NeedsAttention', outcome: 'needs_attention', code: killed ? 'HELM_DEADLINE' : result.reason, helmError, observation, result }
        }
        if (!helmError && result.match === 'target') return { state: 'Deployed', outcome: 'succeeded', result, observation }
        if (!helmError && plan.action === 'uninstall') return { state: 'Uninstalled', outcome: 'succeeded', result, observation }
        if (helmError && result.match === 'previous') return { state: 'Deployed', outcome: 'failed_restored', code: helmError.code, result, observation, helmError }
        if (helmError && result.match === 'none') return { state: plan.action === 'uninstall' ? 'Uninstalled' : 'Failed', outcome: 'failed', code: helmError.code, result, observation, helmError }
        return { state: 'NeedsAttention', outcome: 'needs_attention', code: helmError?.code ?? 'UNEXPECTED_STATE', result, observation, helmError }
      })
    } catch (error) {
      const mapped = mapError(error)
      // Before Helm started: an abort; the record returns to its previous state.
      if (!helmStarted) {
        await store.finish(op.deploymentId, operationId, { state: previousState }, { ...op.base, type: 'operation_outcome', outcome: 'aborted',
          errorCode: mapped.code, revisionBefore: previous.revision, ...(op.token ? { tokenJti: op.token.jti, requestedSeconds: op.token.requestedSeconds, actualSeconds: op.token.actualSeconds } : {}) })
          .catch(() => log({ event: 'CATALOG_OUTCOME_UNRECORDED', operationId }))
        running.delete(operationId)
        await workspace.dispose().catch(() => {})
        throw mapped
      }
      outcome = { state: 'NeedsAttention', outcome: 'needs_attention', code: mapped.code }
    }
    try {
      const { state, result, observation } = outcome
      const fields = state === 'Deployed' && result?.match === 'target' ? { commit: plan.inputs.commit, tree: plan.inputs.tree, chartDigest: plan.inputs.chartDigest,
        valuesDigests: plan.inputs.values, environment: plan.inputs.environment, sourceId: plan.inputs.sourceId, app: plan.inputs.app,
        confirmedChartDigest: plan.confirmedChartDigest, objectSetDigest: plan.objectSetDigest, revision: result.revision, objects: result.objects }
        : state === 'Deployed' && result?.match === 'previous' ? { revision: result.revision }
          : state === 'Uninstalled' || state === 'Failed' ? { revision: null, objects: [] } : {}
      const finished = await store.finish(op.deploymentId, operationId, { state, fields }, { ...op.base, type: 'operation_outcome', outcome: outcome.outcome,
        errorCode: outcome.code ?? null, revisionBefore: previous.revision, revisionAfter: observation?.release?.latest.revision ?? null,
        observed: observation ? { status: observation.release?.latest.status ?? 'absent', objectSetDigest: observation.release?.digest ?? null,
          remaining: result?.remaining ?? [] } : null,
        ...(op.token ? { tokenJti: op.token.jti, requestedSeconds: op.token.requestedSeconds, actualSeconds: op.token.actualSeconds } : {}) })
      if (!finished) log({ event: 'CATALOG_CLAIM_LOST', operationId })
      return { deploymentId: op.deploymentId, operationId, state, outcome: outcome.outcome, code: outcome.code ?? null,
        revision: observation?.release?.latest.revision ?? null, remaining: result?.remaining ?? [] }
    } catch {
      // The outcome could not be written (for example the database is unavailable): the record stays claimed and becomes
      // NeedsAttention on the next read, from database facts only.
      throw new LifecycleError(503, 'CATALOG_OUTCOME_UNRECORDED', 'The operation ran but its outcome could not be recorded. Re-check the deployment.')
    } finally {
      running.delete(operationId)
      await workspace.dispose().catch(() => {})
    }
  }

  // ---- re-check --------------------------------------------------------------------------------------------------------
  async function recheck({ incoming, context, deploymentId, correlationId }) {
    await interrupt()
    const record = await store.get(deploymentId)
    if (!record || record.tenantId !== tenantId) fail(404, 'NOT_FOUND', 'Unknown deployment.')
    if (record.state !== 'NeedsAttention') fail(409, 'CATALOG_RECHECK_NOT_NEEDED', 'This deployment does not need a re-check.')
    const started = (await store.history(record.id)).filter(event => event.type === 'operation_started').at(-1)
    if (!started?.expected) fail(409, 'CATALOG_RECHECK_UNAVAILABLE', 'No recorded operation to compare with.')
    const { target: t, mapping } = await resolvePersonal(record.clusterId, incoming, context)
    if (t.profile.clusterUid !== record.clusterUid) fail(409, 'CATALOG_RELEASE_FOREIGN', 'The cluster changed identity.')
    const op = operation({ deploymentId: record.id, clusterId: record.clusterId, clusterUid: record.clusterUid, namespace: record.namespace,
      release: record.release, action: 'recheck', context, mapping, correlationId })
    const anchorName = anchorNameFor(mapping)
    await op.event('recheck', { anchorName, revisionBefore: record.revision })
    running.add(op.operationId)
    const workspace = await helm.workspace()
    try {
      const expected = started.expected
      const decided = await withToken(op, t, mapping, anchorName, READ_BUDGET_SECONDS, async (credential) => {
        const kube = kubeFor(credential, t)
        const after = await observeRelease(workspace.dir, credential, record)
        const refs = [...(expected.previous?.objects ?? []), ...(expected.target?.objects ?? [])]
        const observation = { release: after, live: await liveObjects(kube, refs, record.namespace) }
        return { result: classify(expected, observation, record), observation }
      })
      const { result, observation } = decided
      const inputs = started.inputs
      const fields = result.match === 'target' ? { commit: inputs.commit, tree: inputs.tree, chartDigest: inputs.chartDigest, valuesDigests: inputs.values,
        environment: inputs.environment, sourceId: inputs.sourceId, app: inputs.app, confirmedChartDigest: expected.target.confirmedChartDigest,
        objectSetDigest: expected.target.objectSetDigest, revision: result.revision, objects: result.objects }
        : result.match === 'previous' ? { revision: result.revision, objectSetDigest: expected.previous.objectSetDigest, objects: expected.previous.objects }
          : result.match === 'none' ? { revision: null, objects: [] } : {}
      const event = { ...op.base, type: 'recheck', outcome: result.state === 'NeedsAttention' ? 'needs_attention' : result.match === 'previous' ? 'failed_restored' : 'succeeded',
        errorCode: result.reason ?? null, revisionBefore: record.revision, revisionAfter: observation.release?.latest.revision ?? null,
        observed: { status: observation.release?.latest.status ?? 'absent', objectSetDigest: observation.release?.digest ?? null, remaining: result.remaining },
        tokenJti: op.token?.jti, requestedSeconds: op.token?.requestedSeconds, actualSeconds: op.token?.actualSeconds }
      const resolved = result.state === 'NeedsAttention' ? (await store.event({ ...event, deploymentId: record.id }), false)
        : await store.resolve(record.id, { state: result.state, fields }, event)
      return { deploymentId: record.id, state: resolved ? result.state : 'NeedsAttention', match: result.match, reason: result.reason ?? null, remaining: result.remaining }
    } catch (error) {
      const mapped = mapError(error)
      await op.event('recheck', { outcome: 'needs_attention', errorCode: mapped.code }).catch(() => {})
      throw mapped
    } finally {
      running.delete(op.operationId)
      await workspace.dispose().catch(() => {})
    }
  }

  // ---- anchor cleanup after restarts and failed deletes -----------------------------------------------------------------
  async function reconcileAnchors() {
    let open
    try { open = await store.openAnchors() } catch { return }
    for (const entry of open) {
      if (running.has(entry.operationId) || entry.terminal) continue
      const event = (type, extra) => store.event({ operationId: entry.operationId, deploymentId: entry.deploymentId, tenantId, clusterId: entry.clusterId,
        clusterUid: entry.clusterUid, namespace: entry.namespace, release: entry.release, action: entry.action, actorId: 'console', actorDisplay: 'Console',
        type, anchorName: entry.anchorName, correlationId: randomUUID(), ...extra })
      try {
        if (!entry.anchorUid) { await event('cleanup_required', { errorCode: 'anchor-unknown' }); continue }
        const result = await native.deleteAnchor(entry.clusterId, entry.anchorName, entry.anchorUid)
        if (result === 'absent') {
          await event('anchor_deleted', { anchorUid: entry.anchorUid })
          await event('anchor_absent', { anchorUid: entry.anchorUid })
        } else if (result === 'conflict') await event('cleanup_required', { anchorUid: entry.anchorUid, errorCode: 'uid-mismatch' })
      } catch { /* retried on the next pass */ }
    }
  }

  // ---- authorized reads (§10): never touch the cluster ----------------------------------------------------------------
  // `scope` answers whether the reader may see a cluster and namespace (R1 list on apps/deployments, or inventory.all);
  // `superAdmin` sees every rejected preflight, others only their own.
  const historyView = (event) => ({ operationId: event.operationId, type: event.type, action: event.action, actor: event.actorDisplay,
    commit: event.inputs?.commit ?? null, chartDigest: event.inputs?.chartDigest ?? null, environment: event.inputs?.environment ?? null,
    ref: event.inputs?.ref ?? null, outcome: event.outcome, code: event.errorCode, revisionBefore: event.revisionBefore, revisionAfter: event.revisionAfter,
    observedStatus: event.observed?.status ?? null, remaining: event.observed?.remaining ?? [], problems: event.observed?.problems ?? [],
    requestedSeconds: event.requestedSeconds, actualSeconds: event.actualSeconds, at: event.occurredAt })
  const recordView = (record) => ({ id: record.id, clusterId: record.clusterId, namespace: record.namespace, release: record.release,
    sourceId: record.sourceId, app: record.app, environment: record.environment, commit: record.commit, tree: record.tree, chartDigest: record.chartDigest,
    values: record.valuesDigests, confirmedChartDigest: record.confirmedChartDigest, objectSetDigest: record.objectSetDigest, revision: record.revision,
    objects: record.objects.map(item => ({ identity: item.identity, uid: item.uid })), state: record.state, createdAt: record.createdAt, changedAt: record.changedAt })
  async function list({ scope }) {
    await interrupt()
    return (await store.list(tenantId)).filter(record => scope(record.clusterId, record.namespace)).map(recordView)
  }
  async function history({ scope, deploymentId }) {
    await interrupt()
    const record = await store.get(deploymentId)
    if (!record || record.tenantId !== tenantId || !scope(record.clusterId, record.namespace)) fail(404, 'NOT_FOUND', 'Unknown deployment.')
    const all = await store.history(record.id)
    // A rejected preflight, its start and anchor events included, is shown to the actor and Super Admins only (§10).
    const rejectedOperations = new Set(all.filter(event => event.type === 'preflight_rejected').map(event => event.operationId))
    const events = all.filter(event => !rejectedOperations.has(event.operationId))
    return { deployment: recordView(record), events: events.map(historyView) }
  }
  async function rejected({ context, superAdmin }) {
    return (await store.rejected(tenantId, superAdmin ? null : actorOf(context).actorId)).map(event => ({ ...historyView(event),
      clusterId: event.clusterId, namespace: event.namespace, release: event.release }))
  }

  return { preflight, confirm, recheck, reconcileAnchors, interrupt, list, history, rejected, running }
}
