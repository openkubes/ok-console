export const addOnHref = (id: string) => `#/addons/${id}`

// '#/addons/<id>' selects an add-on page. '#/addons' and anything else show the catalog.
export const selectedAddOnId = (hash: string) => {
  const [, page, id] = hash.split('/')
  return page === 'addons' && id ? id : undefined
}
