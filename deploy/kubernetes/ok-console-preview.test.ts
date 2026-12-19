// @vitest-environment node

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { beforeAll, expect, it, vi } from 'vitest'
import { createSessionRuntime } from '../../bff/security/runtime.mjs'
import { createObservedStateSource } from '../../bff/source.mjs'

const namespace = 'ok-console-preview'
const producer = 'observed-state-producer'
const clusterRbac = 'ok-console-preview-observed-state-producer'
const host = 'console-preview.ok-shared.internal'
const sourceUrl = 'https://observed-state-producer.ok-console-preview.svc:8443/api/console-observed-state/v0alpha2'
const identity = 'spiffe://openkubes.io/ns/ok-console-preview/sa/ok-console'
const overlay = fileURLToPath(new URL('./overlays/ok-console-preview/', import.meta.url))

type EnvField = { name: string; value: string }
type Container = {
  name: string
  image: string
  securityContext?: unknown
  resources?: { requests?: { cpu?: string; memory?: string }; limits?: { cpu?: string; memory?: string } }
  env?: EnvField[]
  envFrom?: unknown[]
  volumeMounts?: { name: string; mountPath: string; readOnly?: boolean; subPath?: string; subPathExpr?: string }[]
}
type FileItem = { key: string; path: string }
type Projection = { name: string; items?: FileItem[] }
type Volume = {
  name: string
  secret?: { secretName: string; items?: FileItem[] }
  configMap?: Projection
  projected?: { sources: { secret?: Projection; configMap?: Projection; serviceAccountToken?: unknown }[] }
}
type Pod = {
  securityContext?: unknown
  containers: Container[]
  initContainers?: Container[]
  ephemeralContainers?: Container[]
  serviceAccountName?: string
  automountServiceAccountToken?: boolean
  volumes?: Volume[]
}
type Resource = {
  kind: string
  apiVersion?: string
  metadata: { name: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string> }
  spec?: Partial<Pod> & {
    template?: { spec: Pod }
    jobTemplate?: { spec: { template: { spec: Pod } } }
    instances?: number
    enablePDB?: boolean
    imageName?: string
    secretTemplate?: { labels: Record<string, string> }
    issuerRef?: unknown
    secretName?: string
    uris?: string[]
    dnsNames?: string[]
    tls?: { secretName: string }[]
  }
  specs?: unknown
  rules?: unknown
  subjects?: unknown
  roleRef?: unknown
  aggregationRule?: unknown
  automountServiceAccountToken?: boolean
  data?: Record<string, string>
}

const consoleImage = 'ghcr.io/openkubes/ok-console@sha256:5309e1e945056a3c399960f558c488d4bfcdb89276c673902707617307419e3a'
const producerImage = 'ghcr.io/openkubes/observed-state-producer@sha256:de83ba15a614bc9c6fd4a9046d4855450e4bef90c0e0a6851f841cf4fadf0c0c'
const postgresImage = 'ghcr.io/cloudnative-pg/postgresql:16.10-system-trixie@sha256:26e146bc71ebfc2a3937f729a15161a7fb6cd7c8a0b0007ad60cb53d2371b3fc'
const previewLabels = { 'app.kubernetes.io/part-of': namespace, 'openkubes.io/environment': 'dev-preview' }
const find = (resources: Resource[], kind: string, name: string) =>
  resources.find(resource => resource.kind === kind && resource.metadata.name === name)!
const deployment = (resources: Resource[], name: string) => find(resources, 'Deployment', name).spec!.template!.spec
const consoleContainer = (resources: Resource[]) => deployment(resources, 'ok-console').containers[0]
const producerContainer = (resources: Resource[]) => deployment(resources, producer).containers[0]
const pods = (resources: Resource[]) => resources.flatMap(resource => {
  const pod = resource.kind === 'Pod' ? (resource.spec as Pod | undefined) : resource.spec?.template?.spec
    ?? resource.spec?.jobTemplate?.spec.template.spec
  // CNPG generates its database pods from the separately checked Cluster spec.
  return pod ? [pod] : []
})
const podContainers = (pod: Pod) => [...pod.containers, ...(pod.initContainers ?? []), ...(pod.ephemeralContainers ?? [])]
const containers = (resources: Resource[]) => pods(resources).flatMap(podContainers)
const environment = (container: Container) => Object.fromEntries((container.env ?? []).map(({ name, value }) => [name, value]))

