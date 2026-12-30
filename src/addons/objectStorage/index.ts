import { lazy } from 'react'
import type { AddOn } from '../contract'

export const objectStorage: AddOn = {
  id: 'object-storage',
  name: 'Object Storage',
  description: 'Read-only overview of the platform object storage (RustFS): health, version, capacity and buckets with their usage and quotas. No object data is read and nothing can be changed here.',
  // Descriptive: the BFF also requires unrestricted inventory visibility (inventory.all), because buckets belong to every tenant of the store.
  requiredPermission: 'platform.read',
  maturity: 'Preview',
  capabilities: ['RustFS', 'Read-only', 'Health and capacity', 'Buckets and quotas'],
  Page: lazy(() => import('./ObjectStorage')),
}
