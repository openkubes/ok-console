# ok-console Helm chart

One chart for the OpenKubes Console, as specified by the ADR-046 amendment (standalone installation). It renders the
reviewed manifests from `deploy/kubernetes/base` (Deployment, Service, ServiceAccount, default-deny NetworkPolicy,
PDB). It adds an optional Ingress, bundled or external PostgreSQL, schema migrations as init containers of the Console
pod, optional Pull and Outbound registration, and generated keys and certificates.

Nothing secret goes into values. Passwords, session envelope keys, the pepper and the chart CA are generated in the
cluster on first install and read back with `lookup` on every upgrade, so they never change. External credentials
stay in Secrets you create.

## Install

```sh
helm install ok-console oci://ghcr.io/openkubes/charts/ok-console --namespace openkubes --create-namespace --wait --timeout 10m
```

No values are required.
- The chart pulls the matching Console image.
- It runs a bundled PostgreSQL and generates every password, key and certificate inside the cluster.
- The install notes print the next two steps:
  1. Get a setup code for the first Super Admin (see below).
  2. Open the Console. Without an Ingress, run `kubectl -n openkubes port-forward svc/ok-console-console 8443:8787`
     and open `https://localhost:8443`.
- For a public address, set `ingress.enabled=true`, `ingress.host=console.example.com` and `ingress.tlsSecret` (or
  your cert-manager annotations). `console.origin` then defaults to `https://<ingress.host>`.

**Prerequisite: storage.** The bundled PostgreSQL requests a 5 Gi `ReadWriteOnce` PersistentVolumeClaim from the
cluster's default StorageClass (`kubectl get storageclass` shows one marked `(default)`). kind, k3s, minikube and most
managed clusters provide one.
- Without a default StorageClass, the PVC and the `ok-console-postgresql-0` Pod stay `Pending`, and `--wait` times
  out. Check with `kubectl -n openkubes get pvc` and `kubectl -n openkubes describe pvc ok-console-postgresql`.
- Fix: mark a StorageClass as default, or name one with `postgresql.bundled.persistence.storageClass=<class>`. Change
  the size with `postgresql.bundled.persistence.size`. Alternatively use `postgresql.mode=external`.

`--wait` works for install and upgrade: the migrations run in init containers before the Console container starts,
so there is no Helm hook to wait for.

The published image is the same for every installation (`VITE_CONSOLE_AUTH_MODE=runtime`): its sign-in page offers
the methods this installation configures. Local accounts only (the default) open the Local sign-in; with
`identity.oidc.enabled` it also offers the OIDC provider. To use your own image, set `image.repository` and
`image.digest` (or `image.tag`). Build it with
`docker build --build-arg VITE_CONSOLE_DATA_MODE=bff --build-arg VITE_CONSOLE_AUTH_MODE=runtime .`

## First administrator (Local identity)

After install the Console has no account. Until the first Super Admin exists, the Console opens a first-time setup
page instead of the sign-in. All three ways below share one one-time initialization: the first to finish creates the
Super Admin, the others then refuse. Every way is audited (actor `bootstrap`). There is no default password.

**Browser (default).** Get a single-use setup code with your own cluster access (`pods/exec` in the release
namespace). Open the Console and enter it with the username and password you choose:
(the Deployment is `<release>-console`; for the release name `ok-console` used here that is `ok-console-console`):

```sh
kubectl -n openkubes exec deploy/ok-console-console -- /nodejs/bin/node bff/cli/setupCode.mjs
```

- The code is valid once, for 15 minutes. Running the command again replaces it. Only its digest is stored.
- A failed attempt, such as a weak password, keeps the code. Repeated wrong codes are throttled.

**Terminal.** The attended alternative reads username and password from a protected TTY prompt:

```sh
kubectl -n openkubes exec -it deploy/ok-console-console -- /nodejs/bin/node bff/cli/bootstrapAdmin.mjs --reason "<why, who, ticket>"
```

A fresh installation starts with TOTP Disabled (with the default `security.localTotp: disabled`): the Super Admin
signs in with username and password and can require TOTP in Settings → Security.

### Unattended first administrator (Helm/GitOps)

For unattended installations, create a Secret with the keys `username` and `password` (15+ characters) and reference
it:

```yaml
identity:
  local:
    bootstrap:
      existingSecret: console-first-admin
```

- Authority is whoever can create that Secret and set the Helm values.
- The Secret is mounted read-only into the Console container only, never into the migration step.
- The Console runs the same one-time initialization as `bootstrapAdmin`, under the same lock and audit (actor
  `bootstrap`). It applies only while no administrator exists, and the account becomes the Super Admin.
- TOTP enrolment follows Settings → Security (Disabled on a fresh installation).
- Once the installation is initialized, the Secret is ignored for good: later restarts, upgrades or a changed
  Secret never create, reset or rotate an account.
- Until the first sign-in, anyone who can read the Secret can claim the account and enrol their own TOTP. Restrict
  Secret read access in the namespace, sign in promptly, then delete the Secret; the mount is optional.
- An invalid or incomplete Secret stops the Console at startup with a fixed message; the password is never logged.
- Supported only with the `standalone` profile.

The chart only makes this possible:

- the pod carries the database, envelope key and pepper settings as files;
- `node` lives at `/nodejs/bin/node` in the distroless image (the chart also puts `/nodejs/bin` on `PATH`);
- TTY exec works.

**Required Console version.** Local identity uses the `standalone` profile (`OK_CONSOLE_PROFILE=standalone`,
`identity.local.profile`), introduced with mandatory Local TOTP and `bootstrapAdmin` in #324. Older images refuse to
start (fail closed: `IdentityError`). Build with `VITE_CONSOLE_AUTH_MODE=runtime` and
`VITE_CONSOLE_DATA_MODE=bff`.