// Kustomize can normalize duplicate mapping keys before emitting YAML. Check the
// input documents as well as the render so a shadowed value fails verification.
const canonicalYaml = (input: string) => execFileSync('python3', ['-c', `
import json, sys, yaml
class UniqueLoader(yaml.SafeLoader):
    def construct_mapping(self, node, deep=False):
        keys = set()
        for key_node, _ in node.value:
            key = self.construct_object(key_node)
            if key in keys:
                sys.exit(f"duplicate YAML field: {key}")
            keys.add(key)
        return super().construct_mapping(node, deep)
json.dump(list(yaml.load_all(sys.stdin, Loader=UniqueLoader)), sys.stdout, sort_keys=True, indent=2)
`], { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
const parseYaml = (input: string) => JSON.parse(canonicalYaml(input))

let rendered: Resource[]
let rawRender: string
let canonicalRender: string
const goldenPath = fileURLToPath(new URL('./fixtures/ok-console-preview/render.golden.yaml', import.meta.url))
beforeAll(() => {
  rawRender = execFileSync('kubectl', ['kustomize', overlay], { encoding: 'utf8' })
  canonicalRender = canonicalYaml(rawRender)
  rendered = JSON.parse(canonicalRender)
  console.info('Preview render (kind / namespace / name)\n' + rendered.map(({ kind, metadata }) =>
    `${kind} / ${metadata.namespace ?? '(cluster)'} / ${metadata.name}`).join('\n'))
})

it('preview render matches the reviewed golden objects', () => {
  const golden = readFileSync(goldenPath)
  const checksum = readFileSync(goldenPath.replace(/\.yaml$/, '.sha256'), 'utf8')
  const expectedChecksum = createHash('sha256').update(golden).digest('hex') + '  render.golden.yaml\n'
  const canonicalGolden = canonicalYaml(golden.toString('utf8'))
  if (canonicalRender !== canonicalGolden || checksum !== expectedChecksum) {
    const version = spawnSync('kubectl', ['version', '--client'], { encoding: 'utf8' })
    console.error('kubectl version --client\n' + (version.stdout || version.stderr || version.error?.message))
  }
  expect(checksum, 'reviewed golden YAML checksum').toBe(expectedChecksum)
  expect(canonicalRender, 'preview render changed: review the object diff and update the golden deliberately')
    .toBe(canonicalGolden)
})

const add = (kind: string, objectNamespace?: string) => (resources: Resource[]) => {
  resources.push({ kind, metadata: { name: 'invalid-test-object', namespace: objectNamespace } })
}
const setEnv = (name: string, value: string, getContainer = consoleContainer) => (resources: Resource[]) => {
  const fields = getContainer(resources).env!
  const field = fields.find(field => field.name === name)
  if (field) field.value = value
  else fields.push({ name, value })
}

type Mutation = (resources: Resource[]) => void
type Check = {
  name: string
  verify: (resources: Resource[]) => void
  breakCondition: Mutation | Record<string, Mutation>
}
const consoleName = 'ok-console'
const dbName = 'ok-console-preview-db'
const ingressName = 'console-preview'
const migrationConfigMap = 'ok-console-postgres-migrations'
const issuer = { group: 'cert-manager.io', kind: 'ClusterIssuer', name: 'ok-shared-internal-ca' }

const consoleFiles = {
  OK_CONSOLE_POSTGRES_URL_FILE: ['postgres', 'url', 'Secret', 'ok-console-preview-db-app', 'uri'],
  OK_CONSOLE_POSTGRES_CA_FILE: ['postgres', 'ca.pem', 'Secret', 'ok-console-preview-db-ca', 'ca.crt'],
  OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE: ['session', 'keys.json', 'Secret', 'ok-console-preview-session', 'keys.json'],
  OK_CONSOLE_LOCAL_ACCESS_ACCOUNTS_FILE: ['local-access', 'accounts.json', 'Secret', 'ok-console-preview-local-access', 'accounts.json'],
  OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: ['local-access', 'pepper', 'Secret', 'ok-console-preview-local-access', 'pepper'],
  OK_CONSOLE_OBSERVED_STATE_CA_FILE: ['observed-state', 'ca.crt', 'Secret', 'ok-console-observed-state-client-tls', 'ca.crt'],
  OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE: ['observed-state', 'tls.crt', 'Secret', 'ok-console-observed-state-client-tls', 'tls.crt'],
  OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE: ['observed-state', 'tls.key', 'Secret', 'ok-console-observed-state-client-tls', 'tls.key'],
}

const producerFiles = {
  OK_OBSERVER_TLS_CERT_FILE: ['producer-tls', 'tls.crt', 'Secret', 'observed-state-producer-server-tls', 'tls.crt'],
  OK_OBSERVER_TLS_KEY_FILE: ['producer-tls', 'tls.key', 'Secret', 'observed-state-producer-server-tls', 'tls.key'],
  OK_OBSERVER_TLS_CLIENT_CA_FILE: ['producer-tls', 'client-ca.crt', 'Secret', 'ok-console-observed-state-client-tls', 'ca.crt'],
  OK_OBSERVER_OWNERSHIP_FILE: ['ownership', 'ownership.json', 'ConfigMap', 'observed-state-producer-ownership', 'ownership.json'],
}

const envProfiles = [
  {
    name: consoleName,
    getContainer: consoleContainer,
    files: consoleFiles,
    values: {
      OK_CONSOLE_BFF_HOST: '0.0.0.0',
      OK_CONSOLE_BFF_PORT: '8787',
      OK_CONSOLE_SESSION_STORE_MODE: 'postgres',
      OK_CONSOLE_ORIGIN: `https://${host}`,
      OK_CONSOLE_ENVIRONMENT_ID: 'ok-shared-preview',
      OK_CONSOLE_SESSION_EPOCH: 'ok-shared-preview-1',
      OK_CONSOLE_AUTHORIZATION_REVISION: 'ok-shared-preview-v1',
      OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID: 'session-key-v1',
      OK_CONSOLE_OIDC_ENABLED: 'false',
      OK_CONSOLE_LOCAL_ACCESS_MODE: 'bootstrap',
      OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes',
      OK_CONSOLE_OBSERVED_STATE_URL: sourceUrl,
      OK_CONSOLE_TENANT_ID: 'platform',
      OK_CONSOLE_BFF_ENABLE_FAILURE_INJECTION: 'false',
    },
    extraNames: ['OK_CONSOLE_INVESTIGATION_PACKS_DIR', 'OK_CONSOLE_DRY_RUN_URL', 'OK_CONSOLE_DEPLOYMENT_POLICY'],
  },
  {
    name: producer,
    getContainer: producerContainer,
    files: producerFiles,
    values: {
      OK_OBSERVER_SOURCE_MODE: 'hosting-cluster',
      OK_OBSERVER_MANAGEMENT_NAME: 'ok-mgmt',
      OK_OBSERVER_ENVIRONMENT_ID: 'ok-shared-preview',
      OK_OBSERVER_ENVIRONMENT_NAME: 'OpenKubes shared services DEV preview',
      OK_OBSERVER_HOSTING_NAME: 'ok-shared',
      OK_OBSERVER_HOSTING_NAMESPACE: namespace,
      OK_OBSERVER_HOSTING_DEPLOYMENT: consoleName,
      OK_OBSERVER_WORKLOAD_DEPLOYMENTS: `${consoleName},${producer}`,
      OK_OBSERVER_HOSTING_REGION: 'shared',
      OK_OBSERVER_PORT: '8443',
      OK_OBSERVER_TLS_CLIENT_IDENTITY: identity,
    },
    extraNames: ['OK_OBSERVER_CLUSTER_OBSERVATIONS_FILE'],
  },
]

const volumeItems = (volume: Volume) => {
  const sources = volume.projected?.sources ?? [{
    configMap: volume.configMap,
    secret: volume.secret && { name: volume.secret.secretName, items: volume.secret.items },
  }]
  return sources.flatMap(({ secret, configMap }) => [
    ...(secret?.items ?? []).map(({ key, path }) => ({ kind: 'Secret', name: secret!.name, key, path })),
    ...(configMap?.items ?? []).map(({ key, path }) => ({ kind: 'ConfigMap', name: configMap!.name, key, path })),
  ])
}

const app = (name: string) => ({ matchLabels: { 'app.kubernetes.io/name': name } })
const inNamespace = (name: string) => ({ matchLabels: { 'kubernetes.io/metadata.name': name } })
const dbPods = { matchLabels: { 'cnpg.io/cluster': dbName } }
const previewPods = {
  matchExpressions: [{ key: 'app.kubernetes.io/name', operator: 'In', values: [consoleName, producer] }],
}
const tcp = (port: number) => ({ protocol: 'TCP', port })
const networkPolicies = {
  'preview-default-deny': { podSelector: previewPods, policyTypes: ['Ingress', 'Egress'] },
  'preview-dns': {
    podSelector: previewPods, policyTypes: ['Egress'],
    egress: [{
      to: [{ namespaceSelector: inNamespace('kube-system'), podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } } }],
      ports: [{ protocol: 'UDP', port: 53 }, tcp(53)],
    }],
  },
  'ok-console-preview-ingress': {
    podSelector: app(consoleName), policyTypes: ['Ingress'],
    ingress: [{
      from: [{
        namespaceSelector: inNamespace('ingress'),
        podSelector: { matchLabels: { 'app.kubernetes.io/instance': 'traefik-ingress', 'app.kubernetes.io/name': 'traefik' } },
      }],
      ports: [tcp(8787)],
    }],
  },
  'ok-console-preview-egress': {
    podSelector: app(consoleName), policyTypes: ['Egress'],
    egress: [
      { to: [{ podSelector: dbPods }], ports: [tcp(5432)] },
      { to: [{ podSelector: app(producer) }], ports: [tcp(8443)] },
    ],
  },
  [producer]: {
    podSelector: app(producer), policyTypes: ['Ingress'],
    ingress: [{ from: [{ podSelector: app(consoleName) }], ports: [tcp(8443)] }],
  },
  [dbName]: {
    podSelector: dbPods, policyTypes: ['Ingress'],
    ingress: [
      { from: [{ podSelector: app(consoleName) }], ports: [tcp(5432)] },
      { from: [{ namespaceSelector: inNamespace('cnpg-system'), podSelector: app('cloudnative-pg') }], ports: [tcp(8000)] },
    ],
  },
}
const apiPolicyName = 'observed-state-producer-api-egress'
const apiPolicy = {
  endpointSelector: app(producer),
  egress: [{
    toEntities: ['kube-apiserver'],
    toPorts: [{ ports: [{ port: '443', protocol: 'TCP' }, { port: '6443', protocol: 'TCP' }] }],
  }],
}

