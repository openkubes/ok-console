// Composes the App Catalog for the Console server: PostgreSQL sources (sealed credentials) with the PostgreSQL session
// runtime, process-memory sources with the prototype runtime (no Super Admin exists there, so sources stay empty).
import { createGitConnector } from '../gitConnector/connector.mjs'
import { createAppCatalogHandler } from './http.mjs'
import { createCatalogService } from './service.mjs'
import { createMemorySourceStore, createPostgresSourceStore } from './sourcesStore.mjs'

export function createAppCatalogRuntime({ sessionRuntime, authorizer, connector = createGitConnector() }) {
  const catalog = sessionRuntime.appCatalog
  if (sessionRuntime.prototypeEnabled || !catalog) {
    if (!sessionRuntime.prototypeEnabled) return null
    const store = createMemorySourceStore()
    return createAppCatalogHandler({ store, service: createCatalogService({ store, connector }),
      authorize: async (request, permission) => {
        const decision = await authorizer({ request, permission })
        return { decision, context: null }
      } })
  }
  const store = createPostgresSourceStore(catalog)
  return createAppCatalogHandler({ store, service: createCatalogService({ store, connector }), authorize: catalog.authorize,
    expectedOrigin: sessionRuntime.expectedOrigin })
}
