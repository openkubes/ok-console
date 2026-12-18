import { describe, expect, it } from 'vitest'
import { renderDevCandidate } from './ok258-dev-candidate.mjs'
import { localIdentityPeer, validateLocalIdentityProfile } from '../../bff/security/localIdentityHttp.mjs'

const baseline = { metadata: { namespace: 'console' }, spec: { template: { spec: {
  containers: [{ name: 'console', image: 'current', env: [
    { name: 'OK_CONSOLE_OIDC_ENABLED', value: 'true' },
    { name: 'OK_CONSOLE_ENROLLMENT_FILE', value: '/enrollment/config.json' },
    { name: 'OK_CONSOLE_OIDC_CLIENT_ID', value: 'canonical' },
    { name: 'OK_CONSOLE_SESSION_EPOCH', value: 'canonical-epoch' },
    { name: 'OK_CONSOLE_POSTGRES_URL_FILE', value: '/db/url' },
    { name: 'OK_CONSOLE_LOCAL_ACCESS_MODE', value: 'breakglass' },
    { name: 'OK_CONSOLE_LOCAL_ACCESS_ACCOUNTS_FILE', value: '/local/accounts.json' },
    { name: 'OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE', value: '/local/pepper' },
    { name: 'OK_CONSOLE_LOCAL_TLS_CERT_FILE', value: '/receiver/tls.crt' },
    { name: 'OK_CONSOLE_LOCAL_TLS_KEY_FILE', value: '/receiver/tls.key' },
  ], volumeMounts: [{ name: 'enrollment', mountPath: '/enrollment' }, { name: 'database', mountPath: '/db' },
    { name: 'local-access', mountPath: '/local' }, { name: 'receiver', mountPath: '/receiver' }] }],
  volumes: [{ name: 'enrollment', configMap: { name: 'active-enrollment' } }, { name: 'database', secret: { secretName: 'canonical-db' } },
    { name: 'receiver', secret: { secretName: 'canonical-receiver-tls' } },
    { name: 'local-access', secret: { secretName: 'canonical-local', items: [{ key: 'accounts.json', path: 'accounts.json' }, { key: 'pepper', path: 'pepper' }] } }],
} } } }
const settings = { image: 'candidate', consoleOrigin: 'https://127.0.0.1:58676', gatewayOrigin: 'https://127.0.0.1:58679',
  operatorPin: 'a'.repeat(64), consoleClientPin: 'b'.repeat(64), targetCidr: '10.70.0.12/32', targetPort: 6443,
  databaseSelector: { 'cnpg.io/cluster': 'console-db' }, producerSelector: { app: 'observer' }, epoch: 'candidate-epoch', oidcClientId: 'candidate' }

