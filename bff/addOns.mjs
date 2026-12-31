// Add-on lifecycle, Increment A (ADR-046 programme; GitOps is the authoritative configuration source).
//
//   Installed   compiled into this Console release (src/addons/registry.ts; this list must match it, tested)
//   Enabled     per installation, declared in Helm/GitOps (`addOns.enabled`) and passed as OK_CONSOLE_ADDONS
//   Authorized  the session's permissions, unchanged: the BFF authorizes every read (clusters.read, R1)
//
// A page shows only when all three hold. Enablement is a product switch, not an authorization boundary: disabling an
// add-on removes its navigation and page, while every data read stays authorized per request. The Console core reads
// the resource inventory itself (Platform Overview, cluster detail), so it is never gated by an add-on.
// There is no runtime toggle: a change is a declarative configuration change and a rollout.
export const INSTALLED_ADD_ONS = Object.freeze(['resource-explorer', 'observability', 'security-posture', 'resource-map', 'app-catalog', 'object-storage'])

export class AddOnConfigurationError extends Error {
  constructor(problems) {
    super(`Invalid add-on configuration:\n- ${problems.join('\n- ')}`)
    this.name = 'AddOnConfigurationError'
    this.problems = problems
  }
}

// OK_CONSOLE_ADDONS: comma-separated installed add-on ids; empty enables none; unset enables every installed add-on.
// Unknown or repeated ids refuse startup. Returns the enabled ids in catalog order (frozen).
export function resolveEnabledAddOns(env = {}) {
  const value = env.OK_CONSOLE_ADDONS
  if (value === undefined) return INSTALLED_ADD_ONS
  const ids = String(value).split(',').map(id => id.trim()).filter(Boolean)
  const problems = []
  for (const id of new Set(ids)) {
    if (!INSTALLED_ADD_ONS.includes(id)) problems.push(`"${id}" is not an add-on of this Console release (installed: ${INSTALLED_ADD_ONS.join(', ')})`)
    if (ids.filter(item => item === id).length > 1) problems.push(`"${id}" is listed more than once`)
  }
  if (problems.length) throw new AddOnConfigurationError(problems)
  return Object.freeze(INSTALLED_ADD_ONS.filter(id => ids.includes(id)))
}