The chart never sets what the profile forbids: exceptional access (`OK_CONSOLE_LOCAL_ACCESS_MODE` stays `disabled`),
recovery, a deployment policy, insecure loopback PostgreSQL, the single-operator or client-certificate assurance
settings, the canonical OK-258 switch, prototype auth or failure injection. The session envelope keys also seal TOTP
secrets, so they are generated once and preserved across upgrades like every other generated value.

## Values

| Key | Default | Meaning |
| --- | --- | --- |
| `image.digest` / `image.tag` | the released Console image, pinned by digest | The published chart already pins its image. Set one of them only for your own image (prefer `digest`). |
| `console.origin` | `https://localhost:8443`, or `https://<ingress.host>` with an Ingress | Exact external HTTPS origin users open. The default matches the port-forward in the install notes. |
| `console.environmentId`, `console.tenantId` | `local` (from `observer.environmentId`), `platform` | Authorization scope: sessions only see observations of this environment. With the bundled observer (default) it follows `observer.environmentId`. With an external Producer set it to the Producer's `environmentId` (required). Without any Producer it is the built-in sample's `community-preview`. |
| `console.sessionEpoch`, `console.authorizationRevision` | `<release>-1`, `v1` | Changing either ends all sessions. |
| `identity.local.enabled` | `true` | Local accounts. When enabled, the Console serves HTTPS itself with a certificate from the chart CA. |
| `security.localTotp` | `disabled` | TOTP for Local accounts is optional and off on a fresh installation. A Super Admin can require it in Settings → Security. |
| `security.idleMinutes` / `security.maximumMinutes` | `60` / `480` | Session idle timeout and lifetime (defaults and ceilings for Settings → Security). |
| `identity.oidc.*` | off | `issuer`, `clientId` and `providerId`, plus `existingSecret` holding the keys `client-secret` and `subjects.json`. Optional: `caSecret` (key `ca.crt`) and `requiredAmr`. |
| `observer.enabled` | `true` | Bundled read-only observer for the cluster the Console runs on. See below. |
| `addOns.enabled` | `[resource-explorer, observability, security-posture, resource-map]` | Add-ons this installation shows. See below. |
| `objectStorage.*` | off | Object Storage add-on (Preview): `endpoint`, `caSecret` (key `caKey`), `readerSecret`, optional `tlsServerName`. See below. |
| `registration.enabled` | `false` | Register Existing Cluster. The Console shows Super Admins how to enable it. See below. |
| `okai.enabled` | `false` | Ask OKAI. The OK AI Hub shows Not configured until it is enabled. See below. |
| `postgresql.mode` | `bundled` | `bundled` or `external`. |
| `postgresql.bundled.persistence.size` / `storageClass` | `5Gi` / empty (cluster default StorageClass) | See the storage prerequisite under Install. |
| `postgresql.bundled.persistence.retainOnUninstall` | `false` | `true` keeps the PVC and the generated Secrets on uninstall, so a reinstall reuses them. |
| `postgresql.external.host` / `port` / `existingSecret` | —, `5432`, — | `existingSecret` holds the keys `admin-username`, `admin-password` and `ca.pem`. |
| `postgresql.external.adminSecret` / `caSecret` | — | Instead of `existingSecret`: your operator's Secrets as they are, such as CloudNativePG `<cluster>-superuser` and `<cluster>-ca`. Key names: `adminUsernameKey` (`username`), `adminPasswordKey` (`password`), `caKey` (`ca.crt`). |
| `replicaCount` | `1` | See *Several replicas*. |
| `podDisruptionBudget.*` | `enabled: true`, `minAvailable: 1` when neither is set | Rendered only with `replicaCount` > 1. Set `minAvailable` or `maxUnavailable` (whole numbers), each lower than `replicaCount`. |
| `console.hostAliases` | `[]` | Extra host entries for the Console pod, such as a private OIDC issuer name that cluster DNS does not resolve. |
| `service.annotations` | `{}` | Annotations on the Console Service, for example the HTTPS backend settings of your ingress controller. |
| `service.externalTrafficPolicy` | empty (Kubernetes default `Cluster`) | `Local` or `Cluster`, with `service.type` `LoadBalancer` or `NodePort` only. `Local` keeps the client address, so `networkPolicy.ingressFrom` can allow your clients by `ipBlock`, and a MetalLB L2 address is announced only from a node that runs the Console. |
| `producer.enabled` | `false` | Console→external Producer mutual TLS, instead of the bundled observer. See below. |
| `networkPolicy.ingressFrom` | `[]` | Peers allowed to reach the Console, such as your ingress controller. Without an entry only `kubectl port-forward` reaches it. |
| `networkPolicy.extraEgress` | `[]` | Additional egress, for example your OIDC issuer. |
| `ingress.*` | off | `host` defaults to the origin host. Point your controller at the HTTPS backend when Local identity is enabled (see *Ingress*). |

## PostgreSQL

**Bundled.** The official `postgres:16-alpine` image runs as a single instance (the same pin as CI and okdev), as a
non-root StatefulSet with a read-only root filesystem and a PVC.

- `pg_hba` accepts network clients only over TLS (`hostssl`, scram-sha-256). The local socket is private to the pod.
- The server certificate comes from the chart CA.
- Clients verify it with `verify-full` (migrations) or `rejectUnauthorized` (Console).

**External.** PostgreSQL 16 or later, reached over TLS that the Console verifies against `ca.pem`. The admin identity
must own the schema and be allowed to create roles. A superuser-equivalent admin is the tested path. The Console
itself never receives these credentials. Give the admin identity and CA either in one `existingSecret` or as your
operator maintains them. With CloudNativePG (`enableSuperuserAccess: true`), for example:

    postgresql:
      mode: external
      external:
        host: ok-console-db-rw.openkubes.svc
        adminSecret: ok-console-db-superuser   # keys username, password
        caSecret: ok-console-db-ca             # key ca.crt; follows the operator's CA rotation
        networkPolicyTo: [{podSelector: {matchLabels: {cnpg.io/cluster: ok-console-db}}}]

