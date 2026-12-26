import { lazy } from 'react'
import type { AddOn } from '../contract'

export const resourceExplorer: AddOn = {
  id: 'resource-explorer',
  name: 'Resource Explorer',
  description: 'Read-only Kubernetes resources of one cluster, as the Console server releases them: workloads, networking, storage, autoscaling, service accounts, events, namespaces and nodes.',
  // Descriptive: the BFF enforces clusters.read on the workload inventory itself.
  requiredPermission: 'clusters.read',
  maturity: 'Preview',
  capabilities: ['19 resource kinds', 'Read-only', 'Kubernetes RBAC', 'One cluster at a time'],
  Page: lazy(() => import('./ResourceExplorer')),
}
