import type { AddOn } from './contract'
import { appCatalog } from './appCatalog'
import { objectStorage } from './objectStorage'
import { observability } from './observability'
import { resourceExplorer } from './resourceExplorer'
import { resourceMap } from './resourceMap'
import { securityPosture } from './securityPosture'

// The complete list of add-ons in this Console release, in catalog order. To ship an add-on, add it here.
export const addOns: readonly AddOn[] = [resourceExplorer, observability, securityPosture, resourceMap, appCatalog, objectStorage]
