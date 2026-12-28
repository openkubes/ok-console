// Test kit for App Catalog M2: a fake cluster (objects, Helm releases, RBAC by namespace), a fake Helm that installs the
// confirmed chart into it, a fake personal-token Kubernetes client, fake native access (anchors and tokens) and a Git
// snapshot of a podinfo-like app. Simulated: no process, network or Kubernetes is involved.
import { createHash, randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { mkdtemp, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import yaml from 'js-yaml'
import { HelmError } from './helm.mjs'
import { KubeError, HELM_OWNER_LABEL, HELM_RELEASE_NAME, HELM_RELEASE_NAMESPACE } from './kube.mjs'
import { parseManifest } from './manifest.mjs'
import { OperationTokenRefused } from '../../nativeAccess/service.mjs'
import { GitError } from '../../gitConnector/connector.mjs'

type Obj = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
export const CLUSTER_ID = 'cluster-local'
export const CLUSTER_UID = 'uid-cluster-1'
const RESOURCES: Record<string, { resource: string, namespaced: boolean }> = {
  'v1/ConfigMap': { resource: 'configmaps', namespaced: true }, 'v1/Service': { resource: 'services', namespaced: true },
  'v1/Secret': { resource: 'secrets', namespaced: true }, 'v1/ServiceAccount': { resource: 'serviceaccounts', namespaced: true },
  'apps/v1/Deployment': { resource: 'deployments', namespaced: true },
}
const keyOf = (apiVersion: string, kind: string, namespace: string, name: string) => `${apiVersion.includes('/') ? apiVersion.split('/')[0] : ''}/${kind}/${namespace}/${name}`

function merge(base: unknown, patch: unknown): unknown {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return structuredClone(patch)
  const out: Obj = base && typeof base === 'object' && !Array.isArray(base) ? structuredClone(base) : {}
  for (const [key, value] of Object.entries(patch)) out[key] = merge(out[key], value)
  return out
}

export function fakeCluster() {
  const objects = new Map<string, Obj>()
  type Revision = { revision: number, status: string, manifest: string, chart: string }
  const releases = new Map<string, Revision[]>()
  const cluster = {
    objects, releases, forbidden: new Set<string>(), version: 'v1.35.0',
    failNext: null as null | 'rollback-ok' | 'rollback-fails' | 'kill' | 'uninstall-blocked',
    helmCalls: [] as { action: string, env?: Obj }[],
    put(object: Obj, namespace: string, owner?: { release: string }) {
      const key = keyOf(object.apiVersion, object.kind, object.metadata.namespace ?? namespace, object.metadata.name)
      const current = objects.get(key)
      const next = merge(current ?? {}, object)
      next.metadata.namespace = object.metadata.namespace ?? namespace
      next.metadata.uid = current?.metadata.uid ?? randomUUID()
      if (owner) {
        next.metadata.labels = { ...(next.metadata.labels ?? {}), [HELM_OWNER_LABEL]: 'Helm' }
        next.metadata.annotations = { ...(next.metadata.annotations ?? {}), [HELM_RELEASE_NAME]: owner.release, [HELM_RELEASE_NAMESPACE]: namespace }
        next.metadata.managedFields = [{ manager: 'helm', operation: 'Apply' }]
      }
      objects.set(key, next)
      return next
    },
    find(kind: string, namespace: string, name: string) { return [...objects.values()].find(o => o.kind === kind && o.metadata.namespace === namespace && o.metadata.name === name) },
    remove(kind: string, namespace: string, name: string) { for (const [key, o] of objects) if (o.kind === kind && o.metadata.namespace === namespace && o.metadata.name === name) objects.delete(key) },
    // Installs a release outside the Console (the CLI case of S15/S16).
    cliRelease(release: string, namespace: string, manifest: string) {
      const history = releases.get(`${namespace}/${release}`) ?? []
      for (const rev of history) rev.status = 'superseded'
      history.push({ revision: history.length + 1, status: 'deployed', manifest, chart: 'cli' })
      releases.set(`${namespace}/${release}`, history)
      for (const item of parseManifest(manifest, namespace)) cluster.put(item.object, namespace, { release })
    },
  }
  return cluster
}
export type FakeCluster = ReturnType<typeof fakeCluster>

const guard = (cluster: FakeCluster, namespace: string, Err: 'helm' | 'kube') => {
  if (cluster.forbidden.has(namespace)) throw Err === 'helm' ? new HelmError('FORBIDDEN', 'forbidden') : new KubeError('FORBIDDEN', 403)
}

async function filesUnder(root: string) {
  const out: Record<string, string> = {}
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else out[relative(root, path)] = await readFile(path, 'utf8')
    }
  }
  await walk(root)
  return out
}

