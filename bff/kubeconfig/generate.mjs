// JSON is valid YAML and kubectl accepts it as a kubeconfig.
export function generateKubeconfig(name, profile) {
  return JSON.stringify({
    apiVersion: 'v1',
    kind: 'Config',
    clusters: [{ name, cluster: { server: profile.apiServer, 'certificate-authority-data': profile.apiCa } }],
    contexts: [{ name, context: { cluster: name, user: name } }],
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
        `--oidc-issuer-url=${profile.oidcIssuer}`,
        `--oidc-client-id=${profile.oidcClientId}`,
        ...(profile.oidcIssuerCa ? [`--certificate-authority-data=${profile.oidcIssuerCa}`] : []),
      ],
    } } }],
  }, null, 2) + '\n'
}
