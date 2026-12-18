import { execFileSync } from 'node:child_process'

export const uid = '12345678-1234-1234-1234-123456789abc'
export const otherUid = '12345678-1234-1234-1234-123456789def'
export const ownership = { environmentId: 'dev', tenantId: 'operators' }
export const route = { id: 'dev-pull', clusterName: 'dev-example', expectedClusterUid: uid, ...ownership,
  endpoint: new URL('https://observer.example.test/api/console-observed-state/v0alpha2') }

export function certificateFixture(isCa: boolean) {
  const output = execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-keyout', '-', '-subj', '/CN=observer.example.test',
    '-addext', `basicConstraints=critical,CA:${isCa ? 'TRUE' : 'FALSE'}`,
    '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })
  const cert = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\n/.exec(output)?.[0]
  const key = /-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----\n/.exec(output)?.[0]
  if (!cert || !key) throw new Error('OpenSSL did not return the ephemeral TLS fixture.')
  return { cert, key }
}

export const profile = (cert: string, issuerCa = cert) => ({
  routeId: route.id, clusterUid: uid, apiServer: 'https://192.0.2.10:6443', apiCa: cert,
  oidcIssuer: 'https://identity.example.test/issuer', oidcClientId: 'example-kubectl', oidcIssuerCa: issuerCa,
})