Backups of an external database are the operator's (for CloudNativePG: an object store or volume snapshots).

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

## Several replicas

`replicaCount: 1` is the default and the tested baseline. Sign-in (Local and OIDC), sessions, Settings, observation,
Resource Explorer, add-ons and the Register Existing Cluster receiver keep their state in PostgreSQL, so they work with
any replica. The migrations serialize under an advisory lock. The Deployment spreads replicas across nodes, and the
rolling update keeps every old pod until a new one is Ready.

For voluntary disruptions (node drains) set a budget that still allows one eviction, for example:

    replicaCount: 3
    podDisruptionBudget: {minAvailable: 2}

The chart refuses a budget that would block every drain (`minAvailable` or `maxUnavailable` not lower than
`replicaCount`), both settings at once, and percentages.

Limitations in this release (enforced by the chart):

- **Native access** (`accessProfiles`) needs `replicaCount: 1`. Its issuer renewal and its Kubernetes writes are
  serialized within one Console process.
- **Console-managed Native Access** (1.4.0, on by default with Local identity) needs `replicaCount: 1`: the owner's
  bootstrap tokens and the set of Console-managed clusters live in one Console process. To run several replicas, set
  `nativeAccess.consoleManaged: false` (Native Access from a profile file still needs one replica). Upgrading an
  installation that runs several replicas with Local identity therefore needs that value. Before turning it off on an
  installation with clusters set up from the Console, select **Disable Native Access** on each of them: with it off,
  the Console no longer issues for them nor removes their objects.
- **Ask OKAI** (`okai.enabled`) needs `replicaCount: 1`.
- With any of them the Deployment uses the **Recreate** strategy: during an upgrade or restart the old pod stops
  before the new one starts (a short interruption), so two Console processes never overlap. Native access recovers
  its issuer from the sealed custody in PostgreSQL within the token lifetime.
- The bundled PostgreSQL is a single instance. For a highly available database use `postgresql.mode: external`.

## Keys and certificates

`<release>-generated` holds the runtime and bundled superuser passwords, `keys.json` (one 32-byte envelope key,
`session-key-1`) and the 32-byte `pepper`.

`<release>-tls` is the **internal PKI**. OpenKubes owns it, and it stays independent of external HTTPS. It holds the
chart CA certificate and two leaf certificates, all valid for ten years:

- **The Console certificate.** The backend and the Outbound receiver serve it. It covers:
  - the Service DNS names;
  - the receiver URL host or IP;
  - the origin host only when clients reach the Console directly, without an Ingress for that host.
- **The bundled PostgreSQL server certificate.**

The CA private key is used once and never stored. Registered Producers receive `ca.crt` at enrollment and keep trusting
it. Therefore:

- **Generated only on install. Upgrades never re-issue it.** An upgrade reuses the stored bytes while their recorded
  names (`openkubes.io/pki-names`) cover the required ones. It stops with guidance when:
  - the Secret is missing or unreadable (for example, `helm upgrade` without cluster access);
  - a required internal name changed: the Service, the receiver URL, a direct origin, or the PostgreSQL mode.
- **External HTTPS never touches it.** An Ingress host, `ingress.tlsSecret`, or a certificate renewal by the customer
  or cert-manager changes neither the internal certificates nor `checksum/pki`. It therefore neither restarts the
  Console or PostgreSQL nor affects Producers. A change of `console.origin` can restart the Console for its settings,
  never PostgreSQL.
- **Secrets from chart 1.2.6 or earlier** are recognized while the internal names are unchanged; their names are then
  recorded. If the chart cannot prove that (for example, an Ingress host changed in the same upgrade, or the
  annotation is stale), keep the existing material deliberately with `tls.retainExisting: true` after the TLS
  preflight. The bytes and annotations then stay exactly as they are.
- **At startup** the Console refuses to serve a leaf that does not match its key, is outside its validity, or does not
  chain to `ca.crt`.

**TLS preflight before an upgrade.** It checks that the existing internal certificate matches its key, that it and
its CA are within validity, that it chains to `ca.crt`, and that it covers every name the candidate requires. Those
names are the Service name the ingress controller verifies, a direct origin, and the receiver host or IP; Ingress-only
hosts are never required. The Console runs the same check at startup. Take the names from the candidate chart with your
values (an offline render), then run the check in the running Console pod. It reads only the mounted files and prints
PASS or FAIL with fingerprints. Keys never leave the pod:

    NAMES=$(helm template <release> <chart> -n <namespace> -f values.yaml --show-only templates/deployment.yaml \
      | sed -n "s/.*OK_CONSOLE_INTERNAL_TLS_NAMES, value: '\\(.*\\)' }$/\\1/p")
    [ -n "$NAMES" ] || { echo "No internal TLS names rendered: stop"; exit 1; }
    kubectl -n <namespace> exec -i deploy/<release>-console -c console -- /nodejs/bin/node --input-type=module - \
      --expect-names "$NAMES" < bff/internalTls.mjs

Run it from a checkout of the target Console version, and proceed only on PASS. Missing, empty or invalid names fail. Where `pods/exec` is forbidden, use the
restricted check Pod instead. It runs the same check with the candidate image, mounts the Secret read-only, has no
ServiceAccount token, and stops itself after 120 seconds. It must run in the release namespace, next to the Secret: the
rendered Pod names that namespace, and `kubectl -n` states it again. Wait for `Succeeded` (PASS) or `Failed` (FAIL):

    helm template <release> <chart> -n <namespace> -f values.yaml --set tls.preflightPod=true \
      --show-only templates/tls-preflight.yaml | kubectl -n <namespace> apply -f -
    kubectl -n <namespace> wait --for=jsonpath='{.status.phase}'=Succeeded pod/<release>-console-tls-preflight --timeout=120s \
      || kubectl -n <namespace> get pod <release>-console-tls-preflight -o jsonpath='{.status.phase}'
    kubectl -n <namespace> logs pod/<release>-console-tls-preflight
    kubectl -n <namespace> delete pod <release>-console-tls-preflight

