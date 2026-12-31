// Wire values shared by the Console client and BFF. No identity fields in a user request.
export const apiVersion = 'skills.openkubes.io/v0alpha1'
export type Target = { cluster: string, namespace: string, deployment: string }
export type Skill = {
  apiVersion: typeof apiVersion
  kind: 'Skill'
  id: 'kubernetes.troubleshooting'
  version: string
  title: string
  effect: 'ReadOnly'
  inputs: Record<keyof Target, 'string'>
  access: { resource: 'apps/deployments', verb: 'get' }
  diagnostic: 'investigate_workload'
  verification: { condition: 'availableReplicasMatchDesired', maxAgeSeconds: number }
}
export type GitPin = { commit: string, sourceId: string, revision: string, uid: string, clusterUid: string }
export type Pin = Pick<Skill, 'id' | 'version'> & { digest: string, git?: GitPin }
export type Catalog = {
  definition: Skill, pin: Pin, source: string, profile: string, targets: Target[]
}
export type Operation = {
  apiVersion: typeof apiVersion, skill: Pin, target: Target, origin: 'manual' | 'recommendation'
}
export type Evidence = {
  ref: string, observedAt: string, uid: string, desired: number, available: number
  progress: 'ProgressDeadlineExceeded' | 'NewReplicaSetAvailable' | 'Unknown'
}
export type Result = {
  operation: Operation, runId: string, evaluatedAt: string
  outcome: 'matched' | 'mismatch' | 'unknown'
  reason: 'replicas' | 'stale' | 'missing'
  evidence: Evidence | null
}
