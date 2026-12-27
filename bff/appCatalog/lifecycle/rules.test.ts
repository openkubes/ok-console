import { describe, expect, it } from 'vitest'
import { DEFAULT_PROTECTED_NAMESPACES } from '../../accessAssignments/protectedNamespaces.mjs'
import { parseManifest } from './manifest.mjs'
import { checkChartFiles, checkRendering, EDITOR_WRITABLE } from './rules.mjs'

const RESOURCES: Record<string, { resource: string, namespaced: boolean }> = {
  '/Pod': { resource: 'pods', namespaced: true }, '/Service': { resource: 'services', namespaced: true },
  '/ConfigMap': { resource: 'configmaps', namespaced: true }, '/Secret': { resource: 'secrets', namespaced: true },
  '/ServiceAccount': { resource: 'serviceaccounts', namespaced: true }, '/PersistentVolumeClaim': { resource: 'persistentvolumeclaims', namespaced: true },
  'apps/Deployment': { resource: 'deployments', namespaced: true }, 'apps/StatefulSet': { resource: 'statefulsets', namespaced: true },
  'batch/CronJob': { resource: 'cronjobs', namespaced: true }, 'networking.k8s.io/Ingress': { resource: 'ingresses', namespaced: true },
  'rbac.authorization.k8s.io/ClusterRole': { resource: 'clusterroles', namespaced: false },
  'autoscaling/HorizontalPodAutoscaler': { resource: 'horizontalpodautoscalers', namespaced: true },
}
const resolve = ({ group, kind }: { group: string, kind: string }) => RESOURCES[`${group}/${kind}`] ?? null
const check = (manifest: string) => checkRendering(parseManifest(manifest, 'team-a'), { targetNamespace: 'team-a', protectedNamespaces: DEFAULT_PROTECTED_NAMESPACES, resolve })
const obj = (apiVersion: string, kind: string, name: string, extra = '') => `---\napiVersion: ${apiVersion}\nkind: ${kind}\nmetadata:\n  name: ${name}\n${extra}`

describe('Editor allowlist', () => {
  it('is derived from the Editor write rules without subresources or Secrets', () => {
    expect([...EDITOR_WRITABLE].sort()).toEqual(['/configmaps', '/pods', '/services', 'apps/daemonsets', 'apps/deployments',
      'apps/replicasets', 'apps/statefulsets', 'autoscaling/horizontalpodautoscalers', 'batch/cronjobs', 'batch/jobs'])
  })
})