const policySpecs = (resources: Resource[], kind: string) => resources.filter(resource => resource.kind === kind)
  .map(({ metadata, spec, specs }) => ({ name: metadata.name, spec, specs }))
  .sort((a, b) => a.name.localeCompare(b.name))

const certificate = (resources: Resource[], name: string) => find(resources, 'Certificate', name).spec!
const database = (resources: Resource[]) => find(resources, 'Cluster', dbName).spec!
const ingress = (resources: Resource[]) => find(resources, 'Ingress', ingressName).spec!
const mountedCertificates = {
  'observed-state-producer-server': 'observed-state-producer-server-tls',
  'ok-console-observed-state-client': 'ok-console-observed-state-client-tls',
}

const resourceKey = ({ kind, metadata }: Resource) => `${kind} ${metadata.namespace ?? '-'} ${metadata.name}`
const inventory = [
  `Certificate ${namespace} console-preview-ingress`,
  `Certificate ${namespace} observed-state-producer-server`,
  `Certificate ${namespace} ok-console-observed-state-client`,
  `CiliumNetworkPolicy ${namespace} observed-state-producer-api-egress`,
  `Cluster ${namespace} ${dbName}`,
  `ClusterRole - ${clusterRbac}`,
  `ClusterRoleBinding - ${clusterRbac}`,
  `ConfigMap ${namespace} ${producer}-ownership`,
  `ConfigMap ${namespace} ${migrationConfigMap}`,
  `Deployment ${namespace} ${consoleName}`,
  `Deployment ${namespace} ${producer}`,
  `Ingress ${namespace} ${ingressName}`,
  `Namespace - ${namespace}`,
  ...Object.keys(networkPolicies).map(name => `NetworkPolicy ${namespace} ${name}`),
  `Role ${namespace} ${producer}`,
  `RoleBinding ${namespace} ${producer}`,
  `Service ${namespace} ${consoleName}`,
  `Service ${namespace} ${producer}`,
  `ServiceAccount ${namespace} ${consoleName}`,
  `ServiceAccount ${namespace} ${producer}`,
].sort()

const serviceSpecs = new Map([
  [consoleName, {
    type: 'ClusterIP', selector: { 'app.kubernetes.io/name': consoleName },
    ports: [{ name: 'http', appProtocol: 'http', port: 8787, targetPort: 'http' }],
  }],
  [producer, {
    type: 'ClusterIP', selector: { 'app.kubernetes.io/name': producer },
    ports: [{ name: 'https', appProtocol: 'https', port: 8443, targetPort: 'https', protocol: 'TCP' }],
  }],
])

const certificateNames = new Map([
  [ingressName + '-ingress', [[host], undefined]],
  ['ok-console-observed-state-client', [undefined, [identity]]],
  ['observed-state-producer-server', [[producer, `${producer}.${namespace}`,
    `${producer}.${namespace}.svc`, `${producer}.${namespace}.svc.cluster.local`], undefined]],
])

const rbacKinds = ['ClusterRole', 'ClusterRoleBinding', 'Role', 'RoleBinding']
const rbacApi = 'rbac.authorization.k8s.io'
const producerSubject = { kind: 'ServiceAccount', name: producer, namespace }
const rbacExpected = [
  {
    kind: 'ClusterRole', name: clusterRbac, namespace: undefined,
    rules: [
      { apiGroups: [''], resources: ['nodes'], verbs: ['get', 'list'] },
      { nonResourceURLs: ['/version'], verbs: ['get'] },
    ],
  },
  {
    kind: 'ClusterRoleBinding', name: clusterRbac, namespace: undefined, subjects: [producerSubject],
    roleRef: { apiGroup: rbacApi, kind: 'ClusterRole', name: clusterRbac },
  },
  {
    kind: 'Role', name: producer, namespace,
    rules: [{ apiGroups: ['apps'], resources: ['deployments'], resourceNames: [consoleName, producer], verbs: ['get'] }],
  },
  {
    kind: 'RoleBinding', name: producer, namespace, subjects: [producerSubject],
    roleRef: { apiGroup: rbacApi, kind: 'Role', name: producer },
  },
].map(resource => ({ ...resource, apiVersion: `${rbacApi}/v1` }))

const migrationNames = [
  '001_console_sessions.sql', '002_oidc_transactions.sql', '003_local_access_throttle.sql',
  '004_local_access_audit.sql', '005_authentication_audit.sql',
]
// Compare the preview migrations with the ok-shared-live migrations ConfigMap,
// which provisions the ok_console schema and its credentials.
const sharedMigrations = new URL('./overlays/ok-shared-live/postgres-migrations.yaml', import.meta.url)
let deploymentMigrations: Record<string, string>
beforeAll(() => {
  const [{ data }] = parseYaml(readFileSync(sharedMigrations, 'utf8'))
  deploymentMigrations = Object.fromEntries(migrationNames.map(name => {
    expect(data[name], name).toEqual(expect.any(String))
    return [name, data[name]]
  }))
})
const databaseSpec = {
  instances: 1,
  enablePDB: false,
  imageName: postgresImage,
  inheritedMetadata: { labels: previewLabels },
  enableSuperuserAccess: false,
  bootstrap: {
    initdb: {
      database: 'ok_console', owner: 'ok_console', dataChecksums: true,
      encoding: 'UTF8', localeCType: 'C', localeCollate: 'C',
      postInitApplicationSQLRefs: { configMapRefs: migrationNames.map(key => ({ name: migrationConfigMap, key })) },
    },
  },
  storage: { storageClass: 'local-path', size: '1Gi' },
  resources: { requests: { cpu: '100m', memory: '256Mi' }, limits: { cpu: '500m', memory: '512Mi' } },
}

