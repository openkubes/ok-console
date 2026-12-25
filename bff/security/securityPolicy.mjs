import { createHash } from 'node:crypto'
import { sessionLifetimesFor } from './session.mjs'

const prefix = 'OK_CONSOLE_SECURITY_'
const supportedKeys = new Set(['MANAGEMENT', 'PROFILE', 'LOCAL_TOTP', 'IDLE_MINUTES', 'MAXIMUM_MINUTES'])
const settingsPermission = 'security.settings.manage'
const minute = 60_000
const validMfa = (methods) => methods.includes('pwd') && methods.includes('otp')
const revisionOf = (policy) => createHash('sha256').update(JSON.stringify(policy)).digest('hex')

export { settingsPermission }

export function loadSecurityPolicy(env, { ordinaryLocal, requiredAmr, fixtureOidcSessions = false }) {
  const configured = Object.keys(env).filter(name => name.startsWith(prefix))
  if (configured.some(name => !supportedKeys.has(name.slice(prefix.length)))) throw new Error('Unknown Security policy setting.')
  const mode = env[prefix + 'MANAGEMENT']
  if (mode === undefined) {
    if (configured.length) throw new Error('Security policy management mode is required.')
    return null
  }
  if (!['deployment', 'console'].includes(mode) || fixtureOidcSessions || env.OK_CONSOLE_SESSION_STORE_MODE !== 'postgres') {
    throw new Error('Invalid Security policy management mode.')
  }
  const deploymentProfile = env[prefix + 'PROFILE']
  const isolated = deploymentProfile === 'isolated-local'
  const oidcEnabled = env.OK_CONSOLE_OIDC_ENABLED === 'true'
  if (isolated ? !(ordinaryLocal && env.OK_CONSOLE_PROFILE === 'ok-local' && env.NODE_ENV === 'development'
    && ['127.0.0.1', '::1'].includes(env.OK_CONSOLE_BFF_HOST) && !oidcEnabled)
    : !['shared-dev', 'production'].includes(deploymentProfile)) {
    throw new Error('Invalid Security policy deployment profile.')
  }
  if ((!ordinaryLocal && !oidcEnabled) || (ordinaryLocal && !isolated && env.OK_CONSOLE_PROFILE !== 'standalone')) {
    throw new Error('Security policy requires an ordinary sign-in method with supported MFA.')
  }
  const localTotp = env[prefix + 'LOCAL_TOTP'] ?? 'required'
  if (localTotp !== 'required' && !(localTotp === 'optional' && isolated)) {
    throw new Error('Optional Local TOTP requires isolated local development.')
  }
  if (oidcEnabled && !validMfa(requiredAmr)) {
    throw new Error('Security policy requires signed OIDC pwd and otp.')
  }
  const minutes = (value) => typeof value === 'string' && /^[1-9][0-9]{0,3}$/.test(value) ? Number(value) : NaN
  const idleMinutes = minutes(env[prefix + 'IDLE_MINUTES'] ?? '60')
  const maximumMinutes = minutes(env[prefix + 'MAXIMUM_MINUTES'])
  if (!(idleMinutes <= maximumMinutes && maximumMinutes <= 1440)) {
    throw new Error('Security policy requires 1–1440 session minutes and idle no greater than maximum.')
  }
  const policy = { management: mode, deploymentProfile, localEnabled: ordinaryLocal, localTotp,
    oidcEnabled, requiredAmr: oidcEnabled ? [...new Set(requiredAmr)].sort() : [], idleMinutes, maximumMinutes }
  return Object.freeze({ ...policy, revision: revisionOf(policy), editable: false })
}

export const isOrdinarySession = (method) => method === 'Local' || method === 'OIDC'

export function securityLifetimesFor(policy, method, authorizationRevision) {
  if (!policy || !isOrdinarySession(method) || authorizationRevision.startsWith('local-mfa:')) {
    return sessionLifetimesFor(method)
  }
  return { idleMs: policy.idleMinutes * minute, absoluteMs: policy.maximumMinutes * minute }
}

export function securityPolicyAllows(policy, context) {
  if (!isOrdinarySession(context.subject.method)) return true
  if (context.securityPolicyRevision !== policy?.revision) return false
  if (!policy || context.subject.method !== 'Local' || context.authorizationRevision.startsWith('local-mfa:')) return true
  return policy.localTotp === 'optional' || context.subject.assurance.includes('TOTP')
}
