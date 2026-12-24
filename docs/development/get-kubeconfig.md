# Get kubeconfig for a DEV cluster

Sign in to the DEV Console, open the cluster, select **Get kubeconfig** and, under **Federated OIDC access**, **Download kubeconfig** (or **Copy kubeconfig**). The
action is available for an explicitly enabled profile with a current, active
Pull enrollment. Both the source and its cluster evidence must be current within
the five-minute freshness window. The file contains the cluster's public API endpoint and CA,
plus instructions for a fixed OIDC exec plugin. It contains no login credentials.
The Console's primary hosting-observation route is ineligible for downloads when its UID matches `OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID` and its endpoint matches the primary observation endpoint.
The availability endpoint returns a generic HTTP 404 for an ineligible cluster in place of `{available:false}` to keep eligibility denials uniform.

## Cluster access in the Console

**Get kubeconfig** opens the cluster's **Access** tab. It lists the three methods, each with its own state:

| Method | Kubeconfig | States the Console can show |
| --- | --- | --- |
| Native Kubernetes access | ServiceAccount token for the account mapped to you; expires on its own; revocable | Available (with lifetime), Not provisioned on this cluster, Not offered |
| Local Gateway access | Console-issued gateway token (Local accounts); revocable; installation policy sets the lifetime | Available, Temporarily unavailable, For Local accounts only, Not offered |
| Federated OIDC access | No credentials; kubelogin signs in through the identity provider | Available, Not offered |

The states come from the existing availability routes, which keep their denials generic on purpose. Kubernetes RBAC
on the cluster stays the authority for every method.

## Operator prerequisites

- Install `kubectl` and [int128/kubelogin v1.36.5](https://github.com/int128/kubelogin/releases/tag/v1.36.5).
  Verify the release archive checksum and make `kubectl-oidc_login` available on
  your `PATH`.
- Unlock your OS keyring. Kubelogin caches credentials there. Its browser flow
  uses authorization code with PKCE S256 and requires local port
  `127.0.0.1:8000`. Register `http://127.0.0.1:8000` on the cluster's public
  OIDC client.
- Reach the Kubernetes API endpoint and the OIDC issuer directly from your
  workstation. For a private API, connect to the appropriate network or VPN
  before using the file. The Console does not proxy either connection.

For example, run `kubectl --kubeconfig ./dev-example.kubeconfig get pods -n <namespace>`
with a namespace where Kubernetes RBAC grants you permission. Follow the
kubelogin browser sign-in prompt. The cluster's OIDC configuration must accept
the issuer and audience and map the resulting identity to its native RBAC.

## Provision an access profile

Use an existing operator context whose TLS settings already verify the Kubernetes
API endpoint. The following command uses that same context for the server, public
CA, and live `kube-system` namespace UID. It emits one JSON profile entry using
system trust for the OIDC issuer. Set `route_id` to the ID of the explicitly
pinned Pull route, which may differ from the displayed cluster name.
The provisioning command requires CA data and rejects contexts that use only system trust for the Kubernetes API server.

```bash
(
  set -euo pipefail
  context=dev-example
  route_id=dev-example-pull
  oidc_issuer=https://identity.example.test
  oidc_client_id=dev-example-kubectl

  config=$(kubectl --context "$context" config view --minify --flatten --raw \
    -o 'jsonpath={.clusters[0].cluster.server}{"\n"}{.clusters[0].cluster.certificate-authority-data}{"\n"}{.clusters[0].cluster.insecure-skip-tls-verify}{"\n"}{.clusters[0].cluster.tls-server-name}{"\n"}')
  mapfile -t fields <<< "$config"
  [[ ${fields[0]} == https://* && -n ${fields[1]:-} &&
     ${fields[2]:-false} == false && -z ${fields[3]:-} ]]
  cluster_uid=$(kubectl --context "$context" get namespace kube-system -o 'jsonpath={.metadata.uid}')
  api_ca=$(printf '%s' "${fields[1]}" | base64 --decode)
  jq -n --arg routeId "$route_id" --arg clusterUid "$cluster_uid" \
    --arg apiServer "${fields[0]}" --arg apiCa "$api_ca" \
    --arg oidcIssuer "$oidc_issuer" --arg oidcClientId "$oidc_client_id" \
    '{ $routeId, $clusterUid, $apiServer, $apiCa, $oidcIssuer, $oidcClientId, oidcIssuerSystemTrust: true }'
)
```

Mount a JSON array of entries read-only and set
`OK_CONSOLE_KUBECONFIG_PROFILES_FILE` to its absolute path:

| Field | Value |
| --- | --- |
| `routeId` | ID of a pinned Pull enrollment route |
| `clusterUid` | Live `kube-system` UID, equal to the route's `expectedClusterUid` |
| `apiServer` | Verified Kubernetes API HTTPS URL |
| `apiCa` | Public Kubernetes API CA certificate or bundle in PEM |
| `oidcIssuer` | Exact HTTPS issuer configured on the Kubernetes API |
| `oidcClientId` | Public OIDC client ID |
| `oidcIssuerCa` or `oidcIssuerSystemTrust` | One issuer trust setting. Supply a PEM CA bundle for a private issuer or use the literal boolean `true` for system trust. |

URLs exclude user information, query strings and fragments. Use only CA
certificate blocks in the PEM values. A route or UID can appear only once.
A configured file requires the existing `OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE`
for pseudonymous access audit events. The BFF loads and validates the entire
file at startup. Restart the BFF to apply any profile change, including CA
rotation. Invalid or unreadable configuration prevents startup. An unset
variable or an explicit empty array disables the endpoints.

Enable this feature only on trusted DEV installations with live OpenKubes
enrollment, PostgreSQL sessions, and ordinary local or federated Console login.
Use the BFF data mode and the matching Console authentication mode.
Production deployments must leave the profiles variable unset. Fixture and
prototype runtimes reject the setting. Outbound-connected and unpinned routes
are unsupported. Standalone Console can use ordinary local authentication and
requires no Keycloak installation. Each downloadable cluster still needs its
own Kubernetes OIDC integration. Non-OIDC clusters are unsupported.

## Access and revocation

The BFF checks the Console session, cluster scope, active enrollment and a
fresh mTLS observation before each download. Kubernetes and the identity
provider handle authentication for kubectl. Native Kubernetes RBAC controls
what the operator can read. Kubelogin caches tokens in the OS keyring, so removing
a RoleBinding takes effect on the next Kubernetes request, while disabling an
IdP user takes effect once the cached token ceases to be accepted. Deregistering a cluster
stops new downloads. Files that were already downloaded can still be used
while authentication succeeds and Kubernetes RBAC grants access.
