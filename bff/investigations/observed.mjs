import { randomUUID } from 'node:crypto'
import { ConsoleBffError } from '../contract.mjs'
import { authorizedSnapshot } from '../authorizedSnapshot.mjs'
import { CLUSTER_UID } from '../enrollment/settings.mjs'
import { sha256Digest } from './canonical.mjs'
import { createReasoningBudget } from './reasoningBudget.mjs'
import { createInvestigationService, MAX_STORED_INVESTIGATIONS } from './service.mjs'
import { arm, canFollow, consumeDecision, remaining, validQuestion } from './conversation.mjs'
import { asksForInventory, sampleCounts } from './conversationPrompt.mjs'

const scenario = 'observed-deployment'
const sample = 'provider-sample'
const GENERAL_MS = 10 * 60_000
function syntheticObservation(started) {
  const target = { cluster: 'synthetic', namespace: 'sample', workload: { kind: 'Deployment', name: 'example' } }
  const facts = { ...sampleCounts, observedAt: new Date(started).toISOString() }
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

// Keep model interpretation separate from the server-verified snapshot and citation.
function observationSummary({ desired, available, ready, updated, observedAt }, synthetic) {
  const counts = [desired + ' desired', ready + ' ready', available + ' available', updated + ' updated'].join(', ')
  return { text: synthetic ? 'Synthetic example · ' + counts : observedAt + ' · ' + counts,
    qualification: ready !== available ? 'Ready and available differ. This snapshot cannot establish why.'
      : 'One snapshot cannot establish continuous health or a root cause.', citations: ['replicas'] }
}

function reply(plan, general) {
  const decline = (kind, text) => ({ focus: 'abstain', kind, text })
  if (!plan) return decline('scope', 'I could not map that question to a supported topic. Try asking about Pod readiness, rollout behavior or troubleshooting steps.')
  if (plan.focus === 'inventory') return decline('scope', general
    ? 'I can explain how to assess Deployments, but I cannot list workloads or inspect a cluster in general discussion.'
    : 'This investigation covers one Deployment. I can discuss its replica status or explain how to compare Deployments in general.')
  if (plan.focus === 'abstain') return decline('abstention', 'The model declined to answer. Try asking about a possible explanation or how to check it.')
  if (plan.focus === 'invalid' || (general && plan.focus !== 'guidance'))
    return decline('invalid', 'The model response did not pass validation. It was discarded. You can try rephrasing the question.')
  return { focus: plan.focus, text: plan.text, kind: plan.focus === 'guidance' ? 'guidance' : 'interpretation' }
}

export function createObservedInvestigation({ readSnapshot, grant, providers, now = Date.now, clock = () => performance.now() }) {
  const base = createInvestigationService({ packs: new Map() })
  const reason = createReasoningBudget({ reasoning: { reason: ({ provider, ...args }, execution) => provider.converse(args, execution) }, direct: true })
  const entries = new Map()
  const eligible = ({ subject, deploymentEpoch }) => deploymentEpoch === grant.epoch &&
    ((subject.method === 'Local' && grant.local && subject.providerId === 'installation-local' &&
      subject.assurance.includes('Password') && subject.assurance.includes('TOTP') && !subject.assurance.includes('MfaEnrolmentPending')) ||
     (subject.method === 'OIDC' && grant.oidc && subject.providerId === grant.oidc))
  function retire(entry) {
    clearTimeout(entry.timer)
    entries.delete(entry.id)
  }
  function alive(entry) {
    if (entries.get(entry.id) !== entry || !(remaining(entry, now(), clock()) > 0) ||
        (!entry.general && !fresh(entry.observation.facts.observedAt, now()))) {
      retire(entry)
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
    try { provider = await providers.active() } catch { if (entry) retire(entry); unavailable() }
    const synthetic = provider.id !== 'ollama'
    const scenarioId = synthetic ? sample : scenario
    const guidanceId = scenarioId + '-guidance'
    const general = entry ? entry.general : !list && input.scenarioId === guidanceId
    if (entry && entry.pin !== provider.pin) { retire(entry); missing() }
    const current = async () => {
      try {
        checkActive()
        await provider.ready(signal)
        checkActive()
        const observation = synthetic ? syntheticObservation(general ? now() : entry?.started ?? now())
          : observedDeployment(await readSnapshot({ includeResourceInventory: true, includeWorkloadInventory: true }), scopeObject, grant, now())
        const latest = await authorize()
        if (!await provider.current()) deny()
        if (latest.owner !== owner || !eligible(latest.context) || !fresh(observation.facts.observedAt, now())) deny()
        const sessionEnd = Math.min(Date.parse(latest.context.session.idleExpiresAt), Date.parse(latest.context.session.absoluteExpiresAt))
        if (!(sessionEnd > now()) || (entry && sessionEnd < entry.expires)) deny()
        if (entry) {
          alive(entry)
          if (sha256Digest(observation.target) !== entry.targetDigest) deny()
        }
        checkActive()
        return observation
      } catch (error) {
        if (entry) retire(entry)
        if (error instanceof ConsoleBffError) throw error
        unavailable()
      }
    }

    if (!id) {
      if (!list && (Object.keys(input).length !== 1 || (!general && input.scenarioId !== scenarioId))) invalid()
      const observation = await current()
      const { target } = observation
      if (list) return { scenarios: [{ id: scenarioId, guidanceId, target, evidenceMode: synthetic ? 'sample' : 'observed' }],
        provider: provider.id, model: provider.model }
      const started = now()
      // General discussion is a fresh, independent context. Keep the same eligibility
      // checks but never store or send the checked observation in this mode.
      const limit = general ? started + GENERAL_MS : Math.min(started + 60_000, Date.parse(observation.facts.observedAt) + 60_000)
      const expires = Math.min(limit,
        Date.parse(context.session.idleExpiresAt), Date.parse(context.session.absoluteExpiresAt))
      if (!(expires > started)) deny()
      const proposal = { provider: provider.id, model: provider.model, endpoint: provider.endpoint,
        evidenceMode: general ? 'general' : synthetic ? 'sample' : 'observed', id: 'inv-' + randomUUID(),
        decision: randomUUID(), ...(general ? {} : { target }), expires }
      while (entries.size >= MAX_STORED_INVESTIGATIONS) retire(entries.values().next().value)
      const pending = { id: proposal.id, nonce: proposal.decision, state: 'pending', count: 0,
        pin: provider.pin, owner, general, targetDigest: sha256Digest(target),
        observation: general ? null : observation, started, clock: clock(), ends: expires, messages: [] }
      entries.set(proposal.id, pending)
      arm(pending, expires, retire, now(), clock())
      return proposal
    }

    const { facts, source, digest } = entry.observation ?? {}
    if (turn) {
      const first = entry.state === 'pending'
      if (entry.busy || (!first && (!canFollow(entry) || 'decision' in input))) deny()
      if (synthetic && input.consent !== true) deny()
      if (Object.keys(input).length !== (first ? 2 : 1) + Number(synthetic) || !validQuestion(input.question)) invalid()
      if (first && !consumeDecision(entry, input.decision)) deny()
      entry.busy = true
      try {
        await current()
        const question = input.question.trim()
        let plan
        try {
          plan = asksForInventory(question) ? { focus: 'inventory' }
            : await reason({ provider, question, messages: entry.messages, facts, general }, { signal, deadline }, subject)
          if (plan && plan.focus !== 'inventory' && plan.focus !== 'invalid') provider.report(true)
        } catch { provider.report(false); unavailable() }
        const answer = reply(plan, general)
        await current()
        entry.messages.push({ question, ...answer })
        entry.count++
        entry.state = 'observed'
      } catch (error) {
        retire(entry)
        if (error instanceof ConsoleBffError) throw error
        unavailable()
      } finally { entry.busy = false }
    } else {
      await current()
      if (evidence) {
        if (general || evidence !== 'replicas' || !entry.messages.some(msg => msg.kind === 'interpretation')) missing()
        return { id: evidence, source, digest, expires: entry.expires }
      }
      if (!entry.messages.length) return { id, pending: true, expires: entry.expires }
    }
    const messages = structuredClone(entry.messages)
    if (general) return { id, expires: entry.expires, messages }
    return { id, target: entry.observation.target, expires: entry.expires, observedAt: facts.observedAt, messages,
      ...(entry.messages.some(msg => msg.kind === 'interpretation') && { observation: observationSummary(facts, synthetic) }) }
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
