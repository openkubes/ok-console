# openkubes-console Helm chart

One chart for the OpenKubes Console, as specified by the ADR-046 amendment (standalone installation). It renders the
reviewed manifests from `deploy/kubernetes/base` (Deployment, Service, ServiceAccount, default-deny NetworkPolicy,
PDB). It adds an optional Ingress, bundled or external PostgreSQL, schema migrations as init containers of the Console
pod, optional Outbound registration, and generated keys and certificates.

Nothing secret goes into values. Passwords, session envelope keys, the pepper and the chart CA are generated in the
cluster on first install and read back with `lookup` on every upgrade, so they never change. External credentials
stay in Secrets you create.

## Install

```sh
helm install console deploy/helm/openkubes-console -n openkubes --create-namespace --wait --timeout 10m \
  --set image.digest=sha256:<digest> --set console.origin=https://console.example.com
```

`--wait` works for install and upgrade: the migrations run in init containers before the Console container starts,
so there is no Helm hook to wait for.

Build the image with `VITE_CONSOLE_DATA_MODE=bff`, for example:
`docker build --build-arg VITE_CONSOLE_DATA_MODE=bff --build-arg VITE_CONSOLE_AUTH_MODE=local-oidc .`
No Console image is published for this chart yet.

## First administrator (Local identity)

After install the Console has no account and refuses every Local sign-in. Create the first administrator with an
attended, one-time command:

```sh
kubectl -n openkubes exec -it deploy/console-console -- /nodejs/bin/node bff/cli/bootstrapAdmin.mjs --reason "<why, who, ticket>"
```

- Authority is your own Kubernetes RBAC: `pods/exec` in the release namespace.
- Username and password are read from the protected TTY prompt.
- The command refuses when an administrator already exists.
- The administrator enrols TOTP at first sign-in.

There is no default password, no generated admin secret and no setup URL.

The chart only makes this possible:

- the pod carries the database, envelope key and pepper settings as files;
- `node` lives at `/nodejs/bin/node` in the distroless image (the chart also puts `/nodejs/bin` on `PATH`);
- TTY exec works.

**Required Console version.** Local identity uses the `standalone` profile (`OK_CONSOLE_PROFILE=standalone`,
`identity.local.profile`), introduced with mandatory Local TOTP and `bootstrapAdmin` in #324. Older images refuse to
start (fail closed: `IdentityError`). Build with `VITE_CONSOLE_AUTH_MODE=local` (or `local-oidc`) and
`VITE_CONSOLE_DATA_MODE=bff`.

The chart never sets what the profile forbids: exceptional access (`OK_CONSOLE_LOCAL_ACCESS_MODE` stays `disabled`),
recovery, a deployment policy, insecure loopback PostgreSQL, the single-operator or client-certificate assurance
settings, the canonical OK-258 switch, prototype auth or failure injection. The session envelope keys also seal TOTP
secrets, so they are generated once and preserved across upgrades like every other generated value.

## Values

| Key | Default | Meaning |
| --- | --- | --- |
| `image.digest` / `image.tag` | — | Exactly one is required. Prefer `digest`. |
| `console.origin` | — | Exact external HTTPS origin (required). |
| `console.environmentId`, `console.tenantId` | sample observation's (`community-preview`), `platform` | Authorization scope. Sessions only see observations of this environment: without a Producer it must be the built-in sample's `community-preview` (the default); with a Producer set it to the Producer's `environmentId` (required). |
| `console.sessionEpoch`, `console.authorizationRevision` | `<release>-1`, `v1` | Changing either ends all sessions. |
| `identity.local.enabled` | `true` | Local accounts with mandatory MFA. When enabled, the Console serves HTTPS itself with a certificate from the chart CA. |
| `identity.oidc.*` | off | `issuer`, `clientId` and `providerId`, plus `existingSecret` holding the keys `client-secret` and `subjects.json`. Optional: `caSecret` (key `ca.crt`) and `requiredAmr`. |
| `postgresql.mode` | `bundled` | `bundled` or `external`. |
| `postgresql.bundled.persistence.retainOnUninstall` | `false` | `true` keeps the PVC and the generated Secrets on uninstall, so a reinstall reuses them. |
| `postgresql.external.host` / `port` / `existingSecret` | — | `existingSecret` holds the keys `admin-username`, `admin-password` and `ca.pem`. |
| `producer.enabled` | `false` | Console→Producer mutual TLS. See below. |
| `networkPolicy.ingressFrom` | `[]` | Peers allowed to reach the Console, such as your ingress controller. Without an entry only `kubectl port-forward` reaches it. |
| `networkPolicy.extraEgress` | `[]` | Additional egress, for example your OIDC issuer. |
| `ingress.*` | off | `host` defaults to the origin host. Point your controller at the HTTPS backend when Local identity is enabled. |

