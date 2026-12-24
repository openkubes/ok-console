import { lazy } from 'react'
import type { AddOn } from '../contract'

export const resourceExplorer: AddOn = {
  id: 'resource-explorer',
  name: 'Resource Explorer',
  description: 'Read-only Pod summaries that the Console server releases for one cluster at a time.',
  // Descriptive: the BFF enforces clusters.read on the workload inventory itself.
  requiredPermission: 'clusters.read',
  maturity: 'Preview',
  capabilities: ['Pods', 'Read-only', 'One cluster at a time'],
  Page: lazy(() => import('./ResourceExplorer')),
}