**Rotation** is not part of v1.2.7. Upgrades never mint, so a deleted `<release>-tls` stops the upgrade. A deliberate
internal CA rotation re-enrolls every registered cluster and will be a separate, planned procedure.

Tools that render without cluster access (`helm template`, some GitOps controllers) cannot `lookup`. They would
generate new values on every render, so use `helm install` / `helm upgrade` for this chart.

## Observation of this cluster (bundled observer)

By default the chart installs the read-only observed-state Producer as the dependency `observer`, so the Console shows
live data from the cluster it runs on. No separate installation or certificates are needed.
- **Trust.** The chart generates a dedicated CA for each installation. It issues exactly two certificates:
  - the observer's server certificate, for its Service names;
  - the Console's client certificate, with exactly one DNS SAN, the local identity `dns:ok-console.local.svc`, and no
    URI SAN.

  The CA key is discarded after issuance, so no further certificate can be minted. Upgrades reuse the stored
  certificates.
- **Authentication.** The observer trusts only this CA. Another installation's Console fails the TLS handshake. A
  SPIFFE workload certificate never satisfies the local identity.
- **Access.** The observer reads the cluster with list-only RBAC: no Secrets or ConfigMaps. It accepts connections
  only from Console pods.
- **Limits.** One bundled observer per namespace (fixed name `ok-console-observer`). `observer.image` is the
  digest-pinned Producer image the release sets.

### External Producer

**Existing installations with an external Producer must set `observer.enabled=false`** when they upgrade to this chart.
The bundled observer is on by default, and the chart refuses to render with both
(`helm upgrade … --reset-then-reuse-values --set observer.enabled=false`, Helm 3.14 or later). Nothing else changes
for them.

Remote clusters join through Register Existing Cluster. To use a separately installed Producer for this cluster
instead, set `observer.enabled=false` and `producer.enabled=true`:
1. Install the signed `openkubes-observed-state-producer` chart in the same namespace, in pull mode:
   - set `tls.existingSecret` to a Secret holding the keys `tls.crt`, `tls.key` and `client-ca.crt`;
   - set `tls.clientIdentity` to the Console's SPIFFE URI;
   - set `ingress.from` to the Console pods.
2. Create the Console client Secret with the keys `ca.crt`, `tls.crt` and `tls.key`. `tls.crt` carries exactly that
   SPIFFE URI SAN. Issue it with openssl (`scripts/dev/okdev-clusters.sh`, `issue_leaf`) or with your PKI.
3. Set `producer.serviceName=<producer release>`, `producer.clientTlsSecret=<secret>` and `console.environmentId`.

### Show Virtual Machines

The Virtual Machines page and the cluster tab are **off by default, also after an upgrade** (Console v1.2.4). A Local
Super Admin turns them on under **Settings → Display → Show Virtual Machines**, with the current password and a fresh
authenticator code. Federated Super Admins cannot change it yet. The setting is stored in the Console database, so Helm
upgrades and restarts keep it; there is no Helm value for it. While it is off the Console serves no VM data, whatever
a browser asks for. It changes neither VM collection (`observer.vmInventory`, Pull route `vmInventory`) nor anyone's
permissions; every change is audited.

### Owner-provisioned Observer RBAC (restricted deployers)

By default the release creates and owns the observer's RBAC (`observer.rbac.create: true`). Where the Helm deployer is
restricted to the release namespace and may not create ClusterRoles or Roles in other namespaces, the cluster owner
provisions those grants and the release sets `observer.rbac.create: false`:
- The release then contains no cluster-scoped object and nothing outside its namespace. It keeps the observer's
  ServiceAccount and namespace-local Role. Helm never adopts, changes or deletes the owner objects, and no
  post-renderer is needed.
- The owner renders exactly those grants from the same values (VM namespaces from `observer.vmInventory` included)
  and applies them with their own credentials:

  ```sh
  helm template <release> <chart> -n <namespace> -f values.yaml \
    --set observer.rbac.create=false --set observer.rbac.ownerManifest=true \
    --show-only charts/observer/templates/rbac.yaml > owner-rbac.yaml
  ```

  Re-render after changing the release name or namespace, `observer.vmInventory` or any other observer inventory value.
  `observer.rbac.ownerManifest` is render-only; the chart refuses it on upgrades and on renders connected to a cluster.
- A release whose observer RBAC the chart created cannot switch to `false`. The chart refuses, because Helm would delete
  those grants. Moving them to owner provisioning is a separate, planned ownership migration. Releases from chart
  1.2.6 or earlier carry no marker, so before such a switch compare `helm get manifest` with the
  `helm upgrade --dry-run=server` render and stop if any RBAC object would disappear.
- If an upgrade reports that ClusterRole `<namespace>-ok-console-observer-observer` "exists and cannot be imported into
  the current release", the grants are owner-provisioned. Set `observer.rbac.create: false`. Never use
  `--take-ownership` or delete the owner objects.

## Release version

The navigation footer shows **OpenKubes Console v<version>** only for images built by the release workflow. That workflow
checks that the tag, the chart version, `appVersion` and `package.json` name the same plain `MAJOR.MINOR.PATCH`, and
bakes that version into the image (`/app/release.json`, label `org.opencontainers.image.version`). Every other image
shows **OpenKubes Console · Development build**. No Helm value or environment variable changes it. The release chart
pins the image by digest, so after `helm upgrade` the footer shows the new release. To verify an installation, compare
its image digest with the signed release digest.

