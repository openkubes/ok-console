import { ADD_ON_ID } from './contract'

export const addOnHref = (id: string) => `#/addons/${id}`

export type AddOnRoute = { kind: 'catalog' } | { kind: 'add-on'; id: string } | { kind: 'invalid' }

// Exact matching: '#/addons' is the catalog and '#/addons/<id>' one add-on. Anything else below '#/addons',
// such as trailing segments, a trailing slash or a malformed id, selects no add-on.
// An add-on may keep its own view in a query after its id ('#/addons/<id>?…'); the id itself still matches exactly.
export const addOnRoute = (hash: string): AddOnRoute => {
  const path = hash.split('?')[0]
  if (path === '#/addons') return { kind: 'catalog' }
  const [, page, id, ...rest] = path.split('/')
  if (page !== 'addons') return { kind: 'catalog' }
  return id !== undefined && rest.length === 0 && ADD_ON_ID.test(id) ? { kind: 'add-on', id } : { kind: 'invalid' }
}
