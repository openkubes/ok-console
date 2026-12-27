import { lazy } from 'react'
import type { AddOn } from '../contract'

export const appCatalog: AddOn = {
  id: 'app-catalog',
  name: 'App Catalog',
  description: 'Applications defined in Git at an exact commit: chart, digest and values. Where enabled, deploy them into your own namespaces with your own access, after a preview. Git stays the source of truth.',
  // Descriptive: the BFF enforces platform.read on the catalog and catalog.sources.manage on Sources.
  requiredPermission: 'platform.read',
  maturity: 'Preview',
  capabilities: ['Git', 'Pinned commits', 'Preview before deploy', 'Your own access'],
  Page: lazy(() => import('./AppCatalog')),
}
