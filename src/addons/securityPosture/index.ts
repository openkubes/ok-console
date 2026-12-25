import { lazy } from 'react'
import type { AddOn } from '../contract'

export const securityPosture: AddOn = {
  id: 'security-posture',
  name: 'Security Posture',
  description: 'Read-only security indicators observed in the released inventory: Pod Security labels, external exposure, image pinning and resource requests. Not a scanner.',
  // Descriptive: the BFF enforces clusters.read on the resource inventory itself.
  requiredPermission: 'clusters.read',
  maturity: 'Preview',
  capabilities: ['Observed indicators', 'Pod Security labels', 'Read-only', 'Kubernetes RBAC'],
  Page: lazy(() => import('./SecurityPosture')),
}
