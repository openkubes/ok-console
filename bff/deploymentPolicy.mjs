// Deployment policy: one explicit setting, independent of branding.
//
//   OK_CONSOLE_DEPLOYMENT_POLICY unset         built-in behaviour, unchanged
//   OK_CONSOLE_DEPLOYMENT_POLICY=fixture-read-only
//       fixture data only, always read-only: no cluster create/register, no live cluster access,
//       no dry-run runner, no write APIs except signing in and out.
//
export const DEPLOYMENT_POLICY_FIXTURE_READ_ONLY = 'fixture-read-only'
export const DEPLOYMENT_POLICY_OBSERVED_READ_ONLY = 'observed-read-only'
export const KUBERNETES_LOCAL_PROFILE = 'ok-kubernetes-dev'
// Standalone installation (ADR-046 amendment, Helm chart): in-cluster Local identity with mandatory TOTP as the
// possession factor, a normal (not read-only) installation, first administrator only through bootstrap-admin.
export const STANDALONE_PROFILE = 'standalone'
export const canonicalLocalAccess = env => env.OK_CONSOLE_PROFILE === KUBERNETES_LOCAL_PROFILE &&
  env.OK_CONSOLE_LOCAL_IDENTITY_ENABLED === 'true' && env.OK_CONSOLE_LOCAL_CANONICAL === 'true'
const API_ROOT = '/api/console/v0'
// The only state-changing requests allowed under fixture-read-only: signing in, refreshing and ending a
// session. Exact method and exact path, as routed in bff/security/*. Everything else that is not GET/HEAD,
// including any auth or identity endpoint added later, is refused by default.
export const AUTHENTICATION_WRITES = Object.freeze([
  Object.freeze({ method: 'POST', path: `${API_ROOT}/auth/local` }), // exceptional local sign-in (localAccessHttp)
  Object.freeze({ method: 'POST', path: `${API_ROOT}/local-identity/login` }), // local identity sign-in (localIdentityHttp)
  Object.freeze({ method: 'POST', path: `${API_ROOT}/auth/session/rotate` }), // session refresh (httpSession)
  Object.freeze({ method: 'DELETE', path: `${API_ROOT}/auth/session` }), // sign-out (httpSession)
])

// The only other state-changing request allowed under fixture-read-only: starting a fixture
// investigation, which evaluates a loaded synthetic pack in memory and never contacts a cluster or a model
// (bff/investigations). Exact method and path; result and evidence reads are GET.
export const FIXTURE_EVALUATION_WRITES = Object.freeze([
  Object.freeze({ method: 'POST', path: `${API_ROOT}/investigations` }),
])

export class DeploymentPolicyError extends Error {
  constructor(problems) {
    super(`Invalid deployment policy configuration:\n- ${problems.join('\n- ')}`)
    this.name = 'DeploymentPolicyError'
    this.problems = problems
  }
}