const podSecurity = (id: number) => ({
  fsGroup: id, fsGroupChangePolicy: 'OnRootMismatch', runAsGroup: id, runAsUser: id, runAsNonRoot: true,
  seccompProfile: { type: 'RuntimeDefault' },
})
const podUserByImage = new Map([[consoleImage, 1000], [producerImage, 65532]])
const containerSecurity = {
  allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] },
}
const allowedVolumeTypes = ['secret', 'configMap', 'emptyDir', 'projected']
const podFields = ['hostNetwork', 'hostPID', 'hostIPC', 'priorityClassName', 'tolerations']
const deploymentContainerNames = new Map([[consoleName, 'console'], [producer, 'producer']])
const additionalContainerFields = ['initContainers', 'ephemeralContainers'] as const

const checks: Check[] = [
  {
    name: 'render must contain the exact preview object inventory',
    verify: resources => expect(resources.map(resourceKey).sort(), 'render must contain the exact preview object inventory')
      .toEqual(inventory),
    breakCondition: {
      'extra object': add('ConfigMap', namespace),
      'missing object': resources => { resources.pop() },
      'foreign namespace': resources => { find(resources, 'Service', consoleName).metadata.namespace = 'default' },
      'duplicate object': resources => { resources.push(resources[0]) },
    },
  },
  {
    name: 'Namespace must enforce, audit and warn at restricted PSA',
    verify: resources => {
      const labels = find(resources, 'Namespace', namespace).metadata.labels
      for (const mode of ['enforce', 'audit', 'warn']) {
        expect(labels?.[`pod-security.kubernetes.io/${mode}`], `Namespace must enforce, audit and warn at restricted PSA: ${mode}`)
          .toBe('restricted')
      }
    },
    breakCondition: Object.fromEntries(['enforce', 'audit', 'warn'].map(mode => [mode, (resources: Resource[]) => {
      delete find(resources, 'Namespace', namespace).metadata.labels![`pod-security.kubernetes.io/${mode}`]
    }])),
  },
  {
    name: 'each Deployment must have exactly its expected container and no additional container fields',
    verify: resources => {
      const message = 'each Deployment must have exactly its expected container and no additional container fields'
      for (const { metadata, spec } of resources.filter(resource => resource.kind === 'Deployment')) {
        const pod = spec?.template?.spec
        expect(pod?.containers?.map(container => container.name), `${message}: ${metadata.name} containers`)
          .toStrictEqual([deploymentContainerNames.get(metadata.name)])
        for (const field of additionalContainerFields) {
          expect(pod, `${message}: ${metadata.name} ${field}`).not.toHaveProperty(field)
        }
      }
    },
    breakCondition: {
      'renamed container': resources => { producerContainer(resources).name = 'decoy' },
      'missing container': resources => { deployment(resources, consoleName).containers.pop() },
      ...Object.fromEntries(additionalContainerFields.map(field => [field, (resources: Resource[]) => {
        deployment(resources, producer)[field] = [{ ...producerContainer(resources), name: 'decoy' }]
      }])),
    },
  },
  {
    name: 'all pod templates must keep preview isolation and security settings',
    verify: resources => {
      const message = 'all pod templates must keep preview isolation and security settings'
      for (const pod of pods(resources)) {
        const user = podUserByImage.get(pod.containers[0]?.image)
        expect(user, message).toBeDefined()
        expect(pod.securityContext, message).toStrictEqual(podSecurity(user!))
        for (const field of podFields) expect(pod, `${message}: ${field}`).not.toHaveProperty(field)
        for (const volume of pod.volumes ?? []) {
          const sources = Object.keys(volume).filter(key => key !== 'name')
          expect(sources, `${message}: volume ${volume.name}`).toHaveLength(1)
          expect(allowedVolumeTypes, `${message}: volume ${volume.name}`).toContain(sources[0])
          const source = Object.getOwnPropertyDescriptor(volume, sources[0])?.value
          expect(source !== null && typeof source === 'object' && !Array.isArray(source),
            `${message}: volume ${volume.name} source`).toBe(true)
        }
        for (const container of podContainers(pod)) {
          expect(container.securityContext, `${message}: ${container.name} securityContext`).toStrictEqual(containerSecurity)
          for (const field of ['command', 'args']) expect(container, `${message}: ${container.name} ${field}`).not.toHaveProperty(field)
          for (const field of ['requests', 'limits'] as const) {
            for (const resource of ['cpu', 'memory'] as const) {
              expect(container.resources?.[field]?.[resource], `${message}: ${container.name} ${field}.${resource}`)
                .toEqual(expect.stringMatching(/\S/))
            }
          }
        }
      }
      for (const { metadata, spec } of resources.filter(resource => resource.kind === 'Deployment')) {
        expect(spec, `${message}: ${metadata.name} replicas`).toHaveProperty('replicas', 1)
        expect(spec, `${message}: ${metadata.name} template`).toHaveProperty('template.spec')
      }
    },
    breakCondition: {
      ...Object.fromEntries(podFields.map(field => [field, (resources: Resource[]) => {
        Object.assign(deployment(resources, consoleName), { [field]: true })
      }])),
      'hostPath volume': resources => { deployment(resources, consoleName).volumes!.push(Object.assign({ name: 'host' }, { hostPath: {} })) },
      'PVC volume': resources => { deployment(resources, consoleName).volumes!.push(Object.assign({ name: 'pvc' }, { persistentVolumeClaim: {} })) },
      'unsafe pod context': resources => { deployment(resources, consoleName).securityContext = { runAsNonRoot: false } },
      'unsafe container context': resources => { consoleContainer(resources).securityContext = { allowPrivilegeEscalation: true } },
      'command override': resources => { Object.assign(consoleContainer(resources), { command: ['true'] }) },
      'args override': resources => { Object.assign(producerContainer(resources), { args: ['unexpected'] }) },
      'missing requests': resources => { delete consoleContainer(resources).resources!.requests },
      'missing limits': resources => { delete producerContainer(resources).resources!.limits },
      'extra replicas': resources => { Object.assign(find(resources, 'Deployment', consoleName).spec!, { replicas: 2 }) },
    },
  },
  {
    name: 'every Ingress must have empty annotations',
    verify: resources => {
      for (const { metadata } of resources.filter(resource => resource.kind === 'Ingress')) {
        const annotations = Object.hasOwn(metadata, 'annotations') ? metadata.annotations : {}
        expect(annotations, `every Ingress must have empty annotations: ${metadata.name}`).toStrictEqual({})
      }
    },
    breakCondition: resources => { find(resources, 'Ingress', ingressName).metadata.annotations = { 'kubernetes.io/ingress.class': 'legacy' } },
  },
  {
    name: 'all pod container images must use approved digests',
    verify: resources => {
      for (const { name, image } of containers(resources)) {
        expect([consoleImage, producerImage], `all pod container images must use approved digests: ${name}`).toContain(image)
      }
    },
    breakCondition: {
      'busybox sidecar': resources => { deployment(resources, consoleName).containers.push({ name: 'sidecar', image: 'busybox:latest' }) },
      'alpine init container': resources => { deployment(resources, producer).initContainers = [{ name: 'init', image: 'alpine:latest' }] },
      'ephemeral container': resources => { deployment(resources, producer).ephemeralContainers = [{ name: 'debug', image: 'busybox:latest' }] },
      'CronJob init container': resources => {
        resources.push({
          kind: 'CronJob',
          metadata: { name: 'extra-job', namespace },
          spec: { jobTemplate: { spec: { template: { spec: {
            containers: [{ name: 'cron', image: consoleImage }],
            initContainers: [{ name: 'init', image: 'alpine:latest' }],
          } } } } },
        })
      },
    },
  },
  ...envProfiles.map(({ name, getContainer, values, files, extraNames }) => ({
    name: `${name} env must match its exact allow-list`,
    verify: (resources: Resource[]) => {
      const fields = getContainer(resources).env!
      const message = `${name} env must match its exact allow-list`
      expect(fields.map(field => field.name).sort(), message).toEqual([...Object.keys(values), ...Object.keys(files)].sort())
      expect(Object.fromEntries(fields.filter(field => !Object.hasOwn(files, field.name))
        .map(({ name, value }) => [name, value])), message).toStrictEqual(values)
    },
    breakCondition: {
      ...Object.fromEntries(extraNames.map(variable => [variable, setEnv(variable, 'unwanted-value', getContainer)])),
      'changed env value': setEnv(Object.keys(values)[0], 'unwanted-value', getContainer),
    },
  })),
  {
    name: 'Ingress must have the preview class, host, path, backend and TLS secret',
    verify: resources => {
      for (const { metadata, spec } of resources.filter(resource => resource.kind === 'Ingress')) {
        expect(spec, `Ingress must have the preview class, host, path, backend and TLS secret: ${metadata.name}`).toStrictEqual({
          ingressClassName: 'ok-ingress',
          rules: [{ host, http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: consoleName, port: { name: 'http' } } } }] } }],
          tls: [{ hosts: [host], secretName: 'console-preview-ingress-tls' }],
        })
      }
    },
    breakCondition: {
      'live Console ingress host': resources => {
        Object.assign(ingress(resources), { rules: [{ host: 'console.ok-shared.internal',
          http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: consoleName, port: { name: 'http' } } } }] },
        }] })
      },
      'missing ingress class': resources => { Object.assign(ingress(resources), { ingressClassName: undefined }) },
      'missing ingress rules': resources => { Object.assign(ingress(resources), { rules: [] }) },
      'missing ingress TLS': resources => { delete ingress(resources).tls },
    },
  },
  {
    name: 'every Service must match its exact preview spec',
    verify: resources => {
      for (const { metadata, spec } of resources.filter(resource => resource.kind === 'Service')) {
        const name = metadata.name
        expect(serviceSpecs.get(name), 'every Service must match its exact preview spec: unexpected Service').toBeDefined()
        expect(spec, `every Service must match its exact preview spec: ${name}`).toStrictEqual(serviceSpecs.get(name))
      }
    },
    breakCondition: resources => { Object.assign(find(resources, 'Service', consoleName).spec!, { externalIPs: ['192.0.2.10'] }) },
  },
  {
    name: 'NetworkPolicies must match the exact preview traffic rules',
    verify: resources => expect(policySpecs(resources, 'NetworkPolicy'), 'NetworkPolicies must match the exact preview traffic rules')
      .toEqual(Object.entries(networkPolicies).map(([name, spec]) => ({ name, spec, specs: undefined }))
        .sort((a, b) => a.name.localeCompare(b.name))),
    breakCondition: {
      'allow all pods': resources => {
        Object.assign(find(resources, 'NetworkPolicy', 'preview-default-deny').spec!, { podSelector: {}, ingress: [{}], egress: [{}] })
      },
      'empty ingress peer selector': resources => {
        Object.assign(find(resources, 'NetworkPolicy', producer).spec!, {
          ingress: [{ from: [{ podSelector: {} }], ports: [tcp(8443)] }],
        })
      },
    },
  },
  {
    name: 'CiliumNetworkPolicy must allow producer egress only to kube-apiserver on TCP 443 and 6443',
    verify: resources => expect(policySpecs(resources, 'CiliumNetworkPolicy'),
      'CiliumNetworkPolicy must allow producer egress only to kube-apiserver on TCP 443 and 6443')
      .toEqual([{ name: apiPolicyName, spec: apiPolicy, specs: undefined }]),
    breakCondition: Object.fromEntries(['world', 'cluster'].map(entity => [entity, (resources: Resource[]) => {
      Object.assign(find(resources, 'CiliumNetworkPolicy', apiPolicyName).spec!, { egress: [{ toEntities: [entity] }] })
    }])),
  },
  ...[consoleName, producer].map(name => ({
    name: `${name} must mount a service account token only for producer API calls`,
    verify: (resources: Resource[]) => {
      const pod = deployment(resources, name)
      expect({
        accountDefault: find(resources, 'ServiceAccount', name).automountServiceAccountToken,
        podOverride: pod.automountServiceAccountToken,
        accountName: pod.serviceAccountName,
        tokenProjections: pod.volumes?.flatMap(volume => volume.projected?.sources ?? [])
          .filter(source => Object.hasOwn(source, 'serviceAccountToken')),
      }, `${name} must mount a service account token only for producer API calls`).toEqual({
        accountDefault: false, podOverride: name === producer, accountName: name, tokenProjections: [],
      })
    },
    breakCondition: {
      'missing account default': (resources: Resource[]) => { delete find(resources, 'ServiceAccount', name).automountServiceAccountToken },
      'missing pod override': (resources: Resource[]) => { delete deployment(resources, name).automountServiceAccountToken },
      'wrong pod account': (resources: Resource[]) => { deployment(resources, name).serviceAccountName = 'default' },
      'explicit token projection': (resources: Resource[]) => {
        deployment(resources, name).volumes!.push({ name: 'token', projected: { sources: [{ serviceAccountToken: {} }] } })
      },
    },
  })),
  ...envProfiles.flatMap(({ name, getContainer, files }) => Object.entries(files).map(([variable, [volumeName, path, kind, sourceName, key]]) => ({
    name: `${variable} must resolve to its mounted ${kind} key`,
    verify: (resources: Resource[]) => {
      const container = getContainer(resources)
      const mounts = container.volumeMounts?.filter(mount => mount.name === volumeName) ?? []
      const volumes = deployment(resources, name).volumes?.filter(volume => volume.name === volumeName) ?? []
      const items = volumes.flatMap(volumeItems).filter(item => item.path === path)
      const resolved = mounts.flatMap(mount => {
        if (!mount.readOnly || mount.subPath !== undefined || mount.subPathExpr !== undefined) return []
        return items.map(item => ({ ...item, file: posix.join(mount.mountPath, item.path) }))
      })
      expect(resolved, `${variable} must resolve to its mounted ${kind} key`)
        .toEqual([{ kind, name: sourceName, key, path, file: environment(container)[variable] }])
    },
    breakCondition: {
      'wrong file path': setEnv(variable, '/outside-the-volume', getContainer),
      'removed mounted volume': (resources: Resource[]) => {
        const pod = deployment(resources, name)
        pod.volumes = pod.volumes!.filter(volume => volume.name !== volumeName)
      },
      'removed volume mount': (resources: Resource[]) => {
        const container = getContainer(resources)
        container.volumeMounts = container.volumeMounts!.filter(mount => mount.name !== volumeName)
      },
    },
  }))),
  {
    name: 'producer ownership must cover only hosting and configured management identities',
    verify: resources => expect(JSON.parse(find(resources, 'ConfigMap', 'observed-state-producer-ownership').data!['ownership.json']),
      'producer ownership must cover only hosting and configured management identities')
      .toEqual({ tenants: { 'hosting/ok-shared': 'platform', 'management/ok-mgmt': 'platform' } }),
    breakCondition: resources => {
      find(resources, 'ConfigMap', 'observed-state-producer-ownership').data!['ownership.json'] = '{"tenants":{"hosting/ok-shared":"platform"}}'
    },
  },
  {
    name: 'every Certificate must have its exact preview DNS names and URIs',
    verify: resources => {
      for (const { metadata, spec } of resources.filter(resource => resource.kind === 'Certificate')) {
        const message = `every Certificate must have its exact preview DNS names and URIs: ${metadata.name}`
        const names = certificateNames.get(metadata.name)
        expect(names, message).toBeDefined()
        expect([spec?.dnsNames, spec?.uris], message).toStrictEqual(names)
        expect(spec, message).not.toHaveProperty('commonName')
      }
    },
    breakCondition: {
      'live certificate DNS name': resources => { certificate(resources, ingressName + '-ingress').dnsNames = ['console.ok-shared.internal'] },
      'missing certificate URI': resources => { delete certificate(resources, 'ok-console-observed-state-client').uris },
    },
  },
  {
    name: 'Ingress TLS secret must match its Certificate',
    verify: resources => expect(ingress(resources).tls?.[0].secretName, 'Ingress TLS secret must match its Certificate')
      .toBe(certificate(resources, ingressName + '-ingress').secretName),
    breakCondition: resources => { delete certificate(resources, ingressName + '-ingress').secretName },
  },
  ...Object.entries(mountedCertificates).map(([name, secretName]) => ({
    name: `${name} Certificate must issue its mounted TLS secret`,
    verify: (resources: Resource[]) => expect(certificate(resources, name).secretName,
      `${name} Certificate must issue its mounted TLS secret`).toBe(secretName),
    breakCondition: (resources: Resource[]) => { delete certificate(resources, name).secretName },
  })),
  {
    name: 'every Certificate must reference the internal ClusterIssuer',
    verify: resources => {
      for (const cert of resources.filter(resource => resource.kind === 'Certificate')) {
        expect(cert.spec?.issuerRef, `every Certificate must reference the internal ClusterIssuer: ${cert.metadata.name}`).toEqual(issuer)
      }
    },
    breakCondition: resources => { delete certificate(resources, ingressName + '-ingress').issuerRef },
  },
  {
    name: 'generated Certificate Secrets must inherit preview labels',
    verify: resources => {
      for (const cert of resources.filter(resource => resource.kind === 'Certificate')) {
        expect(cert.spec?.secretTemplate?.labels,
          `generated Certificate Secrets must inherit preview labels: ${cert.metadata.name}`).toMatchObject(previewLabels)
      }
    },
    breakCondition: resources => { delete certificate(resources, ingressName + '-ingress').secretTemplate },
  },
  {
    name: 'every CNPG Cluster must match the exact preview spec',
    verify: resources => {
      for (const { metadata, spec } of resources.filter(resource => resource.kind === 'Cluster')) {
        expect(spec, `every CNPG Cluster must match the exact preview spec: ${metadata.name}`).toStrictEqual(databaseSpec)
      }
    },
    breakCondition: {
      'missing PDB override': resources => { delete database(resources).enablePDB },
      'extra database instance': resources => { database(resources).instances = 2 },
      'latest PostgreSQL image': resources => { database(resources).imageName = 'ghcr.io/cloudnative-pg/postgresql:latest' },
      'superuser access': resources => { Object.assign(database(resources), { enableSuperuserAccess: true }) },
      'unapproved Cluster key': resources => { Object.assign(database(resources), { monitoring: { enablePodMonitor: true } }) },
    },
  },
  {
    name: 'preview migrations must match the repository deployment SQL',
    verify: resources => expect(find(resources, 'ConfigMap', migrationConfigMap).data,
      'preview migrations must match the repository deployment SQL').toStrictEqual(deploymentMigrations),
    breakCondition: resources => { find(resources, 'ConfigMap', migrationConfigMap).data![migrationNames[0]] += '-- extra SQL\n' },
  },
  {
    name: 'all objects must carry both preview labels',
    verify: resources => expect(resources.filter(({ metadata }) =>
      metadata.labels?.['app.kubernetes.io/part-of'] !== namespace
      || metadata.labels?.['openkubes.io/environment'] !== 'dev-preview'),
    'all objects must carry both preview labels').toEqual([]),
    breakCondition: resources => { delete resources[0].metadata.labels!['openkubes.io/environment'] },
  },
  {
    name: 'RBAC must match the exact preview rules and bindings',
    verify: resources => {
      const rbac = resources.filter(resource => rbacKinds.includes(resource.kind)).map(resource => {
        const { kind, metadata, ...fields } = resource
        return { ...fields, kind, name: metadata.name, namespace: metadata.namespace }
      })
      expect(rbac.sort((a, b) => a.kind.localeCompare(b.kind)), 'RBAC must match the exact preview rules and bindings')
        .toStrictEqual(rbacExpected)
    },
    breakCondition: {
      'aggregation rule': resources => { find(resources, 'ClusterRole', clusterRbac).aggregationRule = { clusterRoleSelectors: [{}] } },
      'wide ClusterRole rules': resources => { find(resources, 'ClusterRole', clusterRbac).rules = [{ resources: ['nodes'], verbs: ['*'] }] },
      'unscoped Role rules': resources => { find(resources, 'Role', producer).rules = [{ apiGroups: ['apps'], resources: ['deployments'], verbs: ['get'] }] },
      'group subject': resources => { find(resources, 'ClusterRoleBinding', clusterRbac).subjects = [{ kind: 'Group', name: 'system:authenticated' }] },
      'foreign ClusterRole': resources => { find(resources, 'RoleBinding', producer).roleRef = { kind: 'ClusterRole', name: 'admin' } },
      'extra Role': add('Role', namespace),
    },
  },
  ...([
    ['console', consoleImage, consoleContainer],
    ['producer', producerImage, producerContainer],
  ] as const).map(([name, image, getContainer]) => ({
    name: `${name} image must use the approved digest`,
    verify: (resources: Resource[]) => expect(getContainer(resources).image, `${name} image must use the approved digest`).toBe(image),
    breakCondition: (resources: Resource[]) => { getContainer(resources).image = image.split('@')[0] + ':mutable' },
  })),
  {
    name: 'environment field names must be unique and literal',
    verify: resources => {
      for (const container of containers(resources)) {
        const names = (container.env ?? []).map(field => field.name)
        expect({
          names: [...new Set(names)],
          imported: Object.hasOwn(container, 'envFrom'),
          nonLiteral: (container.env ?? []).some(field => typeof field.value !== 'string'
            || Object.keys(field).length !== 2),
        }, 'environment field names must be unique and literal').toEqual({ names, imported: false, nonLiteral: false })
      }
    },
    breakCondition: resources => { consoleContainer(resources).env!.push(consoleContainer(resources).env![0]) },
  },

]

