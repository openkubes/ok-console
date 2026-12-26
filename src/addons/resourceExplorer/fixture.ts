import type { NodeItem, ObservedResourceInventory } from '../../../bff/resourceInventory.mjs'

// A complete, closed openkubes.resource-inventory/v1 sample covering all nineteen kinds with derivable relationships:
// Deployment → ReplicaSet → Pod, CronJob → Job → Pod, StatefulSet → Pod, DaemonSet → Pod, Service selector → Pods,
// Ingress → Service, HorizontalPodAutoscaler → Deployment, PodDisruptionBudget and NetworkPolicy selectors → Pods,
// PersistentVolume → claim, StorageClasses, and Events about Pods and Deployments. Used by fixture mode, unit tests and e2e.
// Only contract fields: no spec, annotations, env, command, volumes, probes, messages or Pod IPs.
const at = (observedAt: string, minutes: number) => new Date(Date.parse(observedAt) - minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')

export function resourceInventoryFixture(clusterId = 'cluster-ok-shared', observedAt = '2026-12-25T10:00:00Z'): ObservedResourceInventory {
  const created = (minutes: number) => at(observedAt, minutes)
  const owner = (kind: string, name: string) => [{ kind, name, uid: `${name}-uid` }]
  const pod = (namespace: string, name: string, owners: { kind: string, name: string, uid: string }[], labels: Record<string, string>,
    state: { phase?: 'Running' | 'Pending' | 'Succeeded' | 'Failed', ready?: boolean, restarts?: number, reason?: string | null, image: string, node?: string }) => ({
    name, namespace, uid: `${name}-uid`, createdAt: created(90), labels, ownerRefs: owners,
    phase: state.phase ?? 'Running', ready: state.ready === false ? 'False' as const : 'True' as const, nodeName: 'node' in state ? state.node ?? null : 'worker-1', qosClass: 'Burstable' as const,
    restarts: state.restarts ?? 0,
    containers: [{ name: 'app', image: state.image, ready: state.ready ?? true, restarts: state.restarts ?? 0,
      state: state.phase === 'Succeeded' ? 'terminated' as const : state.ready === false ? 'waiting' as const : 'running' as const,
      reason: state.reason ?? (state.phase === 'Succeeded' ? 'Completed' : null) }],
  })
  const observed = <T,>(items: T[], truncated = false) => ({ status: 'observed' as const, truncated, items })
  return {
    schema: 'openkubes.resource-inventory/v1', clusterId, status: 'observed', observedAt,
    kinds: {
      nodes: observed<NodeItem>([
        { name: 'control-plane-1', uid: 'control-plane-1-uid', createdAt: created(20_000), labels: { 'kubernetes.io/arch': 'amd64', 'node-role.kubernetes.io/control-plane': '' },
          ownerRefs: [], ready: 'True', unschedulable: false, roles: ['control-plane'], kubeletVersion: 'v1.32.6', osImage: 'Talos (v1.9.2)',
          architecture: 'amd64', capacity: { cpu: '4', memory: '16Gi', pods: '110' }, allocatable: { cpu: '3800m', memory: '15Gi', pods: '110' },
          conditions: [{ type: 'Ready', status: 'True' }, { type: 'MemoryPressure', status: 'False' }, { type: 'DiskPressure', status: 'False' }, { type: 'PIDPressure', status: 'False' }],
          taintCount: 1 },
        { name: 'worker-1', uid: 'worker-1-uid', createdAt: created(19_000), labels: { 'kubernetes.io/arch': 'amd64' },
          ownerRefs: [], ready: 'True', unschedulable: false, roles: ['worker'], kubeletVersion: 'v1.32.6', osImage: 'Talos (v1.9.2)',
          architecture: 'amd64', capacity: { cpu: '8', memory: '32Gi', pods: '110' }, allocatable: { cpu: '7800m', memory: '31Gi', pods: '110' },
          conditions: [{ type: 'Ready', status: 'True' }, { type: 'MemoryPressure', status: 'True' }, { type: 'DiskPressure', status: 'False' }, { type: 'PIDPressure', status: 'False' }],
          taintCount: 0 },
        { name: 'worker-2', uid: 'worker-2-uid', createdAt: created(19_000), labels: { 'kubernetes.io/arch': 'arm64' },
          ownerRefs: [], ready: 'Unknown', unschedulable: true, roles: ['worker'], kubeletVersion: 'v1.32.5', osImage: 'Talos (v1.9.1)',
          architecture: 'arm64', capacity: { cpu: '8', memory: '32Gi', pods: '110' }, allocatable: { cpu: '7800m', memory: '31Gi', pods: '110' },
          conditions: [{ type: 'Ready', status: 'Unknown' }], taintCount: 2 },
      ]),
      namespaces: observed(['demo', 'shop', 'batch'].map((name, index) => ({
        name, uid: `${name}-ns-uid`, createdAt: created(10_000 - index), labels: { 'kubernetes.io/metadata.name': name }, ownerRefs: [], phase: 'Active' as const,
      }))),
      pods: observed([
        pod('demo', 'web-7c9d5-abcde', owner('ReplicaSet', 'web-7c9d5'), { app: 'web', 'pod-template-hash': '7c9d5' }, { image: 'ghcr.io/openkubes/demo-web:1.4.2' }),
        pod('demo', 'web-7c9d5-fghij', owner('ReplicaSet', 'web-7c9d5'), { app: 'web', 'pod-template-hash': '7c9d5' }, { image: 'ghcr.io/openkubes/demo-web:1.4.2', node: 'worker-2' }),
        pod('demo', 'db-0', owner('StatefulSet', 'db'), { app: 'db' }, { image: 'docker.io/library/postgres:17.2' }),
        pod('shop', 'api-5f6b8-kq2xz', owner('ReplicaSet', 'api-5f6b8'), { app: 'api', 'pod-template-hash': '5f6b8' },
          { image: 'ghcr.io/openkubes/demo-api:0.9.0', ready: false, restarts: 7, reason: 'CrashLoopBackOff' }),
        pod('shop', 'node-agent-x7k2p', owner('DaemonSet', 'node-agent'), { app: 'node-agent' }, { image: 'ghcr.io/openkubes/node-agent:2.1.0', node: 'worker-1' }),
        pod('batch', 'nightly-report-29012400-xk2mt', owner('Job', 'nightly-report-29012400'), { 'job-name': 'nightly-report-29012400' },
          { image: 'ghcr.io/openkubes/report:3.0.1', phase: 'Succeeded', ready: false }),
        pod('batch', 'reindex-pv8qd', [], { app: 'reindex' }, { image: 'ghcr.io/openkubes/reindex:1.0.0', phase: 'Pending', ready: false, reason: 'ContainerCreating', node: undefined }),
      ]),
      deployments: observed([
        { name: 'web', namespace: 'demo', uid: 'web-uid', createdAt: created(900), labels: { app: 'web' }, ownerRefs: [],
          replicas: { desired: 2, ready: 2, available: 2, updated: 2 }, strategy: 'RollingUpdate',
          conditions: [{ type: 'Available', status: 'True', reason: 'MinimumReplicasAvailable' }, { type: 'Progressing', status: 'True', reason: 'NewReplicaSetAvailable' }] },
        { name: 'api', namespace: 'shop', uid: 'api-uid', createdAt: created(600), labels: { app: 'api' }, ownerRefs: [],
          replicas: { desired: 1, ready: 0, available: 0, updated: 1 }, strategy: 'RollingUpdate',
          conditions: [{ type: 'Available', status: 'False', reason: 'MinimumReplicasUnavailable' }, { type: 'Progressing', status: 'True', reason: 'ReplicaSetUpdated' }] },
      ]),
      replicasets: observed([
        { name: 'web-7c9d5', namespace: 'demo', uid: 'web-7c9d5-uid', createdAt: created(900), labels: { app: 'web', 'pod-template-hash': '7c9d5' },
          ownerRefs: owner('Deployment', 'web'), replicas: { desired: 2, ready: 2, available: 2 } },
        { name: 'api-5f6b8', namespace: 'shop', uid: 'api-5f6b8-uid', createdAt: created(600), labels: { app: 'api', 'pod-template-hash': '5f6b8' },
          ownerRefs: owner('Deployment', 'api'), replicas: { desired: 1, ready: 0, available: 0 } },
      ]),
      statefulsets: observed([
        { name: 'db', namespace: 'demo', uid: 'db-uid', createdAt: created(1200), labels: { app: 'db' }, ownerRefs: [],
          replicas: { desired: 1, ready: 1, current: 1, updated: 1 }, serviceName: 'db' },
      ]),
      daemonsets: observed([
        { name: 'node-agent', namespace: 'shop', uid: 'node-agent-uid', createdAt: created(5000), labels: { app: 'node-agent' }, ownerRefs: [],
          scheduled: { desired: 2, current: 1, ready: 1, available: 1, misscheduled: 0 } },
      ]),
      services: observed([
        { name: 'web', namespace: 'demo', uid: 'web-svc-uid', createdAt: created(900), labels: { app: 'web' }, ownerRefs: [], type: 'LoadBalancer',
          clusterIP: '10.96.12.40', ports: [{ name: 'http', port: 80, protocol: 'TCP', targetPort: 8080 }], selector: { app: 'web' }, external: ['203.0.113.10'] },
        { name: 'db', namespace: 'demo', uid: 'db-svc-uid', createdAt: created(1200), labels: { app: 'db' }, ownerRefs: [], type: 'ClusterIP',
          clusterIP: 'None', ports: [{ name: 'postgres', port: 5432, protocol: 'TCP', targetPort: 'postgres' }], selector: { app: 'db' }, external: [] },
        { name: 'api', namespace: 'shop', uid: 'api-svc-uid', createdAt: created(600), labels: { app: 'api' }, ownerRefs: [], type: 'ClusterIP',
          clusterIP: '10.96.40.7', ports: [{ name: 'http', port: 8080, protocol: 'TCP', targetPort: 8080 }], selector: { app: 'api' }, external: [] },
      ]),
      jobs: observed([
        { name: 'nightly-report-29012400', namespace: 'batch', uid: 'nightly-report-29012400-uid', createdAt: created(300), labels: { 'job-name': 'nightly-report-29012400' },
          ownerRefs: owner('CronJob', 'nightly-report'), completions: 1, active: 0, succeeded: 1, failed: 0, startTime: created(300), completionTime: created(296) },
      ]),
      cronjobs: observed([
        { name: 'nightly-report', namespace: 'batch', uid: 'nightly-report-uid', createdAt: created(9000), labels: {}, ownerRefs: [],
          schedule: '0 2 * * *', suspend: false, lastScheduleTime: created(300), active: 0 },
      ]),
      persistentvolumeclaims: observed([
        { name: 'data-db-0', namespace: 'demo', uid: 'data-db-0-uid', createdAt: created(1200), labels: { app: 'db' }, ownerRefs: [],
          phase: 'Bound', storageClass: 'longhorn', capacity: '10Gi', accessModes: ['ReadWriteOnce'] },
      ]),
      events: observed([
        { name: 'api-5f6b8-kq2xz.181a2b3c', namespace: 'shop', uid: 'event-backoff-uid', createdAt: created(30), labels: {}, ownerRefs: [],
          type: 'Warning', reason: 'BackOff', count: 42, lastSeen: created(1), object: { kind: 'Pod', name: 'api-5f6b8-kq2xz', namespace: 'shop' } },
        { name: 'reindex-pv8qd.181a2b3d', namespace: 'batch', uid: 'event-scheduling-uid', createdAt: created(10), labels: {}, ownerRefs: [],
          type: 'Warning', reason: 'FailedScheduling', count: 3, lastSeen: created(2), object: { kind: 'Pod', name: 'reindex-pv8qd', namespace: 'batch' } },
        { name: 'web.181a2b3e', namespace: 'demo', uid: 'event-scaling-uid', createdAt: created(900), labels: {}, ownerRefs: [],
          type: 'Normal', reason: 'ScalingReplicaSet', count: 1, lastSeen: created(899), object: { kind: 'Deployment', name: 'web', namespace: 'demo' } },
      ]),
      ingresses: observed([
        { name: 'web', namespace: 'demo', uid: 'web-ing-uid', createdAt: created(900), labels: { app: 'web' }, ownerRefs: [],
          className: 'nginx', hosts: ['demo.example.com'], services: ['web'], tls: true, external: ['203.0.113.20'] },
        { name: 'api', namespace: 'shop', uid: 'api-ing-uid', createdAt: created(600), labels: { app: 'api' }, ownerRefs: [],
          className: 'nginx', hosts: ['api.example.com'], services: ['api'], tls: false, external: ['203.0.113.20'] },
      ]),
      networkpolicies: observed([
        { name: 'default-deny-ingress', namespace: 'demo', uid: 'demo-deny-uid', createdAt: created(1300), labels: {}, ownerRefs: [],
          podSelector: {} as Record<string, string>, selectorExpressions: 0, policyTypes: ['Ingress' as const], ingressRules: 0, egressRules: null },
        { name: 'allow-web', namespace: 'demo', uid: 'allow-web-uid', createdAt: created(900), labels: {}, ownerRefs: [],
          podSelector: { app: 'web' }, selectorExpressions: 0, policyTypes: ['Ingress'], ingressRules: 1, egressRules: null },
      ]),
      horizontalpodautoscalers: observed([
        { name: 'web', namespace: 'demo', uid: 'web-hpa-uid', createdAt: created(900), labels: {}, ownerRefs: [],
          target: { kind: 'Deployment', name: 'web' }, minReplicas: 2, maxReplicas: 5, currentReplicas: 2, desiredReplicas: 2,
          conditions: [{ type: 'AbleToScale', status: 'True' }, { type: 'ScalingActive', status: 'True' }, { type: 'ScalingLimited', status: 'False' }] },
      ]),
      poddisruptionbudgets: observed([
        { name: 'db', namespace: 'demo', uid: 'db-pdb-uid', createdAt: created(1200), labels: { app: 'db' }, ownerRefs: [],
          selector: { app: 'db' }, selectorExpressions: 0, minAvailable: '1', maxUnavailable: null,
          currentHealthy: 1, desiredHealthy: 1, disruptionsAllowed: 0, expectedPods: 1 },
      ]),
      serviceaccounts: observed([
        ...['demo', 'shop', 'batch'].map((namespace, index) => ({ name: 'default', namespace, uid: `${namespace}-default-sa-uid`, createdAt: created(10_000 - index),
          labels: {}, ownerRefs: [], automountToken: null })),
        { name: 'web', namespace: 'demo', uid: 'web-sa-uid', createdAt: created(900), labels: { app: 'web' }, ownerRefs: [], automountToken: false },
      ]),
      persistentvolumes: observed([
        { name: 'pvc-data-db-0', uid: 'pvc-data-db-0-pv-uid', createdAt: created(1200), labels: {}, ownerRefs: [], phase: 'Bound', capacity: '10Gi',
          accessModes: ['ReadWriteOnce'], reclaimPolicy: 'Delete', storageClass: 'longhorn', volumeMode: 'Filesystem', claim: { namespace: 'demo', name: 'data-db-0' } },
      ]),
      storageclasses: observed([
        { name: 'longhorn', uid: 'longhorn-sc-uid', createdAt: created(20_000), labels: {}, ownerRefs: [], provisioner: 'driver.longhorn.io',
          reclaimPolicy: 'Delete', volumeBindingMode: 'Immediate', allowVolumeExpansion: true, isDefault: true },
        { name: 'local-path', uid: 'local-path-sc-uid', createdAt: created(20_000), labels: {}, ownerRefs: [], provisioner: 'rancher.io/local-path',
          reclaimPolicy: 'Delete', volumeBindingMode: 'WaitForFirstConsumer', allowVolumeExpansion: false, isDefault: false },
      ]),
    },
  }
}