describe('Kubernetes Local DEV candidate', () => {
  it('preserves existing input enrollment and isolates target credentials and egress', () => {
    const objects = renderDevCandidate(baseline, { ...settings, gatewayEnabled: true })
    const console = objects.find(o => o.kind === 'Deployment' && o.metadata.name === 'ok258-console')
    const worker = objects.find(o => o.kind === 'Deployment' && o.metadata.name === 'ok258-target-worker')
    expect(console.spec.replicas).toBe(1)
    expect(console.spec.selector).not.toEqual(worker.spec.selector)
    expect(console.spec.template.spec.containers[0].env).toEqual(expect.arrayContaining([
      ...baseline.spec.template.spec.containers[0].env.slice(0, 2),
      { name: 'OK_CONSOLE_LOCAL_ACCESS_MODE', value: 'disabled' },
      { name: 'OK_CONSOLE_POSTGRES_URL_FILE', value: '/run/ok258/postgres/url' },
    ]))
    expect(console.spec.template.spec.volumes.find(volume => volume.name === 'ok258-console-auth').secret.secretName)
      .toBe('ok258-console-auth')
    expect(JSON.stringify(console)).not.toMatch(/canonical-db|canonical-receiver-tls|canonical-local|accounts\.json|breakglass/)
    expect(JSON.stringify(console)).not.toContain('ok258-target-credential')
    expect(JSON.stringify(worker)).toContain('ok258-target-credential')
    expect(JSON.stringify(worker)).not.toContain('enrollment/config.json')
    expect(console.spec.template.spec.volumes.filter(volume => volume.secret?.optional).map(volume => volume.name))
      .toEqual(['ok258-profile', 'ok258-browser-tls', 'ok258-worker-client'])
    expect(worker.spec.template.spec.volumes.every(volume => !volume.secret.optional)).toBe(true)
    expect(objects.find(o => o.kind === 'NetworkPolicy' && o.metadata.name === 'ok258-target-worker-egress' &&
      o.spec.policyTypes.includes('Egress')).spec.egress).toEqual([
      { to: [{ ipBlock: { cidr: '10.70.0.12/32' } }], ports: [{ protocol: 'TCP', port: 6443 }] },
    ])
    expect(objects.filter(o => o.kind === 'Service').every(o => o.spec.type === undefined)).toBe(true)
    const policies = objects.filter(o => o.kind === 'NetworkPolicy')
    expect(new Set(policies.map(o => o.metadata.name)).size).toBe(4)
    expect(policies.map(o => o.spec.podSelector)).toEqual([
      console.spec.selector, console.spec.selector, worker.spec.selector, worker.spec.selector,
    ])
  })

  it('renders a candidate without credential references or worker traffic when disabled', () => {
    const objects = renderDevCandidate(baseline, settings)
    expect(JSON.stringify(objects)).not.toMatch(/ok258-target-worker|OK_CONSOLE_LOCAL_GATEWAY_|ok258-access-profile/)
    expect(objects.filter(o => o.kind === 'Deployment')).toHaveLength(1)
  })

  it.each(['canonical-epoch', ' canonical-epoch ', ' candidate-epoch '])('refuses an unsafe authentication epoch %s', epoch => {
    expect(() => renderDevCandidate(baseline, { ...settings, epoch })).toThrow(/distinct session epoch/)
  })

  it('admits only an explicit Kubernetes opt-in and accepts a verified, pinned client certificate', () => {
    const env = {
      NODE_ENV: 'production', KUBERNETES_SERVICE_HOST: '10.0.0.1', OK_CONSOLE_PROFILE: 'ok-kubernetes-dev',
      OK_CONSOLE_LOCAL_IDENTITY_ENABLED: 'true', OK_CONSOLE_ORIGIN: settings.consoleOrigin,
      OK_CONSOLE_SESSION_STORE_MODE: 'postgres', OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes',
      OK_CONSOLE_ENROLLMENT_FILE: '/enrollment/config.json', OK_CONSOLE_LOCAL_IDENTITY_CLIENT_CA_FILE: '/ca.pem',
      OK_CONSOLE_LOCAL_IDENTITY_CLIENT_SHA256: settings.operatorPin,
    }
    const socket = { encrypted: true, authorized: true, getPeerCertificate: () => ({ fingerprint256: 'AA:'.repeat(31) + 'AA' }) }
    expect(validateLocalIdentityProfile(env)).toBe(true)
    expect(() => validateLocalIdentityProfile({ ...env, OK_CONSOLE_LOCAL_ACCESS_MODE: 'breakglass' })).toThrow()
    expect(() => validateLocalIdentityProfile({ ...env, KUBERNETES_SERVICE_HOST: undefined })).toThrow()
    expect(() => validateLocalIdentityProfile({ ...env, OK_CONSOLE_LOCAL_IDENTITY_CLIENT_SHA256: undefined })).toThrow()
    expect(localIdentityPeer(env, socket)).toBe(true)
    expect(localIdentityPeer(env, { ...socket, authorized: false })).toBe(false)
    expect(localIdentityPeer(env, { ...socket, getPeerCertificate: () => ({ fingerprint256: 'BB' }) })).toBe(false)
    expect(localIdentityPeer(env, undefined)).toBe(false)
  })

  it('accepts password-single-operator assurance only with the explicit single-operator opt-in and no client-certificate material', () => {
    const base = {
      NODE_ENV: 'production', KUBERNETES_SERVICE_HOST: '10.0.0.1', OK_CONSOLE_PROFILE: 'ok-kubernetes-dev',
      OK_CONSOLE_LOCAL_IDENTITY_ENABLED: 'true', OK_CONSOLE_ORIGIN: settings.consoleOrigin,
      OK_CONSOLE_SESSION_STORE_MODE: 'postgres', OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes',
      OK_CONSOLE_ENROLLMENT_FILE: '/enrollment/config.json',
      OK_CONSOLE_LOCAL_IDENTITY_ASSURANCE: 'password-single-operator', OK_CONSOLE_LOCAL_SINGLE_OPERATOR: 'true',
    }
    expect(validateLocalIdentityProfile(base)).toBe(true)
    // Default-off: the opt-in is mandatory and an unknown assurance value is rejected.
    expect(() => validateLocalIdentityProfile({ ...base, OK_CONSOLE_LOCAL_SINGLE_OPERATOR: undefined })).toThrow()
    expect(() => validateLocalIdentityProfile({ ...base, OK_CONSOLE_LOCAL_IDENTITY_ASSURANCE: 'none' })).toThrow()
    // Client-certificate material must be absent so the two modes can never be confused.
    expect(() => validateLocalIdentityProfile({ ...base, OK_CONSOLE_LOCAL_IDENTITY_CLIENT_CA_FILE: '/ca.pem' })).toThrow()
    expect(() => validateLocalIdentityProfile({ ...base, OK_CONSOLE_LOCAL_IDENTITY_CLIENT_SHA256: settings.operatorPin })).toThrow()
    // Break-glass and failure injection remain forbidden on the in-cluster profile.
    expect(() => validateLocalIdentityProfile({ ...base, OK_CONSOLE_LOCAL_ACCESS_MODE: 'breakglass' })).toThrow()
    // No browser client certificate is required: the peer check is waived for this mode only.
    expect(localIdentityPeer(base, undefined)).toBe(true)
    expect(localIdentityPeer(base, { encrypted: true, authorized: false })).toBe(true)
    // The default client-cert mode is unaffected and still demands the pinned peer certificate.
    expect(localIdentityPeer({ ...base, OK_CONSOLE_LOCAL_IDENTITY_ASSURANCE: undefined }, undefined)).toBe(false)
  })

  it('requires explicit canonical opt-in, dedicated role, and enabled OIDC and break-glass', () => {
    const env = {
      NODE_ENV: 'production', KUBERNETES_SERVICE_HOST: 'test',
      OK_CONSOLE_PROFILE: 'ok-kubernetes-dev', OK_CONSOLE_ORIGIN: 'https://console.test',
      OK_CONSOLE_LOCAL_IDENTITY_ENABLED: 'true', OK_CONSOLE_LOCAL_CANONICAL: 'true',
      OK_CONSOLE_LOCAL_IDENTITY_ASSURANCE: 'password-single-operator', OK_CONSOLE_LOCAL_SINGLE_OPERATOR: 'true',
      OK_CONSOLE_LOCAL_POSTGRES_URL_FILE: '/run/local-db/url',
      OK_CONSOLE_LOCAL_OPERATOR_ID: 'd62f620e-a9da-480c-9168-a696e805b6d5',
      OK_CONSOLE_LOCAL_ACCESS_MODE: 'breakglass', OK_CONSOLE_OIDC_ENABLED: 'true',
      OK_CONSOLE_SESSION_STORE_MODE: 'postgres', OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes',
      OK_CONSOLE_ENROLLMENT_FILE: '/run/enrollment.json',
    }
    expect(validateLocalIdentityProfile(env)).toBe(true)
    for (const invalid of [
      { OK_CONSOLE_LOCAL_CANONICAL: undefined }, { OK_CONSOLE_LOCAL_OPERATOR_ID: undefined },
      { OK_CONSOLE_LOCAL_POSTGRES_URL_FILE: undefined }, { OK_CONSOLE_OIDC_ENABLED: 'false' },
      { OK_CONSOLE_LOCAL_ACCESS_MODE: 'disabled' }, { OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK: 'true' },
    ]) expect(() => validateLocalIdentityProfile({ ...env, ...invalid })).toThrow()
  })

  it('renders the password-single-operator candidate without browser client-certificate material, keeping worker mTLS isolation', () => {
    const objects = renderDevCandidate(baseline, { ...settings, operatorPin: undefined, assurance: 'password-single-operator', gatewayEnabled: true })
    const console = objects.find(o => o.kind === 'Deployment' && o.metadata.name === 'ok258-console')
    const worker = objects.find(o => o.kind === 'Deployment' && o.metadata.name === 'ok258-target-worker')
    const consoleEnv = console.spec.template.spec.containers[0].env
    expect(consoleEnv).toEqual(expect.arrayContaining([
      { name: 'OK_CONSOLE_LOCAL_IDENTITY_ASSURANCE', value: 'password-single-operator' },
      { name: 'OK_CONSOLE_LOCAL_SINGLE_OPERATOR', value: 'true' },
    ]))
    // No browser client certificate anywhere in the console: env var, pin or operator CA volume.
    expect(JSON.stringify(console)).not.toMatch(/OK_CONSOLE_LOCAL_IDENTITY_CLIENT_CA_FILE|OK_CONSOLE_LOCAL_IDENTITY_CLIENT_SHA256|ok258-operator/)
    // The gateway and the isolated worker credential path are retained unchanged.
    expect(JSON.stringify(console)).toContain('OK_CONSOLE_LOCAL_GATEWAY_ORIGIN')
    expect(JSON.stringify(worker)).toContain('ok258-target-credential')
    expect(JSON.stringify(worker)).toContain('OK_GATEWAY_WORKER_CLIENT_SHA256')
    expect(console.spec.template.spec.volumes.some(volume => volume.name === 'ok258-operator')).toBe(false)
    expect(console.spec.template.spec.volumes.some(volume => volume.name === 'ok258-console-tls')).toBe(true)
  })
})