it.each(checks)('$name', ({ verify }) => verify(rendered))

const invalidCases = checks.flatMap(({ name, verify, breakCondition }) => {
  const cases = typeof breakCondition === 'function' ? { 'invalid field': breakCondition } : breakCondition
  return Object.entries(cases).map(([mutation, change]) => ({ name, verify, mutation, change }))
})
it.each(invalidCases)('rejects $mutation: $name', ({ name, verify, mutation, change }) => {
  const invalid = structuredClone(rendered)
  change(invalid)
  expect(() => verify(invalid)).toThrow(name)
  console.info(`Rejected ${mutation}: ${name}`)
})

const assertNoLiveReference = (input: string) => {
  expect(input, 'raw YAML must avoid live Console references').not.toContain('openkubes-console')
}
it('raw overlay and render avoid live Console references', () => {
  expect(() => assertNoLiveReference('# openkubes-console')).toThrow('raw YAML must avoid live Console references')
  assertNoLiveReference(rawRender)
  for (const file of readdirSync(overlay)) assertNoLiveReference(readFileSync(join(overlay, file), 'utf8'))
})

it('rejects duplicate YAML fields and accepts each overlay source document', () => {
  expect(() => parseYaml('metadata:\n  namespace: expected\n  namespace: shadowed\n'))
    .toThrow('duplicate YAML field: namespace')
  console.info('Rejected invalid YAML: duplicate YAML field: namespace')
  for (const file of readdirSync(overlay)) parseYaml(readFileSync(join(overlay, file), 'utf8'))
})

