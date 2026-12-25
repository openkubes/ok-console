import { randomUUID } from 'node:crypto'
import { ConsoleBffError } from '../contract.mjs'
import { authorizedSnapshot } from '../authorizedSnapshot.mjs'
import { CLUSTER_UID } from '../enrollment/settings.mjs'
import { sha256Digest } from './canonical.mjs'
import { createReasoningBudget } from './reasoningBudget.mjs'
import { createInvestigationService, MAX_STORED_INVESTIGATIONS } from './service.mjs'
// Hosted qualification cannot forward arbitrary text, identifiers or observations.
const sampleQuestions = ['How many replicas are ready?', 'How many are available?', 'How many are updated?']
const scenario = 'observed-deployment'
const sample = 'provider-sample'
function syntheticObservation(started) {
  const target = { cluster: 'synthetic', namespace: 'sample', workload: { kind: 'Deployment', name: 'example' } }
  const facts = { desired: 3, available: 1, ready: 2, updated: 3, observedAt: new Date(started).toISOString() }
  const source = { producer: 'Synthetic example', target, facts }
  return { target, facts, source, digest: sha256Digest(source) }
}

const deny = () => { throw new ConsoleBffError(403, 'FORBIDDEN', 'Investigation access denied.') }
const missing = () => { throw new ConsoleBffError(404, 'NOT_FOUND', 'Investigation unavailable.') }
const unavailable = () => { throw new ConsoleBffError(503, 'SOURCE_UNAVAILABLE', 'Private investigation unavailable.') }
const invalid = () => { throw new ConsoleBffError(400, 'VALIDATION_FAILED', 'Invalid investigation request.') }
const fresh = (at, now) => Number.isFinite(Date.parse(at)) && Date.parse(at) <= now + 2000 && now - Date.parse(at) < 60_000
const one = (items, match) => {
  const values = items.filter(match)
  if (values.length !== 1) deny()
  return values[0]
}

// The mTLS adapter validates kube-system UID. Require the Producer's opted-in
// workload AND its independent namespace / object identity projection.
export function observedDeployment(snapshot, scope, grant, now) {
  const data = authorizedSnapshot(snapshot, scope, { includeWorkloadInventory: true, includeResourceInventory: true })
  const { workloadInventory: workloads, resourceInventory: resources } = data
  if (data.sourceHealth.freshness !== 'Current' || workloads?.status !== 'observed' || resources?.status !== 'observed' ||
      resources.clusterId !== workloads.clusterId || ![data.observedAt, workloads.observedAt, resources.observedAt].every(at => fresh(at, now))) deny()
  const cluster = one(data.clusters, item => item.id === resources.clusterId)
  if (cluster.ownership.tenantId !== grant.tenantId) deny()
  const { namespaces, deployments } = resources.kinds
  if ([namespaces, deployments].some(kind => kind.status !== 'observed' || kind.truncated)) deny()
  const ns = one(namespaces.items, item => item.name === grant.namespace)
  const matches = item => item.name === grant.deployment && item.namespace === ns.name
  const deployment = one(deployments.items, matches)
  const workload = one(workloads.deployments, matches)
  if (ns.phase !== 'Active' || ns.uid !== grant.namespaceUid || deployment.uid !== grant.deploymentUid ||
      workload.uid !== deployment.uid || workload.desiredReplicas !== deployment.replicas.desired ||
      workload.availableReplicas !== deployment.replicas.available) deny()
  const { desired, available, ready, updated } = deployment.replicas
  const target = { cluster: cluster.id, clusterUid: grant.clusterUid, namespace: ns.name,
    namespaceUid: ns.uid, workload: { kind: 'Deployment', name: deployment.name, uid: deployment.uid } }
  const facts = { desired, available, ready, updated, observedAt: resources.observedAt }
  const source = { producer: grant.producer, target, resourceVersion: workload.resourceVersion,
    workloadObservedAt: workloads.observedAt, facts }
  return { target, facts, source, digest: sha256Digest(source) }
}