## PostgreSQL

**Bundled.** The official `postgres:16-alpine` image runs as a single instance (the same pin as CI and okdev), as a
non-root StatefulSet with a read-only root filesystem and a PVC.

- `pg_hba` accepts network clients only over TLS (`hostssl`, scram-sha-256). The local socket is private to the pod.
- The server certificate comes from the chart CA.
- Clients verify it with `verify-full` (migrations) or `rejectUnauthorized` (Console).

**External.** PostgreSQL 16 or later, reached over TLS that the Console verifies against `ca.pem`. The admin identity
in `existingSecret` must own the schema and be allowed to create roles. A superuser-equivalent admin is the tested
path. The Console itself never receives these credentials.

**Migrations.** Two init containers of the Console pod. The first copies `bff/security/postgres/*.sql` out of the
same Console image, so the schema always matches the Console version. The second waits for PostgreSQL
(`migrations.waitSeconds`) and applies them with `psql`, exactly as `scripts/dev/okdev.sh` does, under a session
advisory lock so concurrent replicas serialize. It then applies
`files/runtime-roles.sql`, a byte-identical copy of okdev's role and grant block (a test keeps them identical):

- a NOLOGIN identity owner (`ok_console_identity_owner`);
- a non-owning runtime login (`ok_console_runtime`) with least privilege.

The Console connects only as the runtime role, and the migration identity reaches only the `migrate` init container.
The migrations replay idempotently. During a rolling upgrade the old pods keep serving until the new pod has migrated
and is Ready.

## Keys and certificates

`<release>-generated` holds the runtime and bundled superuser passwords, `keys.json` (one 32-byte envelope key,
`session-key-1`) and the 32-byte `pepper`.

`<release>-tls` holds the chart CA certificate and two leaf certificates, all valid for ten years:

- the Console serving certificate (Service DNS names and the origin host);
- the bundled PostgreSQL server certificate.

The CA private key is used once and never stored. If the certificate names change, the whole set is re-issued.

To rotate everything, delete `<release>-tls` and run `helm upgrade`, then `kubectl rollout restart` both workloads.

Tools that render without cluster access (`helm template`, some GitOps controllers) cannot `lookup`. They would
generate new values on every render, so use `helm install` / `helm upgrade` for this chart.

## Producer (observed state)

The Producer is off by default. Without it the Console serves its built-in sample observation, not live cluster
data. To observe the cluster:

1. Install the signed `openkubes-observed-state-producer` chart (openkubes releases, 0.5.0) in the same namespace,
   in pull mode:
   - set `tls.existingSecret` to a Secret holding the keys `tls.crt`, `tls.key` and `client-ca.crt`;
   - set `tls.clientIdentity` to the Console's SPIFFE URI;
   - set `ingress.from` to the Console pods
     (`app.kubernetes.io/instance: <release>`, `app.kubernetes.io/component: console`).
2. Create the Console client Secret with the keys `ca.crt` (Producer server CA), `tls.crt` and `tls.key`. `tls.crt`
   carries exactly that SPIFFE URI SAN.
3. Upgrade with `producer.enabled=true`, `producer.serviceName=<producer release>` and
   `producer.clientTlsSecret=<secret>`.

The chart CA cannot issue this material. The Producer authenticates the Console by a URI SAN, and Helm's
certificate functions cannot write URI SANs. Issue it with openssl, as `scripts/dev/okdev-clusters.sh`
(`issue_leaf`) does, or with your PKI.