const previewRuntime = (env: Record<string, string>, generatedFiles: Record<string, string>) => {
  const files = new Map([
    ['/run/secrets/ok-console/postgres/url', 'postgresql://ok_console:dummy@ok-console-preview-db-rw:5432/ok_console'],
    ['/run/secrets/ok-console/postgres/ca.pem', 'test-ca'],
    ['/run/secrets/ok-console/session/keys.json', generatedFiles['keys.json']],
    ['/run/secrets/ok-console/local/pepper', generatedFiles.pepper],
    ['/run/secrets/ok-console/local/accounts.json', generatedFiles['accounts.json']],
  ])
  return createSessionRuntime({
    env,
    fileReader: async (path: string) => files.get(path) ?? Buffer.alloc(0),
    poolFactory: () => ({
      query: () => { throw new Error('Configuration validation must not query PostgreSQL.') },
      connect: () => { throw new Error('Configuration validation must not connect to PostgreSQL.') },
      end: async () => {},
    }),
    storeFactory: () => ({
      create: async (session: object) => ({ session, cookie: 'session', csrfCookie: 'csrf' }),
    }),
    throttleFactory: () => ({
      reserve: async () => ({ blocked: false }),
      success: async () => ({ refused: false }),
    }),
    auditFactory: () => ({ record: async () => {} }),
    authenticationAuditFactory: () => ({ record: async () => {} }),
  })
}

