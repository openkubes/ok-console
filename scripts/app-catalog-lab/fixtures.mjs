#!/usr/bin/env node
// App Catalog M2 G3 lab fixtures (docs/architecture/app-catalog-m2.md §16). Builds, into an empty output directory:
//   catalog.git   bare Git repository with tags v1, v2, v3 (podinfo, the S12 rollback fixture and every D8 negative)
//   charts/       an HTTPS chart repository (index.yaml + archives) with the external, path-escape and oversized charts
//   oci/          a static OCI layout (manifests by digest, blobs) with the external OCI chart
//   fixture.json  commits, trees and digests, for the evidence
// Usage: node fixtures.mjs --out <empty dir> --host <fixture host:port> --image-v1 <ref@sha256:…> --image-v2 <ref@sha256:…>
// Test data only: no credential, key or Secret value is written.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, item, index, all) => item.startsWith('--') ? [...pairs, [item.slice(2), all[index + 1]]] : pairs, []))
for (const key of ['out', 'host', 'image-v1', 'image-v2']) if (!args[key]) throw new Error(`--${key} is required`)
if (readdirSync(args.out).length) throw new Error('--out must be an empty directory')
const OUT = args.out
const HOST = args.host
const UNPULLABLE = `registry.invalid/openkubes/does-not-exist@sha256:${'0'.repeat(64)}`
const sha256 = (data) => `sha256:${createHash('sha256').update(data).digest('hex')}`
const write = (root, files) => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) } }
const git = (...argv) => execFileSync('git', argv, { cwd: join(OUT, 'work'), encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: '2026-12-27T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-12-27T00:00:00Z', GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' } }).trim()

// Pod Security "restricted" for every workload.
const SECURE = `securityContext:
          runAsNonRoot: true
          runAsUser: 10001
          allowPrivilegeEscalation: false
          capabilities: { drop: [ALL] }
          seccompProfile: { type: RuntimeDefault }`
const app = (name, chart, extra = '') => `apiVersion: catalog.openkubes.io/v0alpha1
kind: App
metadata:
  name: ${name}
  title: ${name}
spec:
  chart:
${chart}
  values: [values.yaml]
${extra}  install:
    releaseName: ${name}
    namespace: selectable
    scope: Namespaced
`
const LOCAL = '    local:\n      path: chart'
const chartYaml = (name, version, extra = '') => `apiVersion: v2\nname: ${name}\nversion: ${version}\nappVersion: "${version}"\n${extra}`
const deployment = (name, image = '{{ .Values.image }}', extra = '') => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  replicas: {{ .Values.replicas | default 1 }}
  selector: { matchLabels: { app: ${name} } }
  template:
    metadata: { labels: { app: ${name} } }
    spec:
      containers:
      - name: app
        image: ${image}
        ports: [{ containerPort: 9898 }]
        ${SECURE}
${extra}`
const service = (name) => `apiVersion: v1\nkind: Service\nmetadata:\n  name: ${name}\nspec:\n  selector: { app: ${name} }\n  ports: [{ port: 9898 }]\n`

// podinfo: v1 (Deployment + Service + ConfigMap with literal braces, image by digest, dev 1 / prod 2), v2 (new image, one
// new ConfigMap), v3 (v2 with an unpullable image: S11).
const podinfo = (version) => ({
  'apps/podinfo/openkubes-app.yaml': app('podinfo', LOCAL, '  environments:\n    dev: [values-dev.yaml]\n    prod: [values-prod.yaml]\n'),
  'apps/podinfo/values.yaml': `image: ${version === 'v1' ? args['image-v1'] : version === 'v2' ? args['image-v2'] : UNPULLABLE}\n`,
  'apps/podinfo/values-dev.yaml': 'replicas: 1\n',
  'apps/podinfo/values-prod.yaml': 'replicas: 2\n',
  'apps/podinfo/chart/Chart.yaml': chartYaml('podinfo', { v1: '1.0.0', v2: '2.0.0', v3: '3.0.0' }[version]),
  'apps/podinfo/chart/templates/deployment.yaml': deployment('podinfo'),
  'apps/podinfo/chart/templates/service.yaml': service('podinfo'),
  'apps/podinfo/chart/templates/config.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: podinfo-config\ndata:\n  greeting: "literal {{ `{{ .Values.notRendered }}` }} text"\n  port: "9898"\n',
  ...(version !== 'v1' ? { 'apps/podinfo/chart/templates/extra.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: podinfo-extra\ndata:\n  added: "v2"\n' } : {}),
})

// S12: v1 deploys; v2 changes the ConfigMap and adds a privileged Pod that Pod Security refuses (fast failure). The lab
// harness installs a test-only admission policy that refuses the ConfigMap change back (2 → 1), so the rollback fails.
const blocked = (version) => ({
  'apps/rollback-blocked/openkubes-app.yaml': app('rollback-blocked', LOCAL),
  'apps/rollback-blocked/values.yaml': `image: ${args['image-v1']}\nstep: "${version === 'v1' ? '1' : '2'}"\n`,
  'apps/rollback-blocked/chart/Chart.yaml': chartYaml('rollback-blocked', version === 'v1' ? '1.0.0' : '2.0.0'),
  'apps/rollback-blocked/chart/templates/config.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: blocked-config\ndata:\n  step: {{ .Values.step | quote }}\n',
  'apps/rollback-blocked/chart/templates/deployment.yaml': deployment('rollback-blocked'),
  ...(version !== 'v1' ? { 'apps/rollback-blocked/chart/templates/privileged.yaml': 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: privileged\nspec:\n  containers:\n  - name: app\n    image: {{ .Values.image }}\n    securityContext: { privileged: true }\n' } : {}),
})

// D8 negatives (S6): each is refused at preflight, before any write.
const negative = (name, templates, chartExtra = '', more = {}) => ({
  [`apps/${name}/openkubes-app.yaml`]: app(name, LOCAL),
  [`apps/${name}/values.yaml`]: `image: ${args['image-v1']}\n`,
  [`apps/${name}/chart/Chart.yaml`]: chartYaml(name, '1.0.0', chartExtra),
  ...Object.fromEntries(Object.entries(templates).map(([file, text]) => [`apps/${name}/chart/templates/${file}`, text])),
  ...Object.fromEntries(Object.entries(more).map(([file, text]) => [`apps/${name}/chart/${file}`, text])),
})
const negatives = {
  ...negative('neg-secret', { 'secret.yaml': 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: neg\ntype: Opaque\n' }),
  ...negative('neg-hook', { 'job.yaml': `apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: neg-hook\n  annotations: { "helm.sh/hook": pre-install }\nspec:\n  template:\n    spec:\n      restartPolicy: Never\n      containers:\n      - name: app\n        image: {{ .Values.image }}\n` }),
  ...negative('neg-lookup', { 'config.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: neg-lookup\ndata:\n  found: {{ (lookup "v1" "Namespace" "" "default").metadata.name | default "none" | quote }}\n' }),
  ...negative('neg-serviceaccount', { 'sa.yaml': 'apiVersion: v1\nkind: ServiceAccount\nmetadata:\n  name: neg\n' }),
  ...negative('neg-clusterrole', { 'role.yaml': 'apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata:\n  name: neg-catalog-fixture\nrules: []\n' }),
  ...negative('neg-other-namespace', { 'config.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: neg\n  namespace: team-c\ndata: {}\n' }),
  ...negative('neg-claim-template', { 'sts.yaml': `apiVersion: apps/v1\nkind: StatefulSet\nmetadata:\n  name: neg\nspec:\n  serviceName: neg\n  selector: { matchLabels: { app: neg } }\n  template:\n    metadata: { labels: { app: neg } }\n    spec:\n      containers:\n      - name: app\n        image: {{ .Values.image }}\n  volumeClaimTemplates:\n  - metadata: { name: data }\n    spec: { accessModes: [ReadWriteOnce], resources: { requests: { storage: 1Gi } } }\n` }),
  ...negative('neg-ephemeral-volume', { 'deployment.yaml': deployment('neg', '{{ .Values.image }}', '        volumeMounts: [{ name: scratch, mountPath: /scratch }]\n      volumes:\n      - name: scratch\n        ephemeral:\n          volumeClaimTemplate:\n            spec: { accessModes: [ReadWriteOnce], resources: { requests: { storage: 1Gi } } }\n') }),
  ...negative('neg-undeclared-dependency', { 'config.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: neg\ndata: {}\n' }, 'dependencies:\n- name: redis\n  version: 1.0.0\n  repository: https://charts.example.test\n'),
  ...negative('neg-duplicate', { 'a.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: same\ndata: { a: "1" }\n', 'b.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: same\ndata: { b: "2" }\n' }),
  ...negative('neg-resource-policy', { 'config.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: neg\n  annotations: { "helm.sh/resource-policy": keep }\ndata: {}\n' }),
  ...negative('neg-crds-subchart', { 'config.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: neg\ndata: {}\n' }, 'dependencies:\n- name: sub\n  version: 1.0.0\n', {
    'charts/sub/Chart.yaml': chartYaml('sub', '1.0.0'), 'charts/sub/crds/widgets.yaml': 'apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata:\n  name: widgets.fixture.example.test\n' }),
  ...negative('upstream-extra-permissions', { 'deployment.yaml': deployment('upstream'), 'pdb.yaml': 'apiVersion: policy/v1\nkind: PodDisruptionBudget\nmetadata:\n  name: upstream\nspec:\n  maxUnavailable: 1\n  selector: { matchLabels: { app: upstream } }\n',
    'ingress.yaml': 'apiVersion: networking.k8s.io/v1\nkind: Ingress\nmetadata:\n  name: upstream\nspec:\n  defaultBackend: { service: { name: upstream, port: { number: 9898 } } }\n' }),
}

// External charts (S23): an Editor-compatible chart via HTTPS and via OCI, and negatives via HTTPS.
function tar(entries) {
  const blocks = []
  for (const { name, data = '', type = '0' } of entries) {
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const header = Buffer.alloc(512)
    header.write(name.slice(0, 100), 0); header.write(type === '5' ? '0000755\0' : '0000644\0', 100)
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124); header.write('15104000000\0', 136)
    header.write('        ', 148); header.write(type, 156); header.write('ustar\0', 257); header.write('00', 263)
    let sum = 0
    for (const byte of header) sum += byte
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks), { level: 9 })
}
const chartArchive = (name, version, files) => tar([{ name: `${name}/`, type: '5' }, { name: `${name}/Chart.yaml`, data: chartYaml(name, version) },
  ...Object.entries(files).map(([path, data]) => ({ name: `${name}/${path}`, data }))])
const extFiles = { 'values.yaml': `image: ${args['image-v1']}\n`, 'templates/deployment.yaml': deployment('ext'), 'templates/service.yaml': service('ext') }
const ext = chartArchive('ext-podinfo', '1.0.0', extFiles)
const escape = tar([{ name: 'escape/', type: '5' }, { name: 'escape/Chart.yaml', data: chartYaml('escape', '1.0.0') }, { name: 'escape/../../outside.yaml', data: 'x: 1\n' }])
// Incompressible (a hash chain), so the archive itself exceeds the 10 MiB download bound.
const noise = (bytes) => { const parts = []; let block = Buffer.from('seed'); for (let size = 0; size < bytes; size += 32) parts.push(block = createHash('sha256').update(block).digest()); return Buffer.concat(parts) }
const oversized = chartArchive('oversized', '1.0.0', { 'files/blob.bin': noise(11 * 1024 * 1024) })
const charts = { 'ext-podinfo-1.0.0.tgz': ext, 'escape-1.0.0.tgz': escape, 'oversized-1.0.0.tgz': oversized }
const index = `apiVersion: v1\nentries:\n${[['ext-podinfo', 'ext-podinfo-1.0.0.tgz'], ['escape', 'escape-1.0.0.tgz'], ['oversized', 'oversized-1.0.0.tgz']]
  .map(([name, file]) => `  ${name}:\n  - name: ${name}\n    version: 1.0.0\n    urls: [${file}]\n    digest: ${sha256(charts[file]).slice(7)}\n`).join('')}\n`
const redirectIndex = 'apiVersion: v1\nentries:\n  ext-podinfo:\n  - name: ext-podinfo\n    version: 1.0.0\n    urls: [https://other.invalid/ext-podinfo-1.0.0.tgz]\n'
write(join(OUT, 'charts'), { 'index.yaml': index, 'redirect/index.yaml': redirectIndex })
for (const [file, data] of Object.entries(charts)) writeFileSync(join(OUT, 'charts', file), data)

const config = Buffer.from(JSON.stringify({ apiVersion: 'v2', name: 'ext-podinfo', version: '1.0.0', appVersion: '1.0.0' }))
const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
  config: { mediaType: 'application/vnd.cncf.helm.config.v1+json', digest: sha256(config), size: config.length },
  layers: [{ mediaType: 'application/vnd.cncf.helm.chart.content.v1.tar+gzip', digest: sha256(ext), size: ext.length }] }))
write(join(OUT, 'oci'), { [`charts/ext-podinfo/manifests/${sha256(manifest)}`]: manifest, [`charts/ext-podinfo/manifests/1.0.0`]: manifest,
  [`charts/ext-podinfo/blobs/${sha256(config)}`]: config, [`charts/ext-podinfo/blobs/${sha256(ext)}`]: ext })

const external = (name, repository, chart, digest) => ({ [`apps/${name}/openkubes-app.yaml`]: app(name,
  `    external:\n      repository: ${repository}\n      name: ${chart}\n      version: 1.0.0\n      digest: ${digest}`), [`apps/${name}/values.yaml`]: 'replicas: 1\n' })
const externals = {
  ...external('ext-https', `https://${HOST}/charts`, 'ext-podinfo', sha256(ext)),
  ...external('ext-oci', `oci://${HOST}/charts`, 'ext-podinfo', sha256(manifest)),
  ...external('ext-wrong-digest', `https://${HOST}/charts`, 'ext-podinfo', `sha256:${'1'.repeat(64)}`),
  ...external('ext-redirect', `https://${HOST}/charts/redirect`, 'ext-podinfo', sha256(ext)),
  ...external('neg-path-escape', `https://${HOST}/charts`, 'escape', sha256(escape)),
  ...external('neg-oversized', `https://${HOST}/charts`, 'oversized', sha256(oversized)),
}

// Git: one work tree, three tagged commits, then a bare clone for smart HTTP.
mkdirSync(join(OUT, 'work'))
git('init', '-q', '-b', 'main')
const commit = (version) => {
  write(join(OUT, 'work'), { 'README.md': '# App Catalog M2 lab fixture\n\nTest data only.\n', ...podinfo(version), ...blocked(version), ...negatives, ...externals })
  if (version === 'v1') {
    write(join(OUT, 'work'), negative('neg-symlink', { 'config.yaml': 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: neg\ndata: {}\n' }))
    symlinkSync('config.yaml', join(OUT, 'work', 'apps/neg-symlink/chart/templates/link.yaml'))
  }
  git('add', '-A')
  git('commit', '-q', '-m', `fixture ${version}`)
  git('tag', version)
  return git('rev-parse', 'HEAD')
}
const commits = { v1: commit('v1'), v2: commit('v2'), v3: commit('v3') }
git('clone', '-q', '--bare', join(OUT, 'work'), join(OUT, 'catalog.git'))
const trees = Object.fromEntries(Object.entries(commits).map(([tag, sha]) => [tag, git('rev-parse', `${sha}:apps/podinfo`)]))
const result = { host: HOST, commits, podinfoTrees: trees, images: { v1: args['image-v1'], v2: args['image-v2'], unpullable: UNPULLABLE },
  charts: Object.fromEntries(Object.entries(charts).map(([file, data]) => [file, { digest: sha256(data), bytes: data.length }])),
  oci: { manifest: sha256(manifest), layer: sha256(ext) } }
writeFileSync(join(OUT, 'fixture.json'), `${JSON.stringify(result, null, 2)}\n`)
console.log(JSON.stringify(result, null, 2))