describe('rendering checks', () => {
  it('accepts a plain Deployment, Service, ConfigMap and HPA in the target namespace', () => {
    const result = check(obj('apps/v1', 'Deployment', 'web', 'spec:\n  template:\n    spec:\n      containers: []\n') + obj('v1', 'Service', 'web') +
      obj('v1', 'ConfigMap', 'web', '  namespace: team-a\n') + obj('autoscaling/v2', 'HorizontalPodAutoscaler', 'web'))
    expect(result.problems).toEqual([])
    expect(result.objects).toHaveLength(4)
  })
  it.each([
    ['Secret object', obj('v1', 'Secret', 's'), /Secret objects are not supported/],
    ['ServiceAccount', obj('v1', 'ServiceAccount', 'sa'), /not writable for Editors/],
    ['ClusterRole', obj('rbac.authorization.k8s.io/v1', 'ClusterRole', 'cr'), /cluster-scoped/],
    ['Ingress', obj('networking.k8s.io/v1', 'Ingress', 'i'), /not writable for Editors/],
    ['PVC', obj('v1', 'PersistentVolumeClaim', 'p'), /not writable for Editors/],
    ['unknown kind', obj('example.com/v1', 'Widget', 'w'), /unknown to the cluster/],
    ['other namespace', obj('v1', 'ConfigMap', 'c', '  namespace: team-c\n'), /only team-a is allowed/],
    ['install hook', obj('v1', 'ConfigMap', 'c', '  annotations:\n    helm.sh/hook: pre-install\n'), /Helm hook/],
    ['mixed test hook', obj('v1', 'Pod', 'p', '  annotations:\n    helm.sh/hook: test,post-install\n'), /Helm hook/],
    ['resource policy', obj('v1', 'ConfigMap', 'c', '  annotations:\n    helm.sh/resource-policy: keep\n'), /resource-policy/],
    ['claim template', obj('apps/v1', 'StatefulSet', 'db', 'spec:\n  volumeClaimTemplates:\n  - metadata: { name: data }\n'), /volumeClaimTemplates/],
    ['ephemeral volume', obj('batch/v1', 'CronJob', 'j', 'spec:\n  jobTemplate:\n    spec:\n      template:\n        spec:\n          volumes:\n          - name: scratch\n            ephemeral: {}\n'), /generic ephemeral volume/],
  ])('refuses %s', (_label, manifest, reason) => {
    const result = check(manifest)
    expect(result.problems.join(' ')).toMatch(reason)
  })
  it('removes test hooks and keeps them out of the object set', () => {
    const result = check(obj('v1', 'Pod', 'probe', '  annotations:\n    helm.sh/hook: test\n') + obj('v1', 'ConfigMap', 'c'))
    expect(result.problems).toEqual([])
    expect(result.removed.map(item => item.identity.name)).toEqual(['probe'])
    expect(result.objects.map(item => item.identity.name)).toEqual(['c'])
  })
  it('refuses a protected target namespace', () => {
    const result = checkRendering(parseManifest(obj('v1', 'ConfigMap', 'c'), 'kube-system'),
      { targetNamespace: 'kube-system', protectedNamespaces: DEFAULT_PROTECTED_NAMESPACES, resolve })
    expect(result.problems.join(' ')).toMatch(/protected/)
  })
})

describe('chart file checks', () => {
  const chart = (extra: Record<string, string> = {}) => Object.fromEntries(Object.entries({ 'Chart.yaml': 'apiVersion: v2\nname: app\nversion: 1.0.0\n',
    'templates/cm.yaml': 'kind: ConfigMap\n', ...extra }).map(([key, value]) => [key, Buffer.from(value)]))
  it('accepts a plain chart', () => { expect(checkChartFiles(chart())).toEqual([]) })
  it('refuses crds/ in the chart and in vendored subcharts', () => {
    expect(checkChartFiles(chart({ 'crds/a.yaml': 'x' })).join(' ')).toMatch(/crds\//)
    expect(checkChartFiles(chart({ 'Chart.yaml': 'apiVersion: v2\nname: app\nversion: 1.0.0\ndependencies:\n- name: sub\n',
      'charts/sub/Chart.yaml': 'apiVersion: v2\nname: sub\nversion: 1.0.0\n', 'charts/sub/crds/b.yaml': 'x' })).join(' ')).toMatch(/Subchart charts\/sub has a crds/)
  })
  it('refuses lookup in templates, including multi-line actions and subcharts', () => {
    expect(checkChartFiles(chart({ 'templates/x.yaml': '{{- $s := (lookup "v1" "Secret" "ns" "name") }}' })).join(' ')).toMatch(/uses lookup/)
    expect(checkChartFiles(chart({ 'templates/_h.tpl': '{{- define "x" -}}\n{{ $a :=\n  lookup "v1" "Pod" "" "" }}{{ end }}' })).join(' ')).toMatch(/uses lookup/)
    expect(checkChartFiles(chart({ 'templates/notes.txt': 'see the lookup table in the docs' }))).toEqual([])
  })
  it('refuses undeclared or unvendored dependencies', () => {
    expect(checkChartFiles(chart({ 'Chart.yaml': 'apiVersion: v2\nname: app\nversion: 1.0.0\ndependencies:\n- name: redis\n  repository: https://example.invalid\n' })).join(' '))
      .toMatch(/dependency redis that is not vendored/)
  })
  it('refuses a chart without Chart.yaml', () => {
    expect(checkChartFiles({ 'templates/a.yaml': Buffer.from('x') })).toEqual(['The chart has no Chart.yaml.'])
  })
})
