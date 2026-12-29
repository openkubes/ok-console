// Isolated test composition only. Real Git over loopback, recorded Console Producer
// envelope with a test Deployment, simulated session and Kubernetes review responses.
import { readFileSync, rmSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { createRepository, startGitServer } from '../bff/gitConnector/testGitServer.mjs'
import { createGitConnector } from '../bff/gitConnector/connector.mjs'
import { createSmartHttpTransport } from '../bff/gitConnector/smartHttp.mjs'
import { OpenKubesObservedStateAdapter, OPENKUBES_QUERY_VERSION } from '../bff/adapters/openKubesObservedState.mjs'
import { authorizeSecurityContext } from '../bff/security/authorization.mjs'
import { createKubernetesDecisions } from '../bff/security/kubernetesDecisions.mjs'
import { digestSessionValue } from '../bff/security/session.mjs'
import { createSkillsRuntime } from '../bff/skills/runtime.mjs'

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
const path = 'contracts/skills/v0alpha1/troubleshooting.json'
export async function replay({ bytes = read(path), origin = 'http://127.0.0.1:5294', clock } = {}) {
  const git = await startGitServer()
  const close = async () => {
    await git.close()
    rmSync(git.root, { recursive: true, force: true })
  }
  try {
    const [commit] = createRepository(git.root, 'skills', [{ files: { [path]: bytes }, tag: 'skills-v0.1.0' }])
    const repo = { name: 'skills', defaultRef: 'skills-v0.1.0', url: git.url('skills'), id: randomUUID(), revision: randomUUID() }
    const q = { commit, digest: createHash('sha256').update(bytes).digest('hex'), sourceId: repo.id, revision: repo.revision,
      cluster: 'cluster-ok-shared', clusterUid: randomUUID(), namespace: 'team-a', deployment: 'web', uid: randomUUID() }
    const env = { OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes', OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID: q.clusterUid,
      OK_CONSOLE_SKILL_QUALIFICATION: JSON.stringify(q) }
    const connector = createGitConnector({ transport: createSmartHttpTransport({ allowHttp: true, allowLoopback: true }) })
    const payload = JSON.parse(read('bff/openKubesObservedState.fixtures.json')).snapshots['hosting-cluster']
    const now = () => new Date(payload.metadata.observedAt)
    payload.data.clusterIdentity = { schema: 'openkubes.cluster-identity/v1', kubeSystemUid: q.clusterUid }
    const row = { name: q.deployment, namespace: q.namespace, uid: q.uid, resourceVersion: '123', readiness: 'Pending',
      desiredReplicas: 3, availableReplicas: 1, replicaSets: [], pods: [], events: null }
    payload.data.workloadInventory = { schema: 'openkubes.workload-inventory/v1', clusterId: q.cluster,
      observedAt: payload.metadata.observedAt, status: 'observed', deployments: [row] }
    const reviews = []
    const reads = []
    const source = new OpenKubesObservedStateAdapter({ url: new URL('https://producer.invalid/'), now,
      expectedClusterUid: q.clusterUid, fetchImpl: async (_, request) => {
        reads.push(request.headers)
        return new Response(JSON.stringify(payload), { headers: { 'Content-Type': 'application/json; profile="' + OPENKUBES_QUERY_VERSION + '"' } })
      } })
    const context = JSON.parse(read('contracts/security/v0alpha1/examples/authorization-context.json'))
    context.scope = { environmentId: 'openkubes-management', tenantIds: ['platform'] }
    context.authorizationRevision = 'local-replay'
    context.session = { issuedAt: '2026-10-22T11:58:00Z', idleExpiresAt: '2026-10-22T12:05:00Z', absoluteExpiresAt: '2026-10-22T12:10:00Z' }
    const assignment = { method: context.subject.method, identityId: context.subject.id, environmentId: context.scope.environmentId,
      tenantId: 'platform', clusterId: q.cluster, namespace: q.namespace,
      principal: { kind: 'ServiceAccount', name: 'reader', uid: randomUUID() } }
    const access = {
      clusterUidOf: () => q.clusterUid, assignments: async () => [assignment],
      authorize(request) {
        const owner = request.headers.cookie?.match(/(?:^|; )ok270_fixture_owner=([a-f0-9]{48})(?:;|$)/)?.[1]
        if (!owner) return { decision: { allowed: false } }
        const checks = ['platform.read', 'clusters.read', 'evidence.read'].map(permission => authorizeSecurityContext(context,
          { permission, environmentId: 'openkubes-management', tenantId: 'platform' }, now))
        return { decision: checks.find(x => !x.allowed) ?? checks[0], context: { ...context, csrfDigest: digestSessionValue(owner) } }
      },
      // Simulated Kubernetes API answer for the native issuer call; tests may replace it.
      async review(cluster, query) {
        reviews.push({ cluster, query })
        return { status: 201, json: { status: { allowed: true } } }
      },
    }
    // The real shared R1 decision source decides; only the issuer's HTTP answer is simulated.
    access.decide = createKubernetesDecisions({ call: (cluster, query) => access.review(cluster, query) }).decideOnce
    const sessionRuntime = { expectedOrigin: origin, skillAccess: access, appCatalog: {} }
    const store = { get: async id => id === repo.id ? repo : null }
    const logs = []
    const handler = createSkillsRuntime({ env, sessionRuntime, store, source, connector, now, log: entry => logs.push(entry), ...(clock && { clock }) })
    return { handler, close, q, git, repo, payload, row, access, context, assignment, reviews, reads, store, source, logs }
  } catch (error) {
    await close()
    throw error
  }
}
