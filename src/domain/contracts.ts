export {
  PRESENTATION_CONTRACT_VERSION,
  type Compatibility,
  type Readiness,
} from './presentationContract'

import {
  PRESENTATION_CONTRACT_VERSION,
  type Compatibility,
  type Freshness,
  type PlatformOverviewData,
  type Readiness,
} from './presentationContract'

export interface EvidenceRef {
  id: string
  title: string
  type: 'Observation' | 'Transition' | 'Authorization'
  outcome: Readiness | 'Approved' | 'Denied'
  cluster: string
  contract: string
  revision: string
  observedAt: string
  source: string
  summary: string
  freshness?: Freshness
  immutable: boolean
}

export interface Capability {
  id: string
  name: string
  description: string
  implementation: string
  contractVersion: string
  coverage: number
  clusters: number
  readiness: Readiness
  evidenceId: string
}

export interface Cluster {
  freshness?: Freshness
  id: string
  name: string
  role: 'Management plane' | 'Infrastructure plane' | 'Workload cluster'
  provider: string
  profile: string
  version: string
  region: string
  readiness: Readiness
  compatibility: Compatibility
  contractVersion: string
  revision: string
  evidenceId: string
  lifecycleEvidenceId?: string
  capabilities: string[]
  capabilityCount?: number
  capabilityDetails?: Array<{ id: string; name: string; readiness: Readiness; evidenceId: string }>
  lifecycle: Array<{ label: string; state: Readiness; detail: string }>
}

export interface WorkloadClaim {
  id: string
  name: string
  kind: string
  owner: string
  intent: string
  targetCluster: string
  readiness: Readiness
  requiredCapabilities: string[]
  decision: string
  evidenceId: string
}

export interface AgentDefinition {
  id: string
  name: string
  description: string
  category: 'Platform Operations' | 'Developer Experience' | 'Evidence & Governance'
  version: string
  publisher: string
  verified: boolean
  demoOnly?: boolean
  artifactDigest: string
  requiredCapabilities: string[]
  resourceProfile: string
  tools: Array<{ id: string; label: string; authority: 'Read only' | 'Approval required' }>
  deployments: number
  recommendedCluster: string
}

export interface AgentDeployment {
  id: string
  name: string
  agentId: string
  agentName: string
  version: string
  cluster: string
  namespace: string
  readiness: Readiness
  authority: string
  evidenceId: string
}

export type ExternalClusterConnection = 'Agent' | 'OIDC'
export type ExternalClusterManagementMode = 'ObserveOnly' | 'ManagedOperations' | 'FullAdoption'

export interface ExternalClusterRegistrationDraft {
  apiVersion: 'clusters.openkubes.io/v1alpha1'
  kind: 'ExternalClusterRegistration'
  clusterName: string
  environment: 'Development' | 'Staging' | 'Production'
  ownership: 'External'
  connection: ExternalClusterConnection
  managementMode: ExternalClusterManagementMode
}

export interface PlatformSnapshot {
  generatedAt: string
  presentationVersion: typeof PRESENTATION_CONTRACT_VERSION
  source?: 'fixture' | 'bff'
  freshness?: Freshness
  clusterListFreshness?: Freshness
  warnings?: string[]
  overview?: PlatformOverviewData
  clusters: Cluster[]
  capabilities: Capability[]
  claims: WorkloadClaim[]
  agents: AgentDefinition[]
  agentDeployments: AgentDeployment[]
  evidence: EvidenceRef[]
  /** Console v1.2.7 visibility.all: display-only rows from the ClusterList response; never merged into `clusters`. */
  visibility?: import('./presentationContract').ClusterVisibilityData & { expired?: true }
}

export interface ConsoleDataPort {
  getSnapshot(controller?: AbortController, options?: { includeVMInventory?: boolean }): Promise<PlatformSnapshot>
  getWorkloadInventory?(clusterId: string, controller?: AbortController): Promise<import('../../bff/workloadInventory.mjs').WorkloadInventory | undefined>
  getVirtualMachineInventory?(clusterId: string, controller?: AbortController): Promise<import('../../bff/virtualMachineInventory.mjs').VirtualMachineInventory | undefined>
  /**
   * The default resource inventory (openkubes.resource-inventory/v1) of one cluster, with the workload inventory of the
   * released Producer as fallback. `selected` reads the cluster through the per-cluster selector; otherwise the primary
   * cluster's inventory is read through the overview.
   */
  getResourceInventory?(clusterId: string, selected: boolean, controller?: AbortController): Promise<{
    resources?: import('../../bff/resourceInventory.mjs').ResourceInventory
    workload?: import('../../bff/workloadInventory.mjs').WorkloadInventory
  }>
  getCluster(id: string, controller?: AbortController): Promise<Cluster | undefined>
  getEvidence(id: string, controller?: AbortController): Promise<EvidenceRef | undefined>
}
