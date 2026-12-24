# Federated and Native Get Kubeconfig lab (disposable)

`node scripts/federated-lab/run.mjs <evidence-dir>` qualifies the complete journey on a test-owned stack and removes
it afterwards (Docker and kind baselines are compared before and after):

Keycloak sign-in → Console → cluster **Access** tab → kubeconfig → `kubectl` (+ kubelogin) → Kubernetes API

| Component | Lab | Same as Shared DEV |
| --- | --- | --- |
| Identity provider | Keycloak 26.6.4 (DEV image digest), HTTPS, realm `lab` | Keycloak `openkubes` realm |
| Console | BFF from this tree, OIDC sign-in, PostgreSQL sessions, own HTTPS | same code, environment configuration |
| Target | kind v1.34 API server with structured `AuthenticationConfiguration` (ADR-046 pilot shape) | target cluster API server |
| Observation | unchanged OpenKubes Producer, primary catalogue + UID-pinned Pull route (mTLS, SPIFFE client) | Producer per cluster |
| Native | pilot `access.yaml` + `admission.yaml` inside the disposable cluster only (never `admin-binding.yaml`), 1 h seed | gated (C2, R1, #616) |

Checks: Access states per identity; kubeconfig contract (no credentials, authcode + PKCE, issuer, client, CA,
`127.0.0.1:8000`); `kubectl auth whoami` = `oidc:<sub>` + `oidc:<group>`; RBAC allow/deny; Console-mapped identity
without RBAC denied by Kubernetes; unmapped identity denied by the Console; invalid token 401; token valid until `exp`,
then 401, then kubelogin re-authenticates; Native not provisioned for an unmapped subject, plain ServiceAccount
kubeconfig, own namespace allowed, sibling and access namespaces forbidden, revoke → token rejected → Revoked.

Lab-only configuration (no product code): Keycloak frontend URLs on `localhost` with dynamic backchannel URLs, and the
API server's `discoveryURL` on `host.docker.internal`, so host clients and the kind API server see the same issuer. The
lab runs the Console-issued kubeconfig with two operator-side changes: token cache `none` instead of the macOS keyring,
and a captured browser launch to drive the login. Prerequisites: Docker, kind, kubectl, kubelogin, Python 3.12, a free
`127.0.0.1:8000`, and the openkubes checkout (Producer, pilot fixtures).

Not covered here: the ADR-046 signed `amr∋otp` API-server rule (needs the signed-AMR Keycloak flow), Native seed
renewal (issuer self-renewal Role in openkubes #616), Local account deactivation (Local accounts), Local Gateway (OK-258 runner).
