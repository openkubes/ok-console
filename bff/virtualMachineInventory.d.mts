export const VM_INVENTORY_SCHEMA: 'openkubes.virtual-machine-inventory/v1'
export const VM_INVENTORY_HEADER: 'x-openkubes-virtual-machine-inventory'

export type VirtualMachineObservation = {
  name: string
  namespace: string
  management: 'OpenKubes' | 'CAPK' | 'KubeVirt' | 'Unverified'
  status: 'Running' | 'Stopped' | 'Starting' | 'Stopping' | 'Provisioning' | 'Migrating' | 'Paused' | 'Warning' | 'Unknown'
  conditions: Array<{ type: string; status: 'True' | 'False' | 'Unknown' }>
  vcpu: number | null
  memory: string | null
  operatingSystem: string | null
  storage: Array<{ claim: string; size: string | null; storageClass: string | null }>
  ipAddresses: string[]
}

export type VirtualMachineInventory = { schema: typeof VM_INVENTORY_SCHEMA; clusterId: string } & (
  | { status: 'unavailable' }
  | { status: 'observed'; observedAt: string; virtualMachines: VirtualMachineObservation[]; truncated?: true
      /** Presentation only: the last observed rows, outside the freshness window. Never accepted from a Producer. */
      stale?: true }
)

export function normalizeVirtualMachineInventory(input: unknown): VirtualMachineInventory
