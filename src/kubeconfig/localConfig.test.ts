import { describe, expect, it } from 'vitest'
import { credentialFreeConfig } from './localConfig'

const ca = btoa('-----BEGIN CERTIFICATE-----\nZml4dHVyZQ==\n-----END CERTIFICATE-----\n')
const descriptor = {
  server: 'https://127.0.0.1:6443',
  apiCa: ca,
  issuer: 'https://127.0.0.1:8443/realms/oidc-poc-fixture',
  issuerCa: ca,
  clientId: 'ok-console-kubelogin-poc',
}

describe('development kubeconfig', () => {
  it('pins TLS, namespace and the exec configuration without credentials', () => {
    const output = credentialFreeConfig(JSON.stringify(descriptor), true)!
    const config = JSON.parse(output)
    expect(config.clusters).toEqual([{ name: 'ok-oidc-poc', cluster: { server: descriptor.server, 'certificate-authority-data': ca } }])
    expect(config.contexts[0].context.namespace).toBe('oidc-poc')
    expect(config.users[0].user).toEqual({ exec: {
      apiVersion: 'client.authentication.k8s.io/v1',
      command: 'kubectl',
      interactiveMode: 'IfAvailable',
      provideClusterInfo: false,
      args: ['oidc-login', 'get-token', '--grant-type=authcode', '--oidc-pkce-method=S256',
        '--token-cache-storage=keyring', '--listen-address=127.0.0.1:8000',
        '--oidc-redirect-url=http://127.0.0.1:8000', `--oidc-issuer-url=${descriptor.issuer}`,
        `--oidc-client-id=${descriptor.clientId}`, `--certificate-authority-data=${ca}`],
    } })
    expect(output).not.toMatch(/client-secret|insecure-skip|client-key|client-certificate|"token"/)
  })

  it('fails closed outside the explicit gate and without a descriptor', () => {
    expect(credentialFreeConfig(JSON.stringify(descriptor), false)).toBeUndefined()
    expect(credentialFreeConfig(undefined, true)).toBeUndefined()
  })

  it.each([
    { clientSecret: 'ignored' }, { exec: { command: 'anything' } },
    { server: 'https://kubernetes.example:6443' }, { server: 'https://a@127.0.0.1:6443' },
    { server: 'http://127.0.0.1:6443' }, { server: 'https://127.0.0.1:6443/path' },
    { issuer: 'https://127.0.0.1:8443/realms/production' }, { issuer: 'https://127.0.0.1:8443/realms/oidc-poc-demo?x=1' },
    { clientId: 'unreviewed' }, { apiCa: btoa('-----BEGIN PRIVATE KEY-----') },
    { issuerCa: null },
  ])('rejects overridden descriptor field %j', (override) => {
    expect(credentialFreeConfig(JSON.stringify({ ...descriptor, ...override }), true)).toBeUndefined()
  })
})
