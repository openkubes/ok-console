// D2 accepts one reviewed source revision and one Deployment binding per installation.
// The request cannot select a repository endpoint, credential, policy or Kubernetes principal.
import { createGitConnector } from '../gitConnector/connector.mjs'
import { createPostgresSourceStore } from '../appCatalog/sourcesStore.mjs'
import { authorizedSnapshot } from '../authorizedSnapshot.mjs'
import { ownEntries } from '../security/assignments.mjs'
import { createHash } from 'node:crypto'
import { validateCsrf } from '../security/session.mjs'
import { createSkills, Refusal } from './governance.ts'
import { skillsHttp } from './http.mjs'

const path = 'contracts/skills/v0alpha1/troubleshooting.json'
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const name = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const requireAccess = allowed => { if (!allowed) throw new Refusal(403) }
// Catalog page loads may reuse a tag resolution this recent; runs always resolve again (review R3).
export const CATALOG_RESOLVE_TTL_MS = 5_000

function qualification(raw) {
  let q
  try { q = JSON.parse(raw) } catch { throw new Error('Invalid troubleshooting qualification') }
  if (!q || Object.keys(q).sort().join() !== 'cluster,clusterUid,commit,deployment,digest,namespace,revision,sourceId,uid'
    || !Object.values(q).every(v => typeof v === 'string') || ![q.sourceId, q.revision, q.uid, q.clusterUid].every(v => uuid.test(v))
    || !/^[a-f0-9]{40}$/.test(q.commit) || !/^[a-f0-9]{64}$/.test(q.digest) || !name.test(q.namespace)
    || !/^cluster-[a-z0-9-]{1,63}$/.test(q.cluster) || q.deployment.length > 253
    || !q.deployment.split('.').every(part => name.test(part))) throw new Error('Invalid troubleshooting qualification')
  return q
}

// The Producer inventory is list-derived. Require list AND the named get from the skill, both for the same native
// ServiceAccount, through the shared R1 decision source (uncached, fail closed). No issuer GET or credential issuance.
// Local Gateway (User) principals and cluster-wide assignments without a namespace are not reviewed and deny.
async function review(access, context, scope, target) {
  const identity = { id: context.subject.id, identitySource: context.subject.method }
  const matches = ownEntries(await access.assignments(), identity, scope)
    .filter(row => row.clusterId === target.cluster && row.namespace === target.namespace)
  const principal = matches[0]?.principal
  requireAccess(matches.length === 1 && principal?.kind === 'ServiceAccount' && principal.uid && principal.name)
  const account = { name: principal.name, uid: principal.uid }
  requireAccess(await access.decide(target.cluster, target.namespace, account, { verb: 'list', group: 'apps', resource: 'deployments' }) === true)
  requireAccess(await access.decide(target.cluster, target.namespace, account,
    { verb: 'get', group: 'apps', resource: 'deployments', name: target.deployment }) === true)
  return JSON.stringify([principal.name, principal.uid, scope.environmentId, scope.tenantIds])
}

