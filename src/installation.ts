import { INSTALLATION_ELEMENT_ID, INSTALLATION_SCHEMA } from '../bff/installation.mjs'
import { DEFAULT_BRANDING, resolveBrandingValue, type BrandingLoadResult } from './branding/branding'
import { DEFAULT_DEPLOYMENT_POLICY, READ_ONLY_UNKNOWN, resolveDeploymentPolicyValue, type ConsoleDeploymentPolicy } from './deploymentPolicy'

// addOns: the add-on ids enabled for this installation; null when the BFF published none (every installed add-on).
// authentication: the sign-in methods the BFF accepts (bff/installation.mjs); null when not published.
export type AuthenticationMethods = { oidc: boolean; local: boolean; breakGlass: boolean; bootstrap: boolean }
// release: the verified release version (bff/release.mjs); null for a development build or anything unreadable.
export type Installation = { skills?: boolean; branding: BrandingLoadResult; policy: ConsoleDeploymentPolicy; addOns: readonly string[] | null; authentication: AuthenticationMethods | null; release: string | null }

// Reads the installation data the BFF (or the dev server) put into index.html. Synchronous, so the Console
// renders as early as before. No data block: static hosting without the BFF, built-in behaviour. A block
// that cannot be read fails closed: branding failure screen, read-only policy.
export function readInstallation(doc: Document = document): Installation {
  const element = doc.getElementById(INSTALLATION_ELEMENT_ID)
  if (!element) return { branding: { branding: DEFAULT_BRANDING, status: 'absent', errors: [] }, policy: DEFAULT_DEPLOYMENT_POLICY, addOns: null, authentication: null, release: null }
  let data: { skills?: unknown; schema?: unknown; branding?: unknown; deploymentPolicy?: unknown; addOns?: unknown; authentication?: unknown; release?: unknown }
  try {
    data = JSON.parse(element.textContent ?? '')
  } catch {
    data = {}
  }
  if (data?.schema !== INSTALLATION_SCHEMA) {
    return { branding: { branding: DEFAULT_BRANDING, status: 'invalid', errors: ['installation data unreadable'] }, policy: READ_ONLY_UNKNOWN, addOns: [], authentication: null, release: null }
  }
  return { ...(data.skills === true && { skills: true }), branding: resolveBrandingValue(data.branding), policy: resolveDeploymentPolicyValue(data.deploymentPolicy), addOns: resolveAddOns(data.addOns),
    authentication: resolveAuthentication(data.authentication), release: resolveRelease(data.release) }
}

// The same rule as the server: plain MAJOR.MINOR.PATCH or nothing, so a development build never looks like a release.
function resolveRelease(value: unknown): string | null {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/.test(value) ? value : null
}

/** The footer line for this build: "OpenKubes Console v<release>" or "OpenKubes Console · Development build". */
export const consoleReleaseLabel = (release: string | null) => release ? `OpenKubes Console v${release}` : 'OpenKubes Console · Development build'

// Only booleans count; anything else enables nothing. The server refuses unconfigured methods either way.
function resolveAuthentication(value: unknown): AuthenticationMethods | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const methods = value as Record<string, unknown>
  return { oidc: methods.oidc === true, local: methods.local === true, breakGlass: methods.breakGlass === true, bootstrap: methods.bootstrap === true }
}

// Absent: not published (every installed add-on). Present but malformed: none (fail closed).
function resolveAddOns(value: unknown): readonly string[] | null {
  if (value === undefined) return null
  const enabled = (value as { enabled?: unknown } | null)?.enabled
  return Array.isArray(enabled) && enabled.every(id => typeof id === 'string') ? Object.freeze([...enabled]) : []
}
