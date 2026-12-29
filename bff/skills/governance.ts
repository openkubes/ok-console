import { apiVersion } from '../../contracts/skills/v0alpha1/index.ts'
import type { Catalog, Evidence, GitPin, Operation, Result, Skill, Target } from '../../contracts/skills/v0alpha1/index.ts'

type Binding = { target: Target, uid: string }
type Decision = { subject: string, scope: string, revision: string }
export type Dependencies = {
  source: { bytes: string, label: string, git?: GitPin }
  qualification: { digest: string, profile: string }
  bindings: Binding[]
  // Bound by the server to the current session, including permission to view evidence.
  authorize: (binding: Binding, access: Skill['access']) => Promise<Decision | null>
  investigate: (binding: Binding, decision: Decision) => Promise<Evidence | null>
  now: () => Date
}

export class Refusal extends Error {
  status: number
  constructor(status: number) {
    super('Skill request refused')
    this.status = status
  }
}

function exact(value: unknown, keys: string): value is Record<string, unknown> {
  const names = keys.split(' ')
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key))
}

function isSkill(s: unknown): s is Skill {
  return exact(s, 'apiVersion kind id version title effect inputs access diagnostic verification')
    && s.apiVersion === apiVersion && s.kind === 'Skill' && s.id === 'kubernetes.troubleshooting'
    && typeof s.version === 'string' && /^0\.\d+\.\d+$/.test(s.version)
    && typeof s.title === 'string' && !!s.title.trim() && s.effect === 'ReadOnly'
    && exact(s.inputs, 'cluster namespace deployment') && Object.values(s.inputs).every(v => v === 'string')
    && exact(s.access, 'resource verb') && s.access.resource === 'apps/deployments' && s.access.verb === 'get'
    && s.diagnostic === 'investigate_workload' && exact(s.verification, 'condition maxAgeSeconds')
    && s.verification.condition === 'availableReplicasMatchDesired'
    && typeof s.verification.maxAgeSeconds === 'number' && Number.isSafeInteger(s.verification.maxAgeSeconds)
    && s.verification.maxAgeSeconds > 0 && s.verification.maxAgeSeconds <= 300
}

function targetMatches(input: unknown, target: Target) {
  return exact(input, 'cluster namespace deployment') && input.cluster === target.cluster
    && input.namespace === target.namespace && input.deployment === target.deployment
}

function evidenceFor(value: Evidence | null, uid: string): Evidence | null {
  if (!value || value.uid !== uid || !uid || typeof value.ref !== 'string' || !value.ref.trim()
    || typeof value.observedAt !== 'string' || !Number.isFinite(Date.parse(value.observedAt))
    || ![value.available, value.desired].every(n => Number.isSafeInteger(n) && n >= 0)) return null
  const { ref, observedAt, available, desired } = value
  const progress = value.progress === 'ProgressDeadlineExceeded' || value.progress === 'NewReplicaSetAvailable'
    ? value.progress : 'Unknown'
  return { ref, observedAt, available, desired, uid, progress }
}

export async function createSkills(deps: Dependencies) {
  const { source, qualification, authorize, investigate, bindings, now } = deps
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source.bytes))
  const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
  const skill: unknown = JSON.parse(source.bytes)
  if (!isSkill(skill) || digest !== qualification.digest || !qualification.profile) throw new Refusal(409)
  const definition = skill
  const pin = { id: definition.id, version: definition.version, digest, ...(source.git && { git: source.git }) }
  return {
    async catalog(): Promise<Catalog> {
      const targets = []
      for (const binding of bindings) {
        if (await authorize(binding, definition.access)) targets.push(binding.target)
      }
      if (!targets.length) throw new Refusal(403)
      return { definition, pin, targets, source: source.label, profile: qualification.profile }
    },
    async run(input: unknown): Promise<Result> {
      if (!exact(input, 'apiVersion skill target origin') || input.apiVersion !== apiVersion
        || !exact(input.skill, pin.git ? 'id version digest git' : 'id version digest')
        || (input.origin !== 'manual' && input.origin !== 'recommendation')) throw new Refusal(400)
      if (input.skill.id !== pin.id || input.skill.version !== pin.version || input.skill.digest !== digest) throw new Refusal(409)
      if (pin.git) {
        const git = input.skill.git
        if (!exact(git, 'commit sourceId revision uid clusterUid') || Object.entries(pin.git).some(([k, v]) => git[k] !== v)) throw new Refusal(409)
      }
      const matches = bindings.filter(b => targetMatches(input.target, b.target))
      if (matches.length !== 1) throw new Refusal(403)
      const binding = matches[0]
      const decision = await authorize(binding, definition.access)
      if (!decision) throw new Refusal(403)
      const observation = await investigate(binding, decision)
      const current = await authorize(binding, definition.access)
      if (!current || current.subject !== decision.subject || current.revision !== decision.revision
        || current.scope !== decision.scope) throw new Refusal(403)
      const operation: Operation = { apiVersion, skill: pin, target: binding.target, origin: input.origin }
      const evaluatedAt = now()
      const evidence = evidenceFor(observation, binding.uid)
      const age = evidence && evaluatedAt.getTime() - Date.parse(evidence.observedAt)
      const fresh = age !== null && age >= 0 && age <= definition.verification.maxAgeSeconds * 1000
      return {
        operation, runId: crypto.randomUUID(), evaluatedAt: evaluatedAt.toISOString(), evidence,
        reason: !evidence ? 'missing' : fresh ? 'replicas' : 'stale',
        outcome: !fresh || !evidence ? 'unknown' : evidence.available === evidence.desired ? 'matched' : 'mismatch',
      }
    },
  }
}
