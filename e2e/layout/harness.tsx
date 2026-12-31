// Responsive layout harness (served by Vite for e2e/layout.spec.ts only; never part of the product build).
// It mounts the real form components with the real Console stylesheets inside the Console shell markup, so layout
// checks see the same content widths as the Users and Register pages, in the default appearance (solar). Data is fixed; no server is contacted.
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { AccessAssignments } from '../../src/identity/AccessAssignments'
import type { AssignmentList, Directory, LocalUser } from '../../src/identity/localUsersClient'
import { RegisterObservedCluster } from '../../src/enrollment/RegisterObservedCluster'
import ObjectStorage from '../../src/addons/objectStorage/ObjectStorage'
import { platformFixture } from '../../src/data/fixtures'
import '../../src/styles.css'
import '../../src/ui/ui.css'
import '../../src/identity/localUsers.css'

const users: LocalUser[] = [
  { id: '00000000-0000-4000-8000-000000000001', username: 'root', enabled: true, administrator: true, superAdmin: true, resetPending: false },
  { id: '00000000-0000-4000-8000-000000000002', username: 'platform-operator-with-a-long-name', enabled: true, administrator: false, resetPending: false },
]
const directory: Directory = { localAccounts: [], federated: [{ identityId: 'kc-1', displayName: 'Federated Operator', providerId: 'keycloak', permissions: [], kubernetesAccounts: [] }] }
const list: AssignmentList = { assignments: [], protectedNamespaces: ['kube-system', 'openkubes-*'], clusters: [
  { clusterId: 'cluster-local', clusterName: 'local', writer: 'Ready', levels: ['Viewer', 'Editor'], fullAdministration: false, namespaces: [
    { name: 'default', editor: false, editorReason: 'pod-security-not-restricted' }, { name: 'demo', editor: true },
    { name: 'team-a-payments-production', editor: true }, { name: 'team-b', editor: true }, { name: 'observability', editor: false, editorReason: 'pod-security-not-restricted' }] },
  { clusterId: 'cluster-edge-frankfurt-1', clusterName: 'edge-frankfurt-1', writer: 'Ready', levels: ['Viewer', 'Editor'], fullAdministration: false, namespaces: [{ name: 'default', editor: true }] }] }
const client = { assignments: async () => list, assign: async () => ({ assignments: [], applied: true }),
  revokeAssignment: async () => ({ revoked: true }), revokeCredential: async () => ({ credentials: [] }) } as never

const routes = window.location.hash === '#register-routes' ? [{ id: 'edge', clusterName: 'edge' }] : []
const outbound = { environmentId: 'lab', receiverUrl: 'https://console.example.test:30789/api/cluster-connection/v0alpha1/observations',
  namespace: 'openkubes-observer', producer: { version: '0.9.0' }, connections: [] }
// OK-293 D2: the Object Storage overview with the RustFS 1.1.0 build stamp as observed (#object-storage), or with two
// servers on different builds, which the BFF reports joined (#object-storage-mixed).
const stamp = '2026-12-18T21:25:00+08:00@6fcef9a75'
const objectStorage = { schema: 'openkubes.object-storage/v1alpha1', provider: 'RustFS', observedAt: '2026-12-30T23:29:02.872Z',
  health: { status: 'Ready' },
  server: { status: 'observed', version: window.location.hash === '#object-storage-mixed' ? `${stamp}, 2026-12-01T10:00:00Z@abcdef1` : stamp,
    uptimeSeconds: 869, servers: { total: 1, online: 1 }, drives: { total: 1, online: 1, offline: 0 } },
  capacity: { status: 'observed', totalBytes: 99701784576, usedBytes: 75140984832, freeBytes: 24560799744 },
  usage: { status: 'observed', lastUpdate: '2026-12-30T23:23:23.000Z', complete: true, bucketCount: 2, objects: 440, bytes: 254345216 },
  buckets: { status: 'observed', truncated: false, unrecognized: 0, items: [
    { name: 'analytics-events', sizeBytes: 1635778, objects: 400, quota: { status: 'observed', bytes: 268435456, type: 'Hard' } },
    { name: 'archive-cold', sizeBytes: 0, objects: 0, quota: { status: 'none' } }] } }
const answer = window.location.hash.startsWith('#object-storage') ? { data: objectStorage } : { routes, outbound }
window.fetch = async () => new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } })

const view = window.location.hash === '#assign'
  ? <div className="local-users"><AccessAssignments client={client} users={users} directory={directory} onSessionEnded={() => {}}/></div>
  : window.location.hash.startsWith('#object-storage')
    ? <ObjectStorage data={platformFixture} generation={0} onSessionEnded={() => {}}/>
    : <RegisterObservedCluster openRegisteredCluster={async () => {}}/>
createRoot(document.getElementById('root')!).render(<StrictMode>
  <div className="app-shell" data-ui="solar"><aside className="sidebar" aria-label="Navigation"/>
    <div className="main-column"><main id="main-content" className="content">{view}</main></div></div>
</StrictMode>)
