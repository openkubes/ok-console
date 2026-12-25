import { lazy } from 'react'
import type { AddOn } from '../contract'

export const resourceMap: AddOn = {
  id: 'resource-map',
  name: 'Resource Map',
  description: 'An interactive, read-only map of declared relationships between Services, workloads, Pods, Nodes and storage, with their health. Not network traffic.',
  // Descriptive: the BFF enforces clusters.read on the resource inventory itself.
  requiredPermission: 'clusters.read',
  maturity: 'Preview',
  capabilities: ['Topology', 'Declared relationships', 'Read-only', 'Kubernetes RBAC'],
  Page: lazy(() => import('./ResourceMap')),
}
