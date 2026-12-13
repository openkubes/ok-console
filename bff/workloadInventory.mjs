export const WORKLOAD_INVENTORY_SCHEMA = 'openkubes.workload-inventory/v1'
export const WORKLOAD_INVENTORY_HEADER = 'x-openkubes-workload-inventory'
const label = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const readiness = ['Ready', 'Pending', 'Failed', 'Unknown']
const reasons = [
  'BackOff', 'Failed', 'FailedCreate', 'FailedMount', 'FailedScheduling', 'Killing',
  'Pulled', 'Pulling', 'Scheduled', 'ScalingReplicaSet', 'Started', 'SuccessfulCreate',
  'Unhealthy', 'CrashLoopBackOff', 'ContainerCreating', 'ErrImagePull', 'ImagePullBackOff',
  'CreateContainerConfigError', 'OOMKilled', 'Completed', 'Error', 'PodInitializing',
]
const invalid = () => { throw new Error('Invalid bounded workload inventory.') }
const check = (predicate, value) => predicate(value) ? value : invalid()
const matched = (pattern, value) => check(item => typeof item === 'string' && pattern.exec(item)?.[0] === item, value)
const resourceName = value => check(item => typeof item === 'string' && item.length <= 253 &&
  item.split('.').every(part => label.exec(part)?.[0] === part), value)
const choice = (allowed, value) => check(item => allowed.includes(item), value)
const count = value => check(item => item === null || (Number.isInteger(item) && item >= 0 && item <= 2147483647), value)
const timestamp = value => check(item => typeof item === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(item) && Number.isFinite(Date.parse(item)), value)
const record = value => check(item => Boolean(item) && typeof item === 'object' && !Array.isArray(item), value)
const reason = value => value === null ? null : choice(reasons, value)

function list(value, limit, project, key) {
  const items = check(item => Array.isArray(item) && item.length <= limit, value).map(item => project(record(item)))
  if (new Set(items.map(key)).size !== items.length) invalid()
  return items
}

const resource = item => ({
  name: resourceName(item.name),
  uid: matched(identifier, item.uid),
  resourceVersion: matched(identifier, item.resourceVersion),
})
const eventList = value => value === null ? null : list(value, 20, event => ({
  uid: matched(identifier, event.uid), type: choice(['Normal', 'Warning'], event.type),
  reason: reason(event.reason), count: count(event.count),
  observedAt: event.observedAt === null ? null : timestamp(event.observedAt),
}), event => event.uid)

const podList = value => list(value, 40, pod => ({
  ...resource(pod), replicaSet: resourceName(pod.replicaSet),
  replicaSetUid: matched(identifier, pod.replicaSetUid),
  phase: choice(['Pending', 'Running', 'Succeeded', 'Failed', 'Unknown'], pod.phase),
  readiness: choice(readiness, pod.readiness),
  containers: list(pod.containers, 8, container => ({
    name: matched(label, container.name),
    state: choice(['running', 'waiting', 'terminated', 'unknown'], container.state),
    reason: reason(container.reason), restartCount: count(container.restartCount),
    ready: choice([true, false, null], container.ready),
  }), container => container.name),
  events: eventList(pod.events),
}), pod => pod.uid)

// Reconstruct from the closed projection. No object spec, annotation or event message can pass through.
export function normalizeWorkloadInventory(input) {
  const value = record(input)
  if (value.schema !== WORKLOAD_INVENTORY_SCHEMA) invalid()
  const clusterId = matched(identifier, value.clusterId)
  const status = choice(['observed', 'unavailable'], value.status)
  const identity = { schema: WORKLOAD_INVENTORY_SCHEMA, clusterId, status }
  if (status === 'unavailable') return identity
  const deployments = list(value.deployments, 24, deployment => {
    const replicaSets = list(deployment.replicaSets, 24, item => ({
      ...resource(item), readiness: choice(readiness, item.readiness),
    }), item => item.uid)
    const parentNames = new Map(replicaSets.map(item => [item.uid, item.name]))
    const pods = podList(deployment.pods)
    if (pods.some(pod => parentNames.get(pod.replicaSetUid) !== pod.replicaSet)) invalid()
    return {
      ...resource(deployment), namespace: matched(label, deployment.namespace),
      readiness: choice(readiness, deployment.readiness),
      desiredReplicas: count(deployment.desiredReplicas), availableReplicas: count(deployment.availableReplicas),
      replicaSets, pods, events: eventList(deployment.events),
    }
  }, deployment => `${deployment.namespace}/${deployment.name}`)
  return { ...identity, observedAt: timestamp(value.observedAt), deployments }
}