## Add-ons
Add-ons are compiled into the Console image. `addOns.enabled` decides which of them this installation shows (default:
`[resource-explorer, observability, security-posture, resource-map]`; `[]` enables none). These values are the authoritative source (GitOps): there is no
runtime toggle, and a change rolls out like any other value change. An unknown id refuses startup. Enablement controls
navigation and pages only; every data read stays authorized per request by the Console server and Kubernetes RBAC.

### Object Storage (Preview)

`object-storage` shows a read-only overview of one RustFS S3 endpoint: readiness, version, drives, raw capacity and the
buckets with their size, object count and quota. It never reads object data and offers no change. Unavailable data is
shown as *Unavailable*, never as zero. Only accounts with `platform.read` and unrestricted inventory (`inventory.all`)
see it: buckets belong to every tenant of the store, so assignment-scoped accounts are refused.

Create a dedicated RustFS reader whose policy allows only `admin:ServerInfo`, `admin:DataUsageInfo` and
`s3:GetBucketQuota`, store its keys as `ACCESS_KEY_ID` and `ACCESS_SECRET_KEY` in a Secret next to the Console, and
allow the Console to reach the endpoint:

    addOns:
      enabled: [resource-explorer, observability, security-posture, resource-map, object-storage]
    objectStorage:
      endpoint: https://rustfs-svc.object-storage.svc:9000
      caSecret: object-storage-ca
      readerSecret: object-storage-console-reader
    networkPolicy:
      extraEgress:
        - to: [{namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: object-storage}}}]
          ports: [{protocol: TCP, port: 9000}]

TLS is always verified against `caSecret`. The keys are read from the mounted Secret on each request, so a rotation
needs no restart. The RustFS management console is not linked.

To turn the add-on on in an existing installation, upgrade with `--reset-then-reuse-values` (Helm 3.14 or later) and
the values above, as for any upgrade. If the values come from an older chart without `objectStorage` (for example
under `--reuse-values`), the chart still mounts the CA from key `ca.crt`, the default of `caKey`; set `caKey` only when
the CA Secret stores it under another key.

## Register Existing Cluster and native access

Registration is off by default. To offer **Outbound**, **Private mTLS pull**, or both to users with
`clusters.register`, set `registration.enabled=true` and configure the corresponding sections below.
Keep Local HTTPS and the primary Producer enabled. With OIDC also set `registration.terminal.clientId`
and `registration.terminal.jwks`. Both methods use the pinned Producer archive, SHA-256 and image.
Override `registration.producerChart` only for a trusted mirror.

**Outbound** sends observations to the Console receiver over mTLS. Its exact URL adds the hostname to
the Console certificate. Restrict receiver access with `registration.outbound.ingressFrom`.

    registration:
      enabled: true
      outbound:
        url: https://console.example.com:30789/api/cluster-connection/v0alpha1/observations
        service: {type: NodePort, nodePort: 30789}

**Pull** uses an existing private route to the target Producer. For both methods, put `pull` and
`outbound` under the same `registration` key. Omitting the receiver URL leaves the receiver disabled.

    registration:
      enabled: true
      pull:
        routes:
          - id: edge
            clusterName: edge
            namespace: console-observer-v2
            expectedClusterUid: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee
            endpoint: https://10.23.1.5:8443/api/console-observed-state/v0alpha2
            clientIdentity: spiffe://example.internal/console
            existingSecret: edge-observer-client
            ingressPeers: [{ipBlock: {cidr: 10.23.1.2/32}}]
    networkPolicy:
      extraEgress:
        - to: [{ipBlock: {cidr: 10.23.1.5/32}}]
          ports: [{protocol: TCP, port: 8443}]

- Replace the example UID with the target's `kubectl get ns kube-system -o jsonpath='{.metadata.uid}'`.
  Verify the private endpoint, port and actual source seen at the target. Helm creates no private route,
  public listener or automatic egress exception for Pull. The Producer Service is ClusterIP on port 8443.
- Supply a dedicated Secret in the Console namespace containing `ca.crt` (client issuer), `tls.crt`
  (client certificate with the exact SPIFFE URI SAN) and `tls.key`. Keep keys out of values.
  Enrollment pins the target certificate. Configure up to 16 routes with unique IDs, names, UIDs and endpoints.
  Optional route fields include `hosting`, `workloadInventory`, `vmInventory` and `stableEvidenceId`.
- Preserve lifecycle mappings with `registration.pull.lifecycleBindings`. Each entry names
  `sourceRouteId`, `targetRouteId`, and the Cluster API object's `namespace`, `name`, and `uid`.
  Retain the target's `stableEvidenceId`. The source Producer must separately report that object.
  The installer does not provision Cluster API watches or transfer earlier enrollment records.
- Choose **Register Existing Cluster** and the authorized route. Check the target context and namespace
  before running the command. The installer uses `helm upgrade --install openkubes-observer`.
- Without a configured route, **Register Existing Cluster** still lists **Private mTLS pull**, disabled,
  with these setup steps. It becomes selectable after a Helm upgrade adds an authorized route.
  Reusing an existing release namespace can replace it. Use a fresh namespace, independent TLS identities,
  separate routing and check all RBAC names first. One cluster UID identifies one cluster in a Console.
  Verify Pull in the Clusters list. The installer in v0.1.1 requires a loopback HTTPS origin for Local
  Pull sign-in. For a named HTTPS origin use an authorized OIDC identity with the terminal client configured.

`accessProfiles.existingSecret` names a Secret with `profiles.json` (the kubeconfig access profiles) and the issuer
and writer seed tokens it references under `/run/secrets/ok-console/access/`. Apply the target cluster's access setup
first (`docs/install/access-setup.md`) and allow egress to its API server with `networkPolicy.extraEgress`.