// Returns null for the default, or a frozen read-only policy. Throws DeploymentPolicyError.
export const resolveDeploymentPolicy = (env = {}) => {
  const kubernetesLocal = env.OK_CONSOLE_PROFILE === KUBERNETES_LOCAL_PROFILE && env.OK_CONSOLE_LOCAL_IDENTITY_ENABLED === 'true'
  const canonicalLocal = canonicalLocalAccess(env)
  const isolatedLocal = kubernetesLocal && !canonicalLocal
  const value = env.OK_CONSOLE_DEPLOYMENT_POLICY ?? (isolatedLocal ? DEPLOYMENT_POLICY_OBSERVED_READ_ONLY : undefined)
  const enroll = env.OK_CONSOLE_ENROLLMENT_FILE !== undefined
  if (enroll && value === DEPLOYMENT_POLICY_FIXTURE_READ_ONLY) {
    throw new DeploymentPolicyError(['Enrollment requires a live installation.'])
  }
  if (value === undefined && !enroll) return null
  if (value !== undefined && value !== DEPLOYMENT_POLICY_FIXTURE_READ_ONLY && value !== DEPLOYMENT_POLICY_OBSERVED_READ_ONLY) {
    throw new DeploymentPolicyError([`OK_CONSOLE_DEPLOYMENT_POLICY must be unset or "fixture-read-only" or "observed-read-only" (is "${value}")`])
  }
  const problems = []
  const observed = value === DEPLOYMENT_POLICY_OBSERVED_READ_ONLY || enroll
  if (observed) {
    const url = URL.parse(env.OK_CONSOLE_OBSERVED_STATE_URL ?? '')
    if (env.OK_CONSOLE_OBSERVED_STATE_MODE !== 'openkubes' || url?.protocol !== 'https:' ||
      url.pathname !== '/api/console-observed-state/v0alpha2' || url.username || url.password || url.search || url.hash ||
      !['CA', 'CLIENT_CERT', 'CLIENT_KEY'].every(name => env[`OK_CONSOLE_OBSERVED_STATE_${name}_FILE`]?.startsWith('/'))) {
      problems.push('observed-read-only requires the OpenKubes HTTPS observed-state v0alpha2 source with mounted mutual TLS files')
    }
    if (env.OK_CONSOLE_SESSION_STORE_MODE !== 'postgres' || env.OK_CONSOLE_DEV_PROTOTYPE_ENABLED === 'true' ||
      env.OK_CONSOLE_BFF_ENABLE_FAILURE_INJECTION === 'true' || env.OK_CONSOLE_INVESTIGATION_PACKS_DIR !== undefined) {
      problems.push('observed-read-only requires PostgreSQL sessions and forbids prototype auth, failure injection and fixture investigations')
    }
  } else if ((env.OK_CONSOLE_OBSERVED_STATE_MODE ?? 'fixture') !== 'fixture') {
    problems.push('OK_CONSOLE_OBSERVED_STATE_MODE must be "fixture": the policy forbids live cluster access')
  }
  if (value !== undefined && env.OK_CONSOLE_DRY_RUN_URL !== undefined) problems.push('OK_CONSOLE_DRY_RUN_URL must not be set: the policy forbids a dry-run runner')
  if (problems.length) throw new DeploymentPolicyError(problems)
  return Object.freeze({ name: value ?? 'default', clusterLifecycle: value === undefined, liveClusterAccess: observed,
    writeApis: value === undefined, ...(enroll && !isolatedLocal ? { enrollment: true } : {}),
    ...(canonicalLocal ? { canonicalLocalLogin: true } : {}) })
}

// Server-side enforcement for API requests. Cluster operations are refused for every method. GET and
// HEAD stay available: every existing GET route only projects source.readSnapshot() (audited in
// deploymentPolicy.test.ts against the real BFF). Any other method needs an exact allowlist entry; the raw
// path must match, so encoded or differently spelled variants are refused too.
export const deploymentPolicyAllows = (policy, method, pathname) => {
  if (!policy || policy.name === 'default') return true
  let path
  try { path = decodeURIComponent(pathname).toLowerCase() } catch { return false }
  if (/\/operations(?:\/|$)/.test(path)) return false
  if (policy.name === DEPLOYMENT_POLICY_OBSERVED_READ_ONLY && policy.observedOkai && method === 'POST' &&
      (pathname === API_ROOT + '/settings/okai' || /^\/api\/console\/v0\/investigations\/inv-[a-f0-9-]{36}\/turn$/.test(pathname))) return true
  if (policy.name === DEPLOYMENT_POLICY_OBSERVED_READ_ONLY && /\/investigations(?:\/|$)/.test(path)) {
    if ((policy.liveWorkloadPilot !== true && !policy.observedOkai) || pathname !== path) return false
    return (method === 'POST' && pathname === `${API_ROOT}/investigations`)
      || (method === 'GET' && pathname.startsWith(`${API_ROOT}/investigations/`))
  }
  if (method === 'GET' || method === 'HEAD') return true
  if (policy.enrollment === true && ((method === 'POST' && pathname === `${API_ROOT}/enrollment/terminal`) ||
    (['POST', 'DELETE'].includes(method) && pathname === `${API_ROOT}/enrollment`))) return true
  return [...AUTHENTICATION_WRITES, ...FIXTURE_EVALUATION_WRITES].some((entry) => entry.method === method && entry.path === pathname)
}

// What the Console reads at startup to label the UI. The server enforces the policy either way.
export const deploymentPolicyDocument = (policy) => ({
  schema: 'openkubes.console.deployment-policy/v1',
  policy: policy?.name ?? 'default',
  clusterLifecycle: policy ? policy.clusterLifecycle : true,
  ...(policy?.enrollment ? { enrollment: true } : {}),
  ...(policy?.liveWorkloadPilot === true ? { liveWorkloadPilot: true } : {}),
  ...(policy?.observedOkai ? { observedOkai: true } : {}),
  ...(policy?.canonicalLocalLogin ? { canonicalLocalLogin: true } : {}),
})
