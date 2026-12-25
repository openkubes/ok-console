// ADR-046 amendment (final access model), decision 5: protected namespaces are never Developer assignment targets, at
// either level. One central list per installation: the BFF refuses them (400 PROTECTED_NAMESPACE), the all-namespaces
// reconcile skips them, and the access-setup admission guard (accessSetup.mjs) is rendered from the same list, so the
// cluster refuses them whoever writes. The list limits Developer assignment targets only: it never narrows what a
// Super Admin (inventory.all) sees, and a Super Admin's administrative Kubernetes access comes only from the cluster
// owner's own binding (access setup), never from a Console write.
//
// Entries are exact namespace names or prefixes ending in `*` (for example `openkubes-*`).
export const DEFAULT_PROTECTED_NAMESPACES = Object.freeze(['kube-system', 'kube-public', 'kube-node-lease', 'openkubes-*', 'argocd',
  'flux-system', 'crossplane-system', 'cert-manager'])

const ENTRY = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$|^[a-z0-9][-a-z0-9]{0,61}\*$/
const NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/

export class ProtectedNamespacesConfigurationError extends Error {
  constructor() { super('Invalid protected namespace configuration.') }
}

/**
 * The installation's protected list. `OK_CONSOLE_PROTECTED_NAMESPACES` (comma-separated) replaces the default;
 * `OK_CONSOLE_NAMESPACE` (the Console's own namespace) is always added. Invalid entries fail the start (fail closed).
 */
export function protectedNamespacesFrom(env = {}) {
  const configured = env.OK_CONSOLE_PROTECTED_NAMESPACES
  const entries = configured === undefined ? [...DEFAULT_PROTECTED_NAMESPACES]
    : configured.split(',').map(item => item.trim()).filter(Boolean)
  if (env.OK_CONSOLE_NAMESPACE !== undefined) entries.push(env.OK_CONSOLE_NAMESPACE)
  if (!entries.length || entries.some(item => typeof item !== 'string' || !ENTRY.test(item))) throw new ProtectedNamespacesConfigurationError()
  return Object.freeze([...new Set(entries)])
}

/** Exact names and prefixes, for the admission policy (CEL has startsWith; no glob). */
export const splitProtected = list => ({
  names: list.filter(item => !item.endsWith('*')),
  prefixes: list.filter(item => item.endsWith('*')).map(item => item.slice(0, -1)),
})

export const isProtected = (namespace, list) => typeof namespace !== 'string' || !NAME.test(namespace) ||
  list.some(item => item.endsWith('*') ? namespace.startsWith(item.slice(0, -1)) : namespace === item)