// WP15's verified focus contract: construct every statement and reference
// from the accepted projection. Never render provider prose or tool output.
function explain(focus, { desired, available, ready, updated, observedAt }) {
  const abstain = { focus: 'abstain', text: 'This snapshot cannot establish that. No diagnosis or action was inferred.', citations: [] }
  if (focus === 'time') return { focus, text: 'The Producer observed this Deployment at ' + observedAt + '.', citations: ['replicas'] }
  const count = { availability: available, ready, rollout: updated }[focus]
  if (!Number.isSafeInteger(count) || !Number.isSafeInteger(desired)) return abstain
  const label = { availability: 'available', ready: 'ready', rollout: 'updated' }[focus]
  return { focus, text: `The snapshot showed ${count} ${label} replica${count === 1 ? '' : 's'} against ${desired} desired.`,
    qualification: available !== null && ready !== null && available !== ready
      ? `Ready (${ready}) and available (${available}) differed. A single sample cannot show why.`
      : 'One observation cannot establish continuous health or a root cause.', citations: ['replicas'] }
}

export function createObservedInvestigation({ readSnapshot, grant, providers, now = Date.now, clock = () => performance.now() }) {
  const base = createInvestigationService({ packs: new Map() })
  const reason = createReasoningBudget({ reasoning: { reason: ({ provider, ...args }, execution) => provider.reason(args, execution) }, direct: true })
  const entries = new Map()
  const eligible = ({ subject, deploymentEpoch }) => deploymentEpoch === grant.epoch &&
    ((subject.method === 'Local' && grant.local && subject.providerId === 'installation-local' &&
      subject.assurance.includes('Password') && subject.assurance.includes('TOTP') && !subject.assurance.includes('MfaEnrolmentPending')) ||
     (subject.method === 'OIDC' && grant.oidc && subject.providerId === grant.oidc))
  function alive(entry) {
    if (entries.get(entry.id) !== entry || now() >= entry.expires || clock() >= entry.stop ||
        now() < entry.started || !fresh(entry.observation.facts.observedAt, now())) {
      entries.delete(entry.id)
      missing()
    }
  }

  async function observed({ admitted, authorize, signal, deadline, path, input, checkActive }) {
    const { owner, scopeObject, context, subject } = admitted
    if (!eligible(context)) deny()
    const { id, evidence, turn, list } = path
    const entry = id && entries.get(id)
    if (id && (!entry || entry.owner !== owner)) missing()
    if (entry) alive(entry)
    let provider
    try { provider = await providers.active() } catch { if (entry) entries.delete(id); unavailable() }
    const synthetic = provider.id !== 'ollama'
    const external = provider.id !== 'ollama'
    const scenarioId = synthetic ? sample : scenario
    if (entry && entry.pin !== provider.pin) { entries.delete(id); missing() }
    const current = async () => {
      try {
        checkActive()
        await provider.ready(signal)
        checkActive()
        const observation = synthetic ? syntheticObservation(entry?.started ?? now())
          : observedDeployment(await readSnapshot({ includeResourceInventory: true, includeWorkloadInventory: true }), scopeObject, grant, now())
        const latest = await authorize()
        if (!await provider.current()) deny()
        if (latest.owner !== owner || !eligible(latest.context) || !fresh(observation.facts.observedAt, now())) deny()
        if (entry) {
          alive(entry)
          if (sha256Digest(observation.target) !== sha256Digest(entry.observation.target)) deny()
        }
        checkActive()
        return observation
      } catch (error) {
        if (entry) entries.delete(id)
        if (error instanceof ConsoleBffError) throw error
        unavailable()
      }
    }

    if (!id) {
      if (!list && (Object.keys(input).length !== 1 || input.scenarioId !== scenarioId)) invalid()
      const observation = await current()
      const { target } = observation
      if (list) return { scenarios: [{ id: scenarioId, target, evidenceMode: synthetic ? 'sample' : 'observed' }],
        provider: provider.id, model: provider.model }
      const started = now()
      const expires = Math.min(started + 60_000, Date.parse(observation.facts.observedAt) + 60_000,
        Date.parse(context.session.idleExpiresAt), Date.parse(context.session.absoluteExpiresAt))
      if (!(expires > started)) deny()
      const proposal = { provider: provider.id, model: provider.model, endpoint: provider.endpoint,
        ...(synthetic ? { questions: sampleQuestions } : {}), id: 'inv-' + randomUUID(), decision: randomUUID(), target, expires }
      while (entries.size >= MAX_STORED_INVESTIGATIONS) entries.delete(entries.keys().next().value)
      entries.set(proposal.id, { ...proposal, pin: provider.pin, owner, observation, started, stop: clock() + expires - started, messages: [] })
      return proposal
    }

    const { facts, source, digest } = entry.observation
    if (turn) {
      const first = Boolean(entry.decision)
      if (entry.busy || entry.messages.length >= 20 || (first ? input.decision !== entry.decision : 'decision' in input)) deny()
      if (external && (input.consent !== true || (synthetic && !sampleQuestions.includes(input.question)))) deny()
      if (Object.keys(input).length !== (first ? 2 : 1) + Number(external) || typeof input.question !== 'string' ||
          !input.question.trim() || input.question.length > 500 || /\p{Cc}/u.test(input.question)) invalid()
      entry.busy = true
      delete entry.decision
      try {
        await current()
        const question = input.question.trim()
        const previous = entry.messages.at(-1)?.focus ?? null
        let focus
        try {
          focus = await reason({ provider, question, previous, facts }, { signal, deadline }, subject)
          provider.report(true)
        } catch { provider.report(false); unavailable() }
        const answer = explain(focus, facts)
        await current()
        entry.messages.push({ question, ...answer })
      } catch (error) {
        entries.delete(id)
        if (error instanceof ConsoleBffError) throw error
        unavailable()
      } finally { entry.busy = false }
    } else {
      await current()
      if (evidence) {
        if (evidence !== 'replicas' || !entry.messages.some(msg => msg.citations.includes(evidence))) missing()
        return { id: evidence, source, digest }
      }
      if (!entry.messages.length) return { id, pending: true, expires: entry.expires }
    }
    return { id, target: entry.target, expires: entry.expires, observedAt: facts.observedAt, messages: structuredClone(entry.messages) }
  }
  return { begin: base.begin, settings: providers.settings, observed, eligible, presentation: { startTimeoutMs: 55_000 } }
}