export function fakeHelm(cluster: FakeCluster) {
  let base: string
  const helm = {
    started: 0,
    async workspace() {
      base ??= await mkdtemp(join(tmpdir(), 'catalog-helm-'))
      const dir = join(base, randomUUID())
      await mkdir(dir, { recursive: true })
      return { dir, dispose: () => rm(dir, { recursive: true, force: true }) }
    },
    // Confirmed chart: returns manifest.yaml. Otherwise concatenates templates with {{ .Values.x }} from the values files.
    async render(_dir: string, { chartDir, valuesFiles = [] }: Obj) {
      const files = await filesUnder(chartDir)
      if (files['templates/manifest.yaml']?.includes('.Files.Get')) return files['manifest.yaml']
      const values: Obj = {}
      for (const file of valuesFiles) Object.assign(values, yaml.load(await readFile(file, 'utf8')) ?? {})
      return Object.keys(files).filter(path => path.startsWith('templates/') && path.endsWith('.yaml')).sort()
        .map(path => `---\n# Source: podinfo/${path}\n${files[path].replace(/\{\{\s*\.Values\.(\w+)\s*\}\}/g, (_m, key) => String(values[key] ?? ''))}`)
        .join('\n')
    },
    async execute(_dir: string, { action, release, chartDir, namespace, credential, onStart }: Obj) {
      cluster.helmCalls.push({ action, env: { token: credential.token } })
      guard(cluster, namespace, 'helm')
      onStart?.()
      helm.started += 1
      const key = `${namespace}/${release}`
      const history = cluster.releases.get(key) ?? []
      const latest = history.at(-1)
      const apply = (manifest: string, status: string) => {
        const next = parseManifest(manifest, namespace)
        const previous = latest ? parseManifest(latest.manifest, namespace) : []
        for (const item of next) cluster.put(item.object, namespace, { release })
        for (const item of previous) if (!next.some(n => n.key === item.key)) cluster.remove(item.object.kind, namespace, item.object.metadata.name)
        for (const rev of history) if (rev.status === 'deployed') rev.status = 'superseded'
        history.push({ revision: history.length + 1, status, manifest, chart: 'confirmed' })
        cluster.releases.set(key, history)
      }
      const failure = cluster.failNext
      cluster.failNext = null
      if (action === 'uninstall') {
        if (failure === 'uninstall-blocked') {
          const items = parseManifest(latest!.manifest, namespace)
          for (const item of items.slice(1)) cluster.remove(item.object.kind, namespace, item.object.metadata.name)
          latest!.status = 'uninstalling'
          throw new HelmError('ADMISSION_DENIED', 'denied')
        }
        for (const item of parseManifest(latest!.manifest, namespace)) cluster.remove(item.object.kind, namespace, item.object.metadata.name)
        cluster.releases.delete(key)
        return ''
      }
      const manifest = (await filesUnder(chartDir))['manifest.yaml']
      if (failure === 'kill') { apply(manifest, 'pending-upgrade'); throw new HelmError('HELM_DEADLINE', 'killed', { killed: true }) }
      if (failure === 'rollback-ok' || failure === 'rollback-fails') {
        const restored = latest!.manifest
        apply(manifest, 'failed')
        if (failure === 'rollback-fails') throw new HelmError('ROLLBACK_FAILED', 'rollback failed')
        // Helm's rollback: a new revision with the previous content.
        for (const item of parseManifest(restored, namespace)) cluster.put(item.object, namespace, { release })
        for (const item of parseManifest(manifest, namespace)) if (!parseManifest(restored, namespace).some(r => r.key === item.key)) cluster.remove(item.object.kind, namespace, item.object.metadata.name)
        history.push({ revision: history.length + 1, status: 'deployed', manifest: restored, chart: 'confirmed' })
        throw new HelmError('HELM_TIMEOUT', 'timed out')
      }
      if (action === 'install' && latest) throw new HelmError('ALREADY_EXISTS', 'exists')
      apply(manifest, 'deployed')
      return ''
    },
    async history(_dir: string, { release, namespace }: Obj) {
      guard(cluster, namespace, 'helm')
      const history = cluster.releases.get(`${namespace}/${release}`)
      return history?.length ? history.map(rev => ({ revision: rev.revision, status: rev.status, chart: rev.chart, appVersion: '', updated: '' })) : null
    },
    async manifest(_dir: string, { release, namespace, revision }: Obj) {
      guard(cluster, namespace, 'helm')
      return cluster.releases.get(`${namespace}/${release}`)!.find(rev => rev.revision === revision)!.manifest
    },
    async hooks(_dir: string, { namespace }: Obj) { guard(cluster, namespace, 'helm'); return '' },
  }
  return helm
}