## Add-ons
Add-ons are compiled into the Console image. `addOns.enabled` decides which of them this installation shows (default:
`[resource-explorer, observability, security-posture, resource-map]`; `[]` enables none). These values are the authoritative source (GitOps): there is no
runtime toggle, and a change rolls out like any other value change. An unknown id refuses startup. Enablement controls
navigation and pages only; every data read stays authorized per request by the Console server and Kubernetes RBAC.

## Register Existing Cluster (Outbound) and native access

`registration.enabled=true` lets an administrator register further clusters: each runs the Producer, which pushes
observations over mutual TLS to a separate receiver port of the Console (`registration.outbound.listenPort`, Service
`<release>-console-receiver`). It requires Local identity (the Console serves HTTPS), the primary Producer, an HTTPS
Producer chart archive with its sha256 and a digest-pinned Producer image, and the exact receiver URL, whose host is
added to the Console certificate. With OIDC, `registration.terminal.clientId` and `registration.terminal.jwks` are
required.

`accessProfiles.existingSecret` names a Secret with `profiles.json` (the kubeconfig access profiles) and the issuer
and writer seed tokens it references under `/run/secrets/ok-console/access/`. Apply the target cluster's access setup
first (`docs/install/access-setup.md`) and allow egress to its API server with `networkPolicy.extraEgress`.

**Not production-ready yet.** The seeds are one-hour tokens (the issuer admission guard allows no longer). The Console
renews its own token while it runs and keeps the latest one sealed in PostgreSQL (key derived from `keys.json`), so
a restart, reschedule or `helm upgrade` within that token's lifetime recovers on its own. After an outage longer than
an hour, or if `keys.json` changed, a cluster owner writes a new seed into the Secret: an unready issuer re-reads it
every 30 seconds, without a restart. Until the issuer is ready again, kubeconfig revocations are queued and issued
kubeconfigs keep working until they expire. This stays an open release gate (OK-269) until independently qualified.
Use `accessProfiles` only for evaluation until then.

## Tests

`deploy/helm/openkubes-console.test.ts` runs `helm lint`, then renders the chart in both PostgreSQL modes and asserts:

- no credentials in values or plaintext env;
- fresh generated material on every render;
- pod and container security contexts;
- default-deny NetworkPolicies;
- okdev role parity;
- migrations in init containers, no Helm hook, and the migration identity only in the `migrate` init container;
- Outbound registration (enrollment file, receiver port, certificate name, NetworkPolicy) and its validation;
- the NOTES first-admin step;
- fail-closed validation.

Helm runs offline in this test (`KUBECONFIG=/dev/null`).

### Opt-in Ask OKAI

This build uses one regular BFF replica and the installation PostgreSQL database. Enable only on a trusted network with enforced egress restrictions. The default is off. Configure the existing mTLS Producer with its cluster UID, both inventory projections and a single opted-in Deployment. Pin the namespace and Deployment UIDs. Use the regular local-oidc build for both sign-in methods. With OKAI enabled the chart uses Recreate to fence process-local investigations. Expect a brief interruption during an upgrade.

Example shape for a Console-managed installation (replace all example identifiers before use).

    okai:
      enabled: true
      management: console
      namespace: diagnostics
      namespaceUid: "<namespace UID>"
      deployment: sample
      deploymentUid: "<Deployment UID>"
      clientTlsSecret: private-ollama-client
      profiles:
        - {provider: ollama, endpoint: "https://ollama.inference.svc:8443", model: "gpt-oss:20b", digest: "<64 hex model digest>"}
        - {provider: anthropic, endpoint: "https://api.anthropic.com", model: "<approved model>"}
        - {provider: openai, endpoint: "https://api.openai.com", model: "<approved model>"}
        - {provider: openai-compatible, endpoint: "https://approved.example.com", model: "<approved model>"}