**The Local Cluster** (the cluster the Console runs on, discovered by the bundled observer) needs no registration:
pin it with `producer.clusterUid` (its `kube-system` namespace UID) and add one `"local": true` profile. The chart
then accepts `accessProfiles` without `registration.enabled`. See `docs/install/local-cluster-native-access.md` for
the configuration and the complete workflow. Full administration (`superAdmin`) stays off unless the cluster owner
enables it.

**Not production-ready yet.** The seeds are one-hour tokens (the issuer admission guard allows no longer). The Console
renews its own token while it runs and keeps the latest one sealed in PostgreSQL (key derived from `keys.json`), so
a restart, reschedule or `helm upgrade` within that token's lifetime recovers on its own. After an outage longer than
an hour, or if `keys.json` changed, a cluster owner writes a new seed into the Secret: an unready issuer re-reads it
every 30 seconds, without a restart. Until the issuer is ready again, kubeconfig revocations are queued and issued
kubeconfigs keep working until they expire. This stays an open release gate (OK-269) until independently qualified.
Use `accessProfiles` only for evaluation until then.

### Native Access on every cluster (Console 1.4.0)

Console 1.4.0 was not released: its publication failed the vulnerability gate (js-yaml, GHSA-2xrw-5p2q-h55j), and no
1.4.0 chart exists. Do not use a Console image tagged `1.4.0` or `console-v1.4.0`: it is unsigned and contains the
vulnerable js-yaml. Install or upgrade to **1.4.1 or later**, which contain the same Native Access and preflight with js-yaml
4.3.3. The preflight keeps its name and its acknowledgement value `1.4.0`: it marks the boundary, not the version you
install.

A Local Super Admin sets up Native Access for any activated cluster (Local, Pull or Outbound) from **Users → Cluster
access**, without a profile file or a restart: the Console generates a script with a single-use code, the cluster
owner runs it with their own credential, and a Super Admin reviews and approves the verified result with password and
authenticator code. Readiness, renewal, rotation, removal states and Disable are described in
`docs/install/native-access-onboarding.md`.

- The Console must reach each cluster's API server directly. Allow it with `networkPolicy.extraEgress`; the Console
  never changes network policy.
- Native Access needs one Console replica (`replicaCount: 1`).
- Clusters in `accessProfiles` keep working unchanged and are not offered for onboarding (one credential source per
  cluster).
- Migrations 036 and 037 add the onboarding tables and the subject columns of assignments. `helm rollback` to 1.3.0
  leaves them in place and ignores them: clusters set up from the Console have no Native Access until rolling forward;
  profile-file clusters are not affected.

#### Console 1.5.0: cluster-wide read for all-namespaces assignments

An assignment for all namespaces also gives read-only access across the cluster (`kubectl get pods -A`, namespaces,
nodes, PersistentVolumes, StorageClasses), without Secrets, ConfigMaps, pod logs or KubeVirt VirtualMachines. Clusters
set up with an earlier Console keep their access unchanged until their owner updates the access setup (Renew, or apply
the rendered setup for a profile-file cluster). **A rollback below 1.5.0 has a mandatory acceptance gate**: freeze
assignment changes, roll back, then delete and verify the Console-managed ClusterRoleBindings on each cluster. See
`docs/install/access-setup.md`. If Helm no longer keeps the earlier revision, roll back with `helm upgrade` to the
earlier chart (`--version 1.4.1`) and the earlier installation's values instead of `helm rollback`.

Migration 038 adds one nullable column for verified email addresses of federated users. A rollback leaves it in place
and earlier versions ignore it.

#### Upgrading from Console 1.3.0 or earlier: mandatory preflight

The chart refuses an upgrade from Console 1.3.0 or earlier until you run the upgrade preflight it ships and confirm it
with `upgrade.preflight: "1.4.0"`. New installations and upgrades from 1.4.0 or later do not need it. The preflight
only reads. It needs, in the release namespace, `get` and `list` on deployments, horizontalpodautoscalers and pods, and
`create` on pods/exec:

    helm pull oci://ghcr.io/openkubes/charts/ok-console --version 1.5.0 --untar
    bash ok-console/files/upgrade/preflight-1.4.0.sh --namespace NAMESPACE --release RELEASE
    # resolve every BLOCK and REVIEW finding, run it again, then:
    helm upgrade RELEASE oci://ghcr.io/openkubes/charts/ok-console --version 1.5.0 --reset-then-reuse-values --set upgrade.preflight=1.4.0

Use `--reset-then-reuse-values` (Helm 3.14 or later), not `--reuse-values`. `--reuse-values` keeps the previous chart's
values, including its pinned Console image digest: the new chart would then run the old image, its migrations stop
at 035 and the Console does not start. `--reset-then-reuse-values` starts from the new chart's defaults and keeps
only your own values.

It checks two things:

- **One Console process.** With Local identity, Console-managed Native Access is on by default and needs one replica
  and no HorizontalPodAutoscaler on the Console Deployment (*Several replicas*). If you will upgrade with
  `nativeAccess.consoleManaged: false`, pass `--console-managed false`.
- **Single sign-on Native Access granted before 1.4.0.** 1.4.0 ties Native Access to a person (provider, issuer,
  subject). Earlier access is tied only to a `subjects.json` entry, and 1.3.0 recorded no one who signed in as it: the
  first 1.4.0 assignment to the entry binds its earlier access to whoever the entry names then. The preflight lists
  each such entry with the subject it names now (**REVIEW**). Confirm that it is still the person who received the
  access, or remove that access before upgrading. It also lists entries that several subjects sign in as, and access
  whose entry no longer exists (an entry added later under that name would receive it). Directory users (signed in
  without a `subjects.json` entry) are already tied to their subject.

Exit codes: 0 pass, 3 review needed, 2 incompatible, 1 a check could not run.