export async function loadObservedInvestigation(env, readSnapshot, providers) {
  if (env.OK_CONSOLE_OKAI_ENABLED === undefined || env.OK_CONSOLE_OKAI_ENABLED === 'false') return null
  const grant = { namespace: env.OK_CONSOLE_OKAI_NAMESPACE, namespaceUid: env.OK_CONSOLE_OKAI_NAMESPACE_UID,
    deployment: env.OK_CONSOLE_OKAI_DEPLOYMENT, deploymentUid: env.OK_CONSOLE_OKAI_DEPLOYMENT_UID,
    clusterUid: env.OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID, tenantId: env.OK_CONSOLE_TENANT_ID,
    producer: env.OK_CONSOLE_OBSERVED_STATE_URL, epoch: env.OK_CONSOLE_SESSION_EPOCH,
    local: env.OK_CONSOLE_LOCAL_IDENTITY_ENABLED === 'true',
    oidc: env.OK_CONSOLE_OIDC_ENABLED === 'true' && env.OK_CONSOLE_OIDC_PROVIDER_ID }
  if (env.OK_CONSOLE_OKAI_ENABLED !== 'true' || env.OK_CONSOLE_OBSERVED_STATE_MODE !== 'openkubes' ||
      env.OK_CONSOLE_SESSION_STORE_MODE !== 'postgres' || env.OK_CONSOLE_DEV_PROTOTYPE_ENABLED !== 'false' ||
      env.OK_CONSOLE_BFF_ENABLE_FAILURE_INJECTION !== 'false' || env.OK_CONSOLE_WP04B_CONFIG_FILE ||
      !grant.epoch || !grant.tenantId || !(grant.local || grant.oidc) || URL.parse(grant.producer)?.protocol !== 'https:' ||
      ![grant.clusterUid, grant.namespaceUid, grant.deploymentUid].every(uid => CLUSTER_UID.test(uid ?? '')) ||
      ![grant.namespace, grant.deployment].every(s => /^[a-z0-9][a-z0-9.-]{0,252}$/.test(s ?? ''))) {
    throw new Error('Invalid observed OKAI configuration')
  }
  return createObservedInvestigation({ readSnapshot, grant, providers })
}