- Authorize exact combinations in GitOps. Add one entry for each permitted model. The UI can immediately test, switch or replace credentials within that list. Changing the allowlist is a deployment operation. No automatic NetworkPolicy openings. Limit extraEgress to approved destinations. Use a private, client-authenticated TLS endpoint for Ollama. External providers use public HTTPS origins, fixed API paths and public IPv4 addresses only. The compatible protocol requires a key and /v1/chat/completions.
- In deployment mode (default) profile one is authoritative. Its external credential is the api-key item in okai.existingSecret. For Ollama configure okai.clientTlsSecret with ca.crt, tls.crt and tls.key. The Console can run a test but cannot edit deployment settings. In console mode omit existingSecret. There is no implicit fallback. Switching modes does not delete the previous encrypted UI selection. Deactivate it first if it should never return. Retain the session envelope key ring across upgrades, including keys needed by saved settings.
- Local Super Admins must sign in with TOTP after enablement. Only assign okai.settings.manage to approved OIDC Super Admin subjects in the installation mapping. Never infer it from labels or IdP groups. Existing session and signed-AMR policy apply. Investigations require evidence.read, clusters.read and inventory.all. Plan withdrawal by fencing traffic, removing mappings, advancing authorizationRevision and draining previous Pods before resuming access. Secret projection alone is asynchronous.
- Test connection and Save and activate each make one small synthetic model call. Testing consumes no cluster observations and does not store a submitted key. Enter the key again to save. A successful save replaces the single encrypted configuration and writes a non-secret audit event. Removing it also deactivates the provider. Provider status is the last check in the current process. The application rejects stale edits and invalidates investigations on a configuration change.
- Only private Ollama handles observed replicas. Ask uses a single authorized snapshot. The model generates an explanation, while the Console supplies the verified counts and source. Private Ollama receives the question and up to four previous exchanges. For hosted Ask the BFF converts free text locally into a closed set of topics, tasks, styles and languages. Only those labels, up to four prior topic plans and comparisons from fixed synthetic counts are sent with explicit approval. Unsupported topics abstain locally. Raw questions, answers, identifiers and real observations never enter the hosted payload. Keep secrets out of questions. Treat connection tests and synthetic inference as billable. Provider keys, bodies and headers must never be logged by ingress, proxies, diagnostic tools or operators.

### Deployment-managed authentication and session policy

The Security policy opt-in makes Settings → Security show the deployed policy to authorized Super Admins. Leave `security.enabled` false to preserve the existing deployment and session behavior. To opt in, set `security.profile` to `shared-dev` or `production`, set an explicit `security.maximumMinutes` and optionally change the 60-minute `security.idleMinutes`. The timeouts apply to ordinary Console sessions. Foreground keyboard and pointer activity can refresh the idle deadline. Background polling and session reads leave it unchanged. The original maximum still bounds activity and rotation. An opt-in Helm deployment requires Local TOTP and, if OIDC is enabled, signed `pwd,otp` through `identity.oidc.requiredAmr`. Confirm that the IdP delivers the configured AMR before enabling the policy.

Deployment management is read-only. With `security.management=console`, an authorized Super Admin can tighten the deployment defaults. The chart and runtime reject policy outside the deployment floor. Local changes require a fresh password and TOTP. Federated changes require a new verified Keycloak/OIDC authorization code flow with fresh signed `auth_time` and the configured signed AMR. A successful edit records the effective revision and sanitized audit in PostgreSQL, invalidates ordinary sessions for that deployment, and requires a fresh sign-in.

Local Super Admins obtain Settings access at their next full TOTP sign-in. Grant federated access with the explicit `security.settings.manage` permission in the approved installation subject mapping. The server checks the current mapping on each Security request. Change the mapping and rollout authorization revision together when withdrawing wider Console access.

Changing Security policy requires a new ordinary sign-in. For a live policy transition or recovery, fence traffic, advance `console.sessionEpoch`, drain old pods and pending callbacks, then resume after checking the new policy. Use a fresh epoch when reverting too. An intentional rollback to an older image requires its own verified deployment controls. Kubernetes API MFA and Gateway and native kubeconfig lifetimes have their own policies.

Optional Local MFA is limited to the explicit, loopback-only `ok-local` development runtime with OIDC disabled. Only an unenrolled user may sign in without a factor there. An unenrolled user can request enrollment at Local login with `enrolMfa: true`. An enrolled user continues to supply TOTP, and a password-only session cannot access Security Settings.