- The preflight is a snapshot of the installed release: grant no access and leave `subjects.json` unchanged between
  the preflight and the upgrade, and do not change `subjects.json` in the same upgrade.
- The guard runs only when Helm renders against the cluster (`helm upgrade`, `helm upgrade --dry-run=server`). After
  `helm rollback` to 1.3.0, roll forward with `helm upgrade` and a new preflight, never with `helm rollback` to a 1.4.0
  revision (Helm does not render templates on rollback). Pipelines that only run `helm template` (for example Argo
  CD) skip the guard: run the preflight yourself before syncing 1.4.0.

### Console access (Console 1.3.0)

A Local Super Admin assigns what a user sees in the Console under **Users → Console access**. The steps are: choose a
Local or single sign-on user, one or more activated clusters (Local, Pull or Outbound) or **All clusters**, all or
selected namespaces, and the Viewer role.

- **Applies immediately.** The change takes effect on the user's next request: no `subjects.json` edit and no Console
  restart. Removing access works the same way.
- **What Viewer shows.** All namespaces shows the cluster's whole observed view, including Nodes and storage.
  Selected namespaces shows those namespaces only. Secrets and ConfigMaps are never part of the inventory.
- **All clusters.** Covers every activated cluster, including clusters registered later, without another change. It
  releases exactly what a grant on each cluster would: with all namespaces, every cluster's whole observed view, but no
  installation-wide totals and no evidence beyond each cluster's observation (that stays with `inventory.all`). It
  grants no administration and no kubeconfig.
- **See all clusters.** A per-user switch. The user's Clusters page also lists the status of every other activated
  cluster: name, role, Kubernetes version, readiness and freshness. It gives no access to those clusters' resources. It
  works for Local and single sign-on users and replaces adding `visibility.all` to `subjects.json`, which still works.
- **Single sign-on users and `subjects.json`.** The Console access panel lists every single sign-on user: where they
  come from, their last sign-in and their Console access. An entry in `subjects.json` can move to Console management
  when the Console reproduces it exactly: it grants only the platform, cluster and evidence views (optionally
  `visibility.all`), lists this tenant only, holds no Cluster access, and the user already has Console access. **Move
  to Console management** records the move (audited) and switches See all clusters on when the entry had
  `visibility.all`. Nothing changes for the user. Then remove the entry from `subjects.json` with your next
  configuration change (it applies at the next Console restart); until then it still applies. Every other entry,
  including administrators and entries with `inventory.all`, stays in `subjects.json` and the panel says why.
- **No kubeconfig.** Console access never creates Kubernetes RBAC and never issues a kubeconfig: a user whose cluster
  permission comes only from Console access cannot download an OIDC kubeconfig either. Each user's Cluster access
  (kubeconfig) is shown read-only beside their Console access and is managed only under Cluster access. kubectl access
  stays under **Cluster access** and needs the cluster's access setup. Console access users can browse the App Catalog,
  read-only; deploying needs Native Access.
- **Single sign-on users.** Anyone the identity provider authenticates is recorded at first sign-in with no access, and
  sees "No access yet" until a Super Admin assigns access. Subjects in `subjects.json` keep signing in exactly as
  before; Console access only adds to what the mapping grants. Names and email addresses in the panel come from the
  identity provider's claims: if users can edit their own profile there, confirm who you grant. The panel lists up to
  2,000 single sign-on users.
- **Audit and withdrawal.** Every grant and removal is audited in PostgreSQL. A removed grant can never become active
  again, and granting again creates a new record.
- **Rolling back to 1.2.7.** `helm rollback` to the 1.2.7 revision leaves the new tables (migrations 033, 034 and 035)
  in place and ignores them, so database-granted access stops; `subjects.json` and Local accounts work as before. Rolling
  forward again restores exactly the grants that were active. Do not drop the tables.
- **After a database recovery, access is paused.** A backup can still list grants that were removed after it was
  taken. When the Console finds itself on a restored, recovered, failed-over or copied database, no Console access
  grant or See all clusters switch gives access, and **Users → Console access** shows "Console access is paused". Remove every grant that
  should not be active, then select **Review complete — resume Console access**. The resume is audited. A planned
  failover to a new timeline, or a major PostgreSQL upgrade by dump and restore, pauses access the same way.
  `subjects.json` subjects and Local accounts are not affected. A restore from a volume snapshot of the same instance
  keeps the database's identity and is **not** detected: after such a restore, review **Users → Console access** and
  remove every grant that was withdrawn after the snapshot.

### Tenant-wide cluster visibility (`visibility.all`)

Grant `visibility.all` together with `clusters.read` to an OIDC subject in `subjects.json`, with this installation's
`console.tenantId` in its `tenantIds`. The Clusters page then also lists the Local Cluster and every activated
registered cluster (Pull and Outbound) that the user is not assigned to. These rows are display-only: they show name, role,
Kubernetes version, readiness and observation freshness. They do not provide detail, Evidence, resources, kubeconfig,
native access or operations. Newly activated clusters appear automatically. Sessions with `inventory.all` already see
every cluster. Local accounts cannot use the permission.

- A session must be signed in on Console 1.2.7 or later, which records the validated ID token issuer. Older
  sessions, and sessions from another issuer, show "Sign in again".
- Every Clusters request reads the mounted mapping again. If you remove the permission, `clusters.read`, the subject
  or the tenant, the rows disappear on the next request after the kubelet updates the mounted Secret. That update is
  asynchronous and happens on each Pod separately. Re-adding the permission restores the rows for sessions that are
  still valid.
- To withdraw it urgently: fence traffic, update and verify the mapping, advance `console.authorizationRevision`
  (this ends all sessions), drain the previous Pods, and verify the denial. A database restore never restores
  visibility: the current mapping decides.
