// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'

const chart = fileURLToPath(new URL('./openkubes-console', import.meta.url))
const env = { ...process.env, KUBECONFIG: '/dev/null', HELM_KUBECONTEXT: '' }
const available = spawnSync('helm', ['version', '--short'], { env }).status === 0
const render = (registration: object) => spawnSync('helm', ['template', 'lab', chart, '-f', '-'], {
  input: JSON.stringify({ registration: { enabled: true, ...registration } }), env, encoding: 'utf8', timeout: 20000,
})
const route = {
  id: 'mgmt', clusterName: 'management', namespace: 'private-observer',
  endpoint: 'https://mgmt.internal:8443/api/console-observed-state/v0alpha2',
  expectedClusterUid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  existingSecret: 'mgmt-client', clientIdentity: 'spiffe://lab.test/console',
  ingressPeers: [{ ipBlock: { cidr: '10.20.30.40/32' } }],
}
const target = { ...route, id: 'edge', clusterName: 'edge', endpoint: route.endpoint.replace('mgmt', 'edge'),
  existingSecret: 'edge-client', expectedClusterUid: 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee', stableEvidenceId: 'original-edge',
  workloadInventory: { team: ['web'] }, vmInventory: { namespaces: ['machines'] } }
const binding = { sourceRouteId: 'mgmt', targetRouteId: 'edge', namespace: 'fleet', name: 'edge',
  uid: 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee' }
const outbound = { url: 'https://receiver.internal/api/cluster-connection/v0alpha1/observations' }
function resources(config: object) {
  const result = render(config)
  expect(result.status, result.stderr).toBe(0)
  const docs = yaml.loadAll(result.stdout) as Array<{kind: string, metadata: {name: string}, data: Record<string, string>,
    spec: { template: {spec: {volumes: unknown[], containers: {volumeMounts: unknown[], ports: unknown[]}[]}} }}>
  const find = (kind: string, name: string) => docs.find(d => d.kind === kind && d.metadata.name === name)
  const json = find('ConfigMap', 'lab-console-enrollment')!.data['enrollment.json']
  return { config: JSON.parse(json), pod: find('Deployment', 'lab-console')!.spec.template.spec,
    policy: JSON.stringify(find('NetworkPolicy', 'lab-console')), receiver: find('Service', 'lab-console-receiver') }
}

describe.skipIf(!available && !process.env.CI)('optional private Pull registration', () => {
  it('mounts only the three client files read-only and opens no receiver for Pull alone', () => {
    const { config, pod, policy, receiver } = resources({ pull: { routes: [route] } })
    expect(receiver).toBeUndefined()
    expect(config.outbound).toBeUndefined()
    expect(policy).not.toContain('8789')
    expect(JSON.stringify(pod.containers[0].ports)).not.toContain('receiver')
    const dir = '/run/secrets/ok-console/pull/0'
    expect(pod.volumes).toContainEqual({ name: 'pull-0', secret: { secretName: 'mgmt-client', defaultMode: 0o440,
      items: ['ca.crt', 'tls.crt', 'tls.key'].map(key => ({ key, path: key })) } })
    expect(pod.containers[0].volumeMounts).toContainEqual({ name: 'pull-0', mountPath: dir, readOnly: true })
    expect(config.routes[0]).toMatchObject({ clientCaFile: dir + '/ca.crt', clientCertificateFile: dir + '/tls.crt',
      clientKeyFile: dir + '/tls.key', expectedClusterUid: route.expectedClusterUid, clientIdentity: route.clientIdentity })
    expect(config.routes[0]).not.toHaveProperty('existingSecret')
  })
  it('keeps the Outbound contract and lifecycle mapping with both methods enabled', () => {
    const { config, receiver, policy } = resources({ outbound, pull: { routes: [route, target], lifecycleBindings: [binding] } })
    expect(config.outbound).toEqual(resources({ outbound }).config.outbound)
    expect(receiver).toBeDefined()
    expect(policy).toContain('8789')
    expect(config.lifecycleBindings).toEqual([binding])
    expect(config.routes[1]).toMatchObject({ stableEvidenceId: target.stableEvidenceId, vmInventory: target.vmInventory,
      workloadInventory: target.workloadInventory, clientKeyFile: '/run/secrets/ok-console/pull/1/tls.key' })
  })
  it.each([
    { expectedClusterUid: '' }, { endpoint: 'http://example.test/' }, { clientIdentity: '' }, { existingSecret: '' },
    { clientKeyFile: '/tmp/other' }, { ingressPeers: [{}] }, { ingressPeers: [{ ipBlock: { cidr: '0.0.0.0/0' } }] },
    { vmInventory: { namespaces: ['a', 'a'] } }, { workloadInventory: { ns: [] } },
  ])('rejects invalid private configuration %j', patch => {
    const result = render({ pull: { routes: [{ ...route, ...patch }] } })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Pull')
  })
  it('rejects ambiguous routes and lifecycle links', () => {
    for (const patch of [{ id: route.id }, { expectedClusterUid: route.expectedClusterUid }, { endpoint: route.endpoint }]) {
      expect(render({ pull: { routes: [route, { ...target, ...patch }] } }).stderr).toContain('duplicate Pull')
    }
    expect(render({ pull: { routes: [route], lifecycleBindings: [binding] } }).stderr).toContain('distinct Pull')
  })
})
