import type { AddOn } from './contract'
import { resourceExplorer } from './resourceExplorer'

// The complete list of add-ons in this Console release, in catalog order. To ship an add-on, add it here.
export const addOns: readonly AddOn[] = [resourceExplorer]
