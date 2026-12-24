import type { WorkloadDeployment, WorkloadInventory, WorkloadPod } from '../../../bff/workloadInventory.mjs'

export type ObservedInventory = Extract<WorkloadInventory, { status: 'observed' }>
export type PodRow = { deployment: WorkloadDeployment; pod: WorkloadPod }

// Bounds of the closed BFF projection (bff/workloadInventory.mjs). A test pins them to the normalizer.
export const MAX_DEPLOYMENTS = 24
export const MAX_PODS_PER_DEPLOYMENT = 40

export const podRows = (inventory: ObservedInventory): PodRow[] => inventory.deployments
  .flatMap(deployment => deployment.pods.map(pod => ({ deployment, pod })))
  .sort((a, b) => a.deployment.namespace.localeCompare(b.deployment.namespace) || a.pod.name.localeCompare(b.pod.name))

// At a bound the server may have left out Deployments or Pods, so the list can be incomplete.
export const reachesBound = (inventory: ObservedInventory) => inventory.deployments.length >= MAX_DEPLOYMENTS ||
  inventory.deployments.some(deployment => deployment.pods.length >= MAX_PODS_PER_DEPLOYMENT)

// Unknown stays Unknown: a partial count would claim more than was observed.
export const readyContainers = (pod: WorkloadPod) => pod.containers.some(container => container.ready === null)
  ? 'Unknown' : `${pod.containers.filter(container => container.ready).length}/${pod.containers.length}`
export const restarts = (pod: WorkloadPod) => pod.containers.some(container => container.restartCount === null)
  ? 'Unknown' : String(pod.containers.reduce((sum, container) => sum + (container.restartCount ?? 0), 0))
