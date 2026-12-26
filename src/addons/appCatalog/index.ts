import { lazy } from 'react'
import type { AddOn } from '../contract'

export const appCatalog: AddOn = {
  id: 'app-catalog',
  name: 'App Catalog',
  description: 'Applications defined in Git, shown read-only at an exact commit: chart, digest and values. Git stays the source of truth; nothing is installed from here yet.',
  // Descriptive: the BFF enforces platform.read on the catalog and catalog.sources.manage on Sources.
  requiredPermission: 'platform.read',
  maturity: 'Preview',
  capabilities: ['Git', 'Pinned commits', 'Read-only', 'No cluster access'],
  Page: lazy(() => import('./AppCatalog')),
}