const bootstrapSecretScript = () => {
  const readme = readFileSync(new URL('./README.md', import.meta.url), 'utf8')
  const script = readme.split('## DEV preview (ok-console-preview)')[1]?.match(/\n4\. Create[\s\S]*?```bash\n([\s\S]*?)\n *```/)?.[1]
  expect(script, 'preview README must contain the bootstrap Secret shell snippet').toBeDefined()
  return script!
}

const runBootstrap = (script: string, users: string, input: string) =>
  spawnSync('bash', ['-c', `kubectl() { cat; }\n${script}`], {
    env: { ...process.env, PREVIEW_USERS: users },
    input, encoding: 'utf8', timeout: 10_000,
  })

const samplePassword = ' sample preview \\password '
const listError = 'Set PREVIEW_USERS to 1–32 usernames.'
const usernameError = 'Invalid preview username.'
const lengthError = 'Use a 16–256 character password.'
const manyUsers = Array.from({ length: 33 }, (_, index) => `user-${index}`)

it.each([
  ['empty roster', ' \t ', samplePassword + '\n', listError],
  ['more than 32 users', manyUsers.join(' '), (samplePassword + '\n').repeat(manyUsers.length), listError],
  ['duplicate after normalization', 'Alice ＡＬＩＣＥ', (samplePassword + '\n').repeat(2), 'Duplicate preview username.'],
  ['control character in a username', 'bad\x01name', samplePassword + '\n', usernameError],
  ['username longer than 128 characters', 'x'.repeat(129), samplePassword + '\n', usernameError],
  ['password shorter than 16 characters', 'alice', 'x'.repeat(15) + '\n', lengthError],
  ['password longer than 256 characters', 'alice', 'x'.repeat(257) + '\n', lengthError],
  // Keep both fragments long enough so only the separator guard can reject this input.
  ['separator in a password', 'alice', samplePassword + '\x1f' + samplePassword + '\n', 'Passwords must not contain U+001F.'],
  ['input ends before submission', 'alice', samplePassword, 'Password input ended before submission.'],
])('rejects %s without emitting Secrets and detects removal of the guard', (name, users, input, message) => {
  const script = bootstrapSecretScript()
  const result = runBootstrap(script, users, input)
  expect(result.error).toBeUndefined()
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(message)
  expect(result.stdout).toBe('')

  const mutant = message === 'Password input ended before submission.'
    ? script.replace('exit 1', ':')
    : script.replace(`throw new Error("${message}")`, 'void 0')
  expect(mutant).not.toBe(script)
  const withoutGuard = runBootstrap(mutant, users, input)
  expect(withoutGuard.error).toBeUndefined()
  expect(withoutGuard.status).toBe(0)
  expect(JSON.parse(withoutGuard.stdout).kind).toBe('List')
  console.info(`Guard removal detected for ${name}: original exit 1 with empty stdout, mutant exit 0 with Secrets.`)
})

