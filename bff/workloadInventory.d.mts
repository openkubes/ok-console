export const WORKLOAD_INVENTORY_SCHEMA: 'openkubes.workload-inventory/v1'
export const WORKLOAD_INVENTORY_HEADER: 'x-openkubes-workload-inventory'
type Readiness = 'Ready' | 'Pending' | 'Failed' | 'Unknown'
interface ResourceIdentity {
  name: string
  uid: string
  resourceVersion: string
}
export interface WorkloadEvent {
  uid: string
  type: 'Normal' | 'Warning'
  reason: string | null
  observedAt: string | null
  count: number | null
}
export interface WorkloadPod extends ResourceIdentity {
  replicaSet: string
  replicaSetUid: string
  phase: 'Pending' | 'Running' | 'Succeeded' | 'Failed' | 'Unknown'
  readiness: Readiness
  containers: Array<{
    name: string
    state: 'running' | 'waiting' | 'terminated' | 'unknown'
    reason: string | null
    restartCount: number | null
    ready: boolean | null
  }>
  events: WorkloadEvent[] | null
}
export interface WorkloadReplicaSet extends ResourceIdentity {
  readiness: Readiness
}
export interface WorkloadDeployment extends ResourceIdentity {
  namespace: string
  readiness: Readiness
  desiredReplicas: number | null
  availableReplicas: number | null
  replicaSets: WorkloadReplicaSet[]
  pods: WorkloadPod[]
  events: WorkloadEvent[] | null
}
export type WorkloadInventory = { schema: typeof WORKLOAD_INVENTORY_SCHEMA; clusterId: string } & (
  | { status: 'unavailable' }
  | { status: 'observed'; observedAt: string; deployments: WorkloadDeployment[] }
)
export function normalizeWorkloadInventory(input: unknown): WorkloadInventory
