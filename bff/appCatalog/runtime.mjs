// Composes the App Catalog for the Console server: PostgreSQL sources (sealed credentials) with the PostgreSQL session
// runtime, process-memory sources with the prototype runtime (no Super Admin exists there, so sources stay empty).
// App Catalog M2: where the session runtime offers native personal access, the lifecycle (preflight, confirmed install,
// upgrade and uninstall, re-check) is added with its PostgreSQL store (032), the Helm v4.3.3 runner and the anchor
// cleanup pass; otherwise the catalog stays read-only (M1).
import { createGitConnector } from '../gitConnector/connector.mjs'
import { createAppCatalogHandler } from './http.mjs'
import { createHelm } from './lifecycle/helm.mjs'
import { createLifecycleRoutes } from './lifecycle/http.mjs'
import { createPlans } from './lifecycle/plans.mjs'
import { createLifecycleService } from './lifecycle/service.mjs'
import { createPostgresLifecycleStore } from './lifecycle/store.mjs'
import { createCatalogService } from './service.mjs'
import { createMemorySourceStore, createPostgresSourceStore } from './sourcesStore.mjs'

export const CATALOG_WORK_DIR = '/run/ok-console/catalog'
const ANCHOR_PASS_MS = 15_000

export function createAppCatalogRuntime({ sessionRuntime, authorizer, connector = createGitConnector(), env = process.env }) {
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
  let lifecycle = null
  if (catalog.lifecycle) {
    const options = catalog.lifecycle
    const service = createLifecycleService({
      store: createPostgresLifecycleStore({ pool: catalog.pool, installation: catalog.installation }),
      sources: store, connector, native: options.native, tenantId: options.tenantId, protectedNamespaces: options.protectedNamespaces,
      helm: createHelm({ workRoot: env.OK_CONSOLE_CATALOG_WORK_DIR || CATALOG_WORK_DIR }), plans: createPlans(),
      log: (entry) => console.error(JSON.stringify(entry)),
    })
    // Interrupted operations of an earlier process become NeedsAttention from database facts at start; leftover
    // per-operation anchors are deleted by UID through the issuer on every pass (never by name).
    void service.interrupt()
    const timer = setInterval(() => { void service.reconcileAnchors() }, ANCHOR_PASS_MS)
    timer.unref?.()
    lifecycle = createLifecycleRoutes({ service, scopeFor: options.scopeFor, targetsFor: options.targetsFor, superAdmin: options.superAdmin })
  }
  return createAppCatalogHandler({ store, service: createCatalogService({ store, connector }), authorize: catalog.authorize,
    expectedOrigin: sessionRuntime.expectedOrigin, lifecycle })
}