it('generates bootstrap Secrets from the README and verifies each named user through the runtime', async () => {
  const credentials = [
    { username: 'Alice', password: samplePassword },
    { username: 'bob', password: 'é'.repeat(16) },
    { username: 'carol', password: 'c'.repeat(256) },
  ]
  const users = credentials.map(({ username }) => username)
  const result = runBootstrap(bootstrapSecretScript(), users.join(' \t'), credentials.map(({ password }) => password + '\n').join(''))
  expect(result.error).toBeUndefined()
  expect(result.status).toBe(0)
  expect(result.stderr).toBe(users.map(username => `Preview password for ${username}: \n`).join(''))
  const secrets = JSON.parse(result.stdout)
  expect(secrets.kind).toBe('List')
  const [{ data: localAccess }, { data: session }] = secrets.items
  expect(secrets.items.map(({ apiVersion, kind, type, metadata, data }: {
    apiVersion: string; kind: string; type: string
    metadata: { name: string; namespace: string; labels: Record<string, string> }; data: Record<string, string>
  }) => [apiVersion, kind, type, metadata.namespace, metadata.name, metadata.labels, Object.keys(data).sort()])).toEqual([
    ['v1', 'Secret', 'Opaque', namespace, 'ok-console-preview-local-access', previewLabels, ['accounts.json', 'pepper']],
    ['v1', 'Secret', 'Opaque', namespace, 'ok-console-preview-session', previewLabels, ['keys.json']],
  ])
  const files = Object.fromEntries(Object.entries<string>({ ...localAccess, ...session })
    .map(([key, value]) => [key, Buffer.from(value, 'base64').toString('utf8')]))
  const { accounts } = JSON.parse(files['accounts.json'])
  expect(accounts.map(({ username }: { username: string }) => username)).toEqual(users)
  expect(new Set(accounts.map(({ salt }: { salt: string }) => salt)).size).toBe(users.length)
  expect(new Set(accounts.map(({ verifier }: { verifier: string }) => verifier)).size).toBe(users.length)
  const env = environment(consoleContainer(rendered))
  const invalid = { ...env }
  delete invalid.OK_CONSOLE_TENANT_ID
  await expect(previewRuntime(invalid, files)).rejects.toThrow('OK_CONSOLE_TENANT_ID')

  const runtime = await previewRuntime(env, files)
  try {
    expect(runtime).toMatchObject({
      mode: 'postgres', expectedOrigin: `https://${host}`, oidcHandler: null,
      localAccessHandler: expect.any(Function),
    })
    const login = async (username: string, password: string) => {
      const request = Object.assign(Readable.from([JSON.stringify({ username, password, reason: 'Preview bootstrap test' })]), {
        method: 'POST', headers: { origin: `https://${host}`, 'content-type': 'application/json' },
      })
      const response = { writeHead: vi.fn(), end: vi.fn() }
      await runtime.localAccessHandler!({
        request, response, pathname: '/api/console/v0/auth/local',
        correlationId: 'corr-00000000-0000-4000-8000-000000000001',
      })
      return { status: response.writeHead.mock.calls[0]?.[0], body: JSON.parse(response.end.mock.calls[0]?.[0]) }
    }
    for (const { username, password } of credentials) {
      const issued = await login(username.toLowerCase(), password)
      expect(issued).toMatchObject({
        status: 200,
        body: {
          subject: { id: username, subjectId: username, displayName: username, method: 'Bootstrap' },
          scope: { environmentId: 'ok-shared-preview', tenantIds: ['platform'] },
          permissions: ['platform.read', 'clusters.read', 'evidence.read'],
        },
      })
    }
    await expect(login('alice', credentials[1].password)).resolves.toMatchObject({
      status: 401, body: { error: { code: 'LOCAL_ACCESS_REJECTED' } },
    })
    await expect(login('alice', samplePassword.trim())).resolves.toMatchObject({
      status: 401, body: { error: { code: 'LOCAL_ACCESS_REJECTED' } },
    })
  } finally {
    await runtime.close()
  }
})

it('constructs the observed-state source using rendered env and test TLS files', () => {
  const env = environment(consoleContainer(rendered))
  const paths = {
    OK_CONSOLE_OBSERVED_STATE_CA_FILE: '/run/secrets/ok-console/observed-state/ca.crt',
    OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE: '/run/secrets/ok-console/observed-state/tls.crt',
    OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE: '/run/secrets/ok-console/observed-state/tls.key',
  }
  const temp = mkdtempSync(join(tmpdir(), 'ok-console-preview-'))
  try {
    // The source parses the TLS files at construction, so they must be a real (test-only) key and certificate.
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=ok-console-preview-test',
      '-days', '1', '-keyout', join(temp, 'test.key'), '-out', join(temp, 'test.crt')], { stdio: 'ignore' })
    const material = {
      OK_CONSOLE_OBSERVED_STATE_CA_FILE: 'test.crt',
      OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE: 'test.crt',
      OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE: 'test.key',
    }
    for (const [variable, path] of Object.entries(paths)) {
      expect(env[variable]).toBe(path)
      env[variable] = join(temp, material[variable as keyof typeof material])
    }
    expect(() => createObservedStateSource({ ...env, OK_CONSOLE_OBSERVED_STATE_URL: undefined }))
      .toThrow('OK_CONSOLE_OBSERVED_STATE_URL is required')
    console.info('Rejected invalid source configuration: missing OK_CONSOLE_OBSERVED_STATE_URL')
    expect(createObservedStateSource(env)).toHaveProperty('url.href', sourceUrl)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