export function createSkillsRuntime({ env, sessionRuntime, source, connector = createGitConnector(), store, now = () => new Date(), log,
  clock = () => Date.now() }) {
  if (!env.OK_CONSOLE_SKILL_QUALIFICATION) return null
  const q = qualification(env.OK_CONSOLE_SKILL_QUALIFICATION)
  const { appCatalog, skillAccess: access, expectedOrigin } = sessionRuntime
  if (env.OK_CONSOLE_OBSERVED_STATE_MODE !== 'openkubes' || q.clusterUid !== env.OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID
    || sessionRuntime.prototypeEnabled || !appCatalog || !access || !expectedOrigin) return null
  const sources = store ?? createPostgresSourceStore(appCatalog)
  const target = { cluster: q.cluster, namespace: q.namespace, deployment: q.deployment }
  const currentSource = async () => {
    const repo = await sources.get(q.sourceId)
    if (!repo || repo.id !== q.sourceId || repo.revision !== q.revision) throw new Refusal(409)
    return repo
  }
  // Concurrent requests share one in-flight ls-refs per source revision and ref (single flight). A catalog read may
  // reuse a resolution younger than CATALOG_RESOLVE_TTL_MS; a run always resolves again, so a moved tag stops it.
  const inflight = new Map()
  let recent = null
  const resolveRef = async (repo, { fresh }) => {
    const key = JSON.stringify([repo.id, repo.revision, repo.defaultRef])
    if (!fresh && recent?.key === key && clock() - recent.at < CATALOG_RESOLVE_TTL_MS) return recent.value
    let pending = inflight.get(key)
    if (!pending) {
      pending = Promise.resolve().then(() => connector.resolve(repo, repo.defaultRef)).finally(() => inflight.delete(key))
      inflight.set(key, pending)
    }
    const value = await pending
    recent = { key, at: clock(), value }
    return value
  }
  // A log handle for the session: correlates lines of one session without writing its identifier.
  const sessionHandle = id => createHash('sha256').update(String(id)).digest('hex').slice(0, 16)
  return skillsHttp(async (request, trail = {}) => {
    trail.target = target.cluster + '/' + target.namespace + '/deployments/' + target.deployment
    const session = async () => {
      const { decision, context } = await access.authorize(request)
      requireAccess(decision?.allowed === true && context?.sessionId && context.authorizationRevision && ['Local', 'OIDC'].includes(context.subject.method)
        && access.clusterUidOf(q.cluster) === q.clusterUid && validateCsrf({ method: request.method, context,
          origin: request.headers.origin, expectedOrigin, token: request.headers['x-csrf-token'] }))
      return { context, scope: decision.scope }
    }
    trail.stage = 'session'
    const initial = await session()
    Object.assign(trail, { actor: initial.context.subject.id, method: initial.context.subject.method, session: sessionHandle(initial.context.sessionId) })
    const sameSession = ({ context, scope }) => requireAccess(context.sessionId === initial.context.sessionId
      && context.authorizationRevision === initial.context.authorizationRevision && context.subject.id === initial.context.subject.id
      && context.subject.method === initial.context.subject.method && scope.environmentId === initial.scope.environmentId
      && scope.tenantIds.length === 1 && scope.tenantIds[0] === initial.scope.tenantIds[0])
    sameSession(initial)
    trail.stage = 'source'
    const repo = await currentSource()
    trail.stage = 'git'
    // Resolve even on warm cache. A moved default ref or unavailable server must stop a run. Review C3: the qualified
    // source names an immutable tag; a branch or raw commit as default ref is refused, so unrelated commits to a branch
    // cannot invalidate (or silently change) the qualified definition.
    if (!repo.defaultRef || /^[a-f0-9]{40}$/.test(repo.defaultRef)) throw new Refusal(409)
    const { commit, kind } = await resolveRef(repo, { fresh: request.method !== 'GET' })
    if (kind !== 'tag' || commit !== q.commit) throw new Refusal(409)
    const snapshot = await connector.snapshot(repo, commit)
    const blob = snapshot.read(path, 16384)
    if (!blob) throw new Refusal(409)
    const bytes = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(blob)
    trail.stage = 'definition'
    const skills = await createSkills({
      source: { bytes, label: repo.name + ' · ' + repo.defaultRef + ' · ' + path,
        git: { commit, sourceId: repo.id, revision: repo.revision, uid: q.uid, clusterUid: q.clusterUid } },
      qualification: { profile: 'Kubernetes Troubleshooting · read only', digest: q.digest },
      bindings: [{ target, uid: q.uid }], now,
      async authorize() {
        trail.stage = 'authorize'
        const { context, scope } = await session()
        sameSession({ context, scope })
        const binding = await review(access, context, scope, target)
        await currentSource()
        sameSession(await session())
        return { subject: context.subject.id, scope: binding, revision: context.authorizationRevision }
      },
      async investigate() {
        trail.stage = 'producer'
        const data = await source.readSnapshot({ includeWorkloadInventory: true })
        const inventory = authorizedSnapshot(data, initial.scope, { includeWorkloadInventory: true }).workloadInventory
        if (!inventory || inventory.clusterId !== target.cluster || inventory.status !== 'observed') return null
        const row = inventory.deployments.find(d => d.namespace === target.namespace && d.name === target.deployment)
        if (!row || row.uid !== q.uid) return null
        return { uid: row.uid, ref: 'apps/v1/deployments/' + row.name + '@' + row.resourceVersion,
          observedAt: inventory.observedAt, available: row.availableReplicas, desired: row.desiredReplicas, progress: 'Unknown' }
      },
    })
    trail.pin = { commit: q.commit, digest: q.digest }
    return skills
  }, '/api/console/v0/skills', log ? { log } : undefined)
}
