import { lazy } from 'react'
import type { AddOn } from '../contract'

export const observability: AddOn = {
  id: 'observability',
  name: 'Observability',
  description: 'Read-only health of one cluster from the released inventory: node, Pod and workload status, Kubernetes events and declared node resources.',
  // Descriptive: the BFF enforces clusters.read on the resource inventory itself.
  requiredPermission: 'clusters.read',
  maturity: 'Preview',
  capabilities: ['Health overview', 'Events', 'Read-only', 'Kubernetes RBAC'],
  Page: lazy(() => import('./Observability')),
}
