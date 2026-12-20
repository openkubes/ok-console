export const VM_INVENTORY_SCHEMA = 'openkubes.virtual-machine-inventory/v1'
export const VM_INVENTORY_HEADER = 'x-openkubes-virtual-machine-inventory'
const MANAGEMENT = ['OpenKubes', 'CAPK', 'KubeVirt', 'Unverified']
const STATUSES = ['Running', 'Stopped', 'Starting', 'Stopping', 'Provisioning', 'Migrating', 'Paused', 'Warning', 'Unknown']
const CONDITION_STATES = ['True', 'False', 'Unknown']
const LABEL = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/
const QUANTITY = /^[0-9]{1,14}(?:\.[0-9]{1,8})?(?:[eE][+-]?[0-9]{1,3}|[EPTGMK]i|[eEPTGMkmun])?$/
const invalid = () => { throw new Error('Invalid bounded virtual machine inventory.') }
const matches = (pattern, value) => typeof value === 'string' && pattern.exec(value)?.[0] === value
const record = value => value && typeof value === 'object' && !Array.isArray(value) ? value : invalid()
const name = value => typeof value === 'string' && value.length <= 253 && value.split('.').every(part => matches(LABEL, part)) ? value : invalid()
const choice = (values, value) => values.includes(value) ? value : invalid()
const quantity = value => value === null || matches(QUANTITY, value) ? value : invalid()
const timestamp = value => matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/, value) && Number.isFinite(Date.parse(value)) ? value : invalid()

function address(value) {
  if (matches(/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/, value) &&
      value.split('.').every(part => Number(part) <= 255 && String(Number(part)) === part)) return value
  if (matches(/^[a-f0-9:.]{2,45}$/i, value) && value.includes(':')) {
    try {
      return new URL(`http://[${value}]/`).hostname.slice(1, -1)
    } catch { return invalid() }
  }
  return invalid()
}

function list(value, limit, project, key) {
  if (!Array.isArray(value) || value.length > limit) invalid()
  const items = value.map(project)
  if (new Set(items.map(key)).size !== items.length) invalid()
  return items
}

function row(value) {
  const item = record(value)
  if (!matches(LABEL, item.namespace)) invalid()
  if (item.vcpu !== null && (!Number.isInteger(item.vcpu) || item.vcpu < 1 || item.vcpu > 4096)) invalid()
  const operatingSystem = item.operatingSystem
  if (operatingSystem !== null && operatingSystem !== 'Ubuntu 24.04 LTS' && !matches(LABEL, operatingSystem)) invalid()
  return {
    name: name(item.name), namespace: item.namespace,
    // A future Producer ownership type is presented conservatively instead of hiding the inventory.
    management: MANAGEMENT.includes(item.management) ? item.management : 'Unverified', status: choice(STATUSES, item.status),
    conditions: list(item.conditions, 16, candidate => {
      const condition = record(candidate)
      if (!matches(/^[A-Za-z][A-Za-z0-9]{0,62}$/, condition.type)) invalid()
      return { type: condition.type, status: choice(CONDITION_STATES, condition.status) }
    }, condition => condition.type),
    vcpu: item.vcpu, memory: quantity(item.memory), operatingSystem,
    storage: list(item.storage, 16, candidate => {
      const disk = record(candidate)
      return { claim: name(disk.claim), size: quantity(disk.size), storageClass: disk.storageClass === null ? null : name(disk.storageClass) }
    }, disk => disk.claim),
    ipAddresses: list(item.ipAddresses, 16, address, ip => ip),
  }
}

export function normalizeVirtualMachineInventory(input) {
  const value = record(input)
  if (value.schema !== VM_INVENTORY_SCHEMA || !matches(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, value.clusterId)) invalid()
  const status = choice(['observed', 'unavailable'], value.status)
  const scope = { schema: VM_INVENTORY_SCHEMA, clusterId: value.clusterId, status }
  if (status === 'unavailable') return scope
  // Optional: the source reports more VMs than the bounded list carries. Absent means complete.
  if (value.truncated !== undefined && typeof value.truncated !== 'boolean') invalid()
  return {
    ...scope,
    observedAt: timestamp(value.observedAt),
    virtualMachines: list(value.virtualMachines, 100, row, vm => `${vm.namespace}/${vm.name}`),
    ...(value.truncated ? { truncated: true } : {}),
  }
}