- Ask OKAI rechecks that every permission of a session is still mapped. If you withdraw `visibility.all` from a subject
  who also uses OKAI, OKAI is denied until that user signs in again.

## Ingress

With Local identity the Console serves HTTPS with a certificate from the chart CA (Secret `<release>-tls`, key
`ca.crt`; DNS name `<release>-console.<namespace>.svc`). Point the ingress controller at that HTTPS backend and
let it verify the chart CA. With Traefik, for example:

    service:
      annotations:
        traefik.ingress.kubernetes.io/service.serversscheme: https
        traefik.ingress.kubernetes.io/service.serverstransport: openkubes-ok-console-backend@kubernetescrd
    ingress:
      enabled: true
      className: traefik
      host: console.example.com
      tlsSecret: ok-console-ingress-tls
      annotations: {cert-manager.io/cluster-issuer: my-issuer}
    networkPolicy:
      ingressFrom: [{namespaceSelector: {matchLabels: {kubernetes.io/metadata.name: traefik}},
                     podSelector: {matchLabels: {app.kubernetes.io/name: traefik}}}]

and, in the release namespace:

    apiVersion: traefik.io/v1alpha1
    kind: ServersTransport
    metadata: {name: ok-console-backend, namespace: openkubes}
    spec: {serverName: ok-console-console.openkubes.svc, rootCAsSecrets: [ok-console-tls]}

### External HTTPS certificate (customer PKI, private cert-manager issuer, Let's Encrypt)

The Ingress terminates external HTTPS with a certificate you own, in its own Secret. The chart never writes that Secret
and refuses an `ingress.tlsSecret` that names one of its internal Secrets. Choose exactly one owner:

- **Customer PKI.** Create a `kubernetes.io/tls` Secret in the release namespace. `tls.crt` holds the leaf and its
  intermediates, `tls.key` the key. Set `ingress.tlsSecret` to it, without issuer annotations. To renew, replace both
  keys of the same Secret (`kubectl create secret tls … --dry-run=client -o yaml | kubectl apply -f -`). The controller
  serves the new certificate without a Console upgrade or restart.
- **cert-manager with a private issuer.** Set `ingress.tlsSecret` to a new Secret name, and set
  `ingress.annotations` to `cert-manager.io/issuer: <name>` or `cert-manager.io/cluster-issuer: <name>`. Alternatively,
  point `ingress.tlsSecret` at the output Secret of a Certificate you manage. cert-manager renews it in place.
- **Let's Encrypt.** This is the same as the cert-manager path with an ACME issuer (HTTP-01 through the Ingress class,
  or DNS-01). The host must be publicly resolvable, and the HTTP-01 solver must be reachable on port 80. *Not
  qualified by OpenKubes yet:* the issuance and renewal behaviour follows cert-manager and was not exercised against
  Let's Encrypt in v1.2.7 qualification.

In every case:

- **Backend.** The ingress controller keeps verifying the Console backend with the internal CA and the Service name,
  as shown below.
- **Producers.** They never use the external chain.
- **Hostname changes.** Update `ingress.host` and `console.origin` together, and add the new redirect URI at the OIDC
  provider. Internal certificates are unaffected.
- **Clients.** Browsers must trust the external issuer. Private issuers need their CA distributed to clients.
- **Rollback.** Restoring the previous Secret, or the previous issuer annotations, restores the previous certificate.

If the OIDC issuer has a private name that cluster DNS does not resolve, add it with `console.hostAliases` and allow
egress to it with `networkPolicy.extraEgress`.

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

This build uses one regular BFF replica and the installation PostgreSQL database. Enable only on a trusted network with enforced egress restrictions. The default is off. Configure the existing mTLS Producer with its cluster UID, both inventory projections and a single opted-in Deployment. Pin the namespace and Deployment UIDs. The published image supports both sign-in methods. Without OKAI the Console lists the OK AI Hub under Extensions with these setup steps. With OKAI enabled the chart uses Recreate to fence process-local investigations. Expect a brief interruption during an upgrade.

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

### Authentication and session policy (Settings → Security)

The policy is on by default. Sessions end after 60 minutes without user activity (`security.idleMinutes`) and after 8 hours in all (`security.maximumMinutes`). Only real user activity in the browser extends a session. Background requests, such as Ask OKAI status polling, never do. Set `security.enabled=false` to keep the earlier fixed session lifetimes.

With `security.management=console` (the default), an authorized Super Admin manages the policy in Settings → Security, within the deployment limits. No restart is needed.
- **TOTP Required:** every Local user, Super Admins included, sets up an authenticator and enters a code at each sign-in. Installations that were initialized before this version keep it on upgrade.
- **TOTP Disabled:** Local users sign in with their password only. Anyone may still set up an authenticator voluntarily at sign-in. Fresh installations start here.
- `security.localTotp` is the deployment minimum. `disabled` (default) lets the Super Admin choose. `required` locks TOTP on so the UI cannot turn it off.
- With `security.management=deployment`, the values are the policy itself and Settings shows them read-only.

Every change is audited and signs everyone out.
- **Relaxing** (TOTP Disabled, longer timeouts) needs the Super Admin's password and a fresh authenticator code.
- **Tightening** needs only the password, so a password-only Super Admin can always turn TOTP back on.
- Federated (OIDC) users keep the MFA of their identity provider. Federated Super Admins can change Security settings only when `identity.oidc.requiredAmr` includes `pwd` and `otp`, with the explicit `security.settings.manage` permission in the installation subject mapping, after a fresh sign-in.

Changing Security policy requires a new ordinary sign-in. For a live policy transition or recovery, fence traffic, advance `console.sessionEpoch`, drain old pods and pending callbacks, then resume after checking the new policy. Use a fresh epoch when reverting too. An intentional rollback to an older image requires its own verified deployment controls. Kubernetes API MFA and Gateway and native kubeconfig lifetimes have their own policies.

