import type { Cluster } from '../domain/contracts'

export const kubeconfigClusterId = 'cluster-ok-oidc-poc'
export const kubeconfigNamespace = 'oidc-poc'

type Descriptor = { server: string; apiCa: string; issuer: string; issuerCa: string; clientId: string }

function loopbackHttps(value: unknown, path: RegExp): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === '127.0.0.1' && !!url.port
      && !url.username && !url.password && !url.search && !url.hash && path.test(url.pathname)
      && value === url.origin + (url.pathname === '/' ? '' : url.pathname)
  } catch {
    return false
  }
}

function certificate(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 12_000) return false
  try {
    return /^-----BEGIN CERTIFICATE-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END CERTIFICATE-----\r?\n?$/.test(atob(value))
  } catch {
    return false
  }
}

export function credentialFreeConfig(raw: string | undefined, enabled: boolean): string | undefined {
  if (!enabled || !raw) return
  let input: Descriptor
  try {
    input = JSON.parse(raw)
  } catch {
    return
  }
  if (!input || Object.keys(input).sort().join(',') !== 'apiCa,clientId,issuer,issuerCa,server'
    || !loopbackHttps(input.server, /^\/$/) || !loopbackHttps(input.issuer, /^\/realms\/oidc-poc-[a-z0-9]+$/)
    || input.clientId !== 'ok-console-kubelogin-poc' || !certificate(input.apiCa) || !certificate(input.issuerCa)) return

  // Kubernetes accepts JSON kubeconfigs. Serialization keeps configuration values out of the exec command syntax.
  const name = 'ok-oidc-poc'
  return JSON.stringify({
    apiVersion: 'v1',
    kind: 'Config',
    clusters: [{ name, cluster: { server: input.server, 'certificate-authority-data': input.apiCa } }],
    contexts: [{ name, context: { cluster: name, user: name, namespace: kubeconfigNamespace } }],
    'current-context': name,
    users: [{ name, user: { exec: {
      apiVersion: 'client.authentication.k8s.io/v1',
      command: 'kubectl',
      interactiveMode: 'IfAvailable',
      provideClusterInfo: false,
      args: [
        'oidc-login', 'get-token',
        '--grant-type=authcode',
        '--oidc-pkce-method=S256',
        '--token-cache-storage=keyring',
        '--listen-address=127.0.0.1:8000',
        '--oidc-redirect-url=http://127.0.0.1:8000',
        `--oidc-issuer-url=${input.issuer}`,
        `--oidc-client-id=${input.clientId}`,
        `--certificate-authority-data=${input.issuerCa}`,
      ],
    } } }],
  }, null, 2) + '\n'
}

export const localKubeconfig = import.meta.env.DEV
  && ['127.0.0.1', 'localhost'].includes(window.location.hostname)
  && import.meta.env.VITE_CONSOLE_PUBLIC_DEMO !== 'true'
  && import.meta.env.VITE_CONSOLE_DATA_MODE === 'fixture'
  && import.meta.env.VITE_CONSOLE_AUTH_MODE === 'prototype'
  ? credentialFreeConfig(import.meta.env.VITE_OK_CONSOLE_DEV_KUBECONFIG, true)
  : undefined

export const localKubeconfigCluster: Cluster = {
  id: kubeconfigClusterId,
  name: 'ok-oidc-poc',
  role: 'Workload cluster',
  provider: 'kind',
  profile: 'Disposable development · Native Kubernetes OIDC',
  version: 'Unobserved',
  region: 'Local',
  readiness: 'Unknown',
  compatibility: 'Read only',
  contractVersion: 'Development descriptor',
  revision: 'Unobserved',
  evidenceId: '',
  capabilities: [],
  capabilityCount: 0,
  lifecycle: [],
}