export const fakeKubeClient = (cluster: FakeCluster) => ({ token }: Obj) => ({
  async version() { const [, minor] = cluster.version.split('.'); return { major: 1, minor: Number(minor), patch: 0, gitVersion: cluster.version } },
  async apiVersions() { return ['apps/v1', 'v1'] },
  async resolve(apiVersion: string, kind: string) { return RESOURCES[`${apiVersion}/${kind}`] ?? null },
  async get(apiVersion: string, _resource: string, namespace: string, name: string) {
    void token
    guard(cluster, namespace, 'kube')
    const found = [...cluster.objects.values()].find(o => o.apiVersion === apiVersion && o.metadata.namespace === namespace && o.metadata.name === name)
    return found ? structuredClone(found) : null
  },
  async dryRunApply(object: Obj) {
    guard(cluster, object.metadata.namespace, 'kube')
    const live = [...cluster.objects.values()].find(o => o.kind === object.kind && o.metadata.namespace === object.metadata.namespace && o.metadata.name === object.metadata.name)
    if (live?.metadata.annotations?.['test/conflict']) return { conflict: true }
    return { result: merge(live ?? {}, object) }
  },
})

export function fakeNative({ mappings }: { mappings: Record<string, string | 'ambiguous'> }) {
  const anchors = new Map<string, string>()
  const log: string[] = []
  const behaviour = { mint: null as null | string, deleteResult: null as null | string, lifetimeSeconds: 600 }
  const native = {
    anchors, log, behaviour,
    clusterUidOf: (clusterId: string) => (clusterId === CLUSTER_ID ? CLUSTER_UID : null),
    apiTarget: () => ({ apiOrigin: 'https://api.test', apiCa: 'CA' }),
    async resolve(clusterId: string, _incoming: unknown, context: Obj) {
      if (clusterId !== CLUSTER_ID) return { refused: 'not-offered' }
      const sa = mappings[context.subject.id]
      if (!sa) return { refused: 'no-mapping' }
      if (sa === 'ambiguous') return { refused: 'ambiguous' }
      return { target: { profile: { apiServer: 'https://api.test', clusterUid: CLUSTER_UID }, native: { clusterId }, binding: { kind: 'Local', clusterUid: CLUSTER_UID } },
        mapping: { serviceAccount: { name: sa, uid: `uid-${sa}` } } }
    },
    async mint(_t: unknown, mapping: Obj, { anchorName, onAnchor }: Obj) {
      if (behaviour.mint === 'anchor-unknown' || behaviour.mint === 'anchor-refused') throw new OperationTokenRefused(behaviour.mint)
      const uid = randomUUID()
      anchors.set(anchorName, uid)
      log.push(`create ${anchorName}`)
      await onAnchor(uid)
      if (behaviour.mint) throw new OperationTokenRefused(behaviour.mint)
      return { token: `token-${mapping.serviceAccount.name}-${randomUUID()}`, anchorUid: uid, jti: randomUUID(), requestedSeconds: 600,
        actualSeconds: behaviour.lifetimeSeconds, expiresAt: Date.now() + behaviour.lifetimeSeconds * 1000 }
    },
    async deleteAnchor(_clusterId: string, name: string, uid: string) {
      log.push(`delete ${name}`)
      if (behaviour.deleteResult) return behaviour.deleteResult
      if (anchors.get(name) !== uid) return anchors.has(name) ? 'conflict' : 'absent'
      anchors.delete(name)
      return 'absent'
    },
  }
  return native
}

