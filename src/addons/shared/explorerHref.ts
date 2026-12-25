import type { Link } from '../resourceExplorer/model'
import { addOnHref } from '../routes'

/** A Resource Explorer address that opens one released item (the Explorer validates it again). */
export function explorerHref(clusterId: string, link: Link) {
  const query = new URLSearchParams({ cluster: clusterId })
  if (link.kind !== 'pods') query.set('kind', link.kind)
  query.set(link.kind === 'pods' ? 'pod' : 'item', link.uid)
  return `${addOnHref('resource-explorer')}?${query}`
}
