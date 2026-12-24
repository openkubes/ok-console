import type { ComponentType } from 'react'
import type { PlatformSnapshot } from '../domain/contracts'

// First-party Console Add-ons. OpenKubes owns this contract. Add-ons are compiled into the Console and
// listed in a static registry. There is no loader, manifest, remote code, SDK or per-installation enablement.

// Read permissions the Console BFF enforces. An add-on declares the one that guards the data it reads.
// The BFF decides on every request. Neither this declaration nor navigation is an authorization boundary.
export const ADD_ON_PERMISSIONS = ['platform.read', 'clusters.read', 'evidence.read'] as const
export type AddOnPermission = typeof ADD_ON_PERMISSIONS[number]

// Lowercase kebab-case. The id is also the route: #/addons/<id>.
export const ADD_ON_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

export type AddOnPageProps = {
  // The snapshot the BFF released to this session. An add-on reads nothing beyond it and existing BFF reads.
  data: PlatformSnapshot
  // Identifies that snapshot: it changes on every accepted refresh and on session replacement. Pass it to the
  // shared read hooks so that each snapshot requires its own authorized read.
  generation: number
  // Call when the BFF answers 401, as the built-in pages do. The Console ends the session it was given for.
  onSessionEnded: () => void
}

export type AddOn = {
  id: string
  name: string
  description: string
  requiredPermission: AddOnPermission
  Page: ComponentType<AddOnPageProps>
}