// A Git snapshot of an app at one commit (the M1 snapshot interface plus tree ids).
export function snapshotOf(commit: string, files: Record<string, string>, skipped: string[] = []) {
  const dirs = new Set<string>([''])
  for (const path of Object.keys(files)) { const parts = path.split('/'); for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/')) }
  const treeId = (dir: string) => createHash('sha1').update(`${commit}:${dir}:${Object.keys(files).filter(p => p.startsWith(`${dir}/`)).map(p => `${p}=${files[p]}`).join(';')}`).digest('hex')
  return { commit, skipped, paths: () => Object.keys(files), has: (path: string) => path in files,
    read: (path: string) => (path in files ? Buffer.from(files[path]) : null), digest: (path: string) => (path in files ? 'x' : null),
    tree: (path: string) => (dirs.has(path) ? treeId(path) : null), bytes: 0 }
}

export const APP_YAML = `apiVersion: catalog.openkubes.io/v0alpha1
kind: App
metadata:
  name: podinfo
  title: podinfo
spec:
  chart:
    local:
      path: chart
  values: [values.yaml]
  environments:
    dev: [values-dev.yaml]
    prod: [values-prod.yaml]
  install:
    releaseName: podinfo
    namespace: selectable
    scope: Namespaced
`
export const podinfoFiles = (version: 'v1' | 'v2', extra: Record<string, string> = {}) => ({
  'apps/podinfo/openkubes-app.yaml': APP_YAML,
  'apps/podinfo/values.yaml': `image: podinfo@sha256:${version === 'v1' ? 'a'.repeat(64) : 'b'.repeat(64)}\n`,
  'apps/podinfo/values-dev.yaml': 'replicas: 1\n',
  'apps/podinfo/values-prod.yaml': 'replicas: 2\n',
  'apps/podinfo/chart/Chart.yaml': `apiVersion: v2\nname: podinfo\nversion: ${version === 'v1' ? '1.0.0' : '2.0.0'}\n`,
  'apps/podinfo/chart/templates/deployment.yaml': 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: podinfo\nspec:\n  replicas: {{ .Values.replicas }}\n  template:\n    spec:\n      containers:\n      - name: app\n        image: {{ .Values.image }}\n',
  'apps/podinfo/chart/templates/service.yaml': 'apiVersion: v1\nkind: Service\nmetadata:\n  name: podinfo\nspec:\n  ports:\n  - port: 9898\n',
  'apps/podinfo/chart/templates/config.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: podinfo-config\ndata:\n  greeting: "literal {{ \'{{\' }} braces"\n  port: "9898"\n',
  ...(version === 'v2' ? { 'apps/podinfo/chart/templates/extra.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: podinfo-extra\ndata:\n  added: "v2"\n' } : {}),
  ...extra,
})

export function fakeGit(commits: Record<string, Record<string, string>>, tags: Record<string, string>) {
  const source = { id: '00000000-0000-4000-8000-000000000001', name: 'fixture', url: 'https://git.test/catalog.git', defaultRef: 'v1', revision: 'r' }
  return {
    tags, source,
    sources: { get: async (id: string) => (id === source.id ? source : null) },
    connector: {
      refs: async () => ({ head: tags.v1, tags: Object.entries(tags).map(([name, commit]) => ({ name, commit })), branches: [] }),
      resolve: async (_s: unknown, ref: string) => { if (!tags[ref]) throw new GitError('REF_NOT_FOUND', `No tag or branch named "${ref}".`); return { commit: tags[ref], kind: 'tag' } },
      snapshot: async (_s: unknown, commit: string) => snapshotOf(commit, commits[commit]),
    },
  }
}

export const contextOf = (id: string, display = id) => ({ sessionId: `sha256:${'a'.repeat(43)}`, permissions: ['platform.read'],
  scope: { environmentId: 'env', tenantIds: ['tenant'] }, subject: { id, providerId: 'installation-local', subjectId: id, displayName: display, method: 'Local' } })
