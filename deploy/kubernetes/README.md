# OK-166 secure runtime deployment scaffold

This directory is a fail-closed starting point, not a directly deployable
production bundle. Every resource is JSON, which is also valid Kubernetes input
and allows the repository tests to inspect the complete object without a YAML
parser ambiguity.

The deployment authorization guard is part of `pnpm test:deployment`. It renders
every target overlay with `kubectl kustomize` and parses the result with Python 3
and PyYAML; both commands must be available when running that focused check.

## Deliberate safety stops

- The Deployment image uses an all-zero, syntactically valid digest. Replace it
  with the verified digest produced by the reviewed release workflow.
- `.invalid` origins and endpoints prevent accidental connection to a real
  identity provider or observed-state producer.
- `REPLACE_*` authority values must come from reviewed environment policy.
- The five referenced Secret objects are not included. Provision them through the
  accepted secret-delivery system with the keys and file contracts documented
  in `.env.example`; never commit their values.
- The included NetworkPolicy is default-deny only. A target-specific overlay
  must explicitly allow trusted Gateway ingress plus DNS, PostgreSQL, OIDC, and
  observed-state egress using selectors/CIDRs that are valid for that cluster.
  Do not add a generic allow-all egress rule.
- The namespace is intentionally not created here. The operator must supply an
  existing `openkubes-console` namespace enforcing the Restricted Pod Security
  Standard and the required Secret/RBAC policy.

## Build and local inspection

```bash
docker build \
  --build-arg VCS_REF="$(git rev-parse HEAD)" \
  --tag ok-console:ok-166 \
  .

docker inspect ok-console:ok-166
```

The image builds the Vite application, retains only production Node.js
dependencies, runs as the image's non-root `node` user, writes no application
state, and serves both static assets and `/api/console/v0` from port 8787.

## Target-cluster completion

Before applying these objects, a deployment owner must:

1. replace the image digest and every `.invalid` / `REPLACE_*` value;
2. provision the five referenced Secrets outside Git, including the explicit
   producer CA and Console BFF workload certificate/key;
3. add narrow ingress, DNS, PostgreSQL, OIDC, and observed-state NetworkPolicies;
4. confirm the CNI enforces NetworkPolicy and the namespace enforces Restricted
   Pod Security;
5. validate resource sizing under concurrent scrypt attempts;
6. test readiness, rollout, disruption, database failure, and rollback; and
7. attach image SBOM, provenance/signature, vulnerability, and target-cluster
   policy Evidence to OK-166.

Apply only the completed overlay, not this fail-closed base directory.

## OK-169 local Kind deployment proof

The `overlays/local-kind` path is an intentionally separate, development-only
projection of the secure base. It runs one replica with the deterministic
fixture source and disables session persistence, OIDC, and exceptional local
accounts. Because the BFF prototype authorizer is otherwise disabled, this
overlay explicitly sets `OK_CONSOLE_DEV_PROTOTYPE_ENABLED=true` and
`OK_CONSOLE_DISPOSABLE_LOCAL_CLUSTER_ACKNOWLEDGED=true`. The second setting
acknowledges the disposable Kind Pod's non-loopback bind; the verifier targets
`kind-${OK_CONSOLE_KIND_CLUSTER:-ok-console-ok169}`. These BFF server settings are independent
of browser `VITE_CONSOLE_AUTH_MODE`. It neither needs nor creates application
Secrets. The base directory retains every production safety stop described
above.

Run the complete local proof from the repository root:

```bash
./deploy/kubernetes/verify-local-kind.sh
```

The verifier requires a clean source tree, builds the current revision, creates
the bounded `ok-console-ok169` Kind cluster, loads the image,
renders the overlay, rejects unresolved production placeholders, waits for the
rollout, verifies the requested image, OCI source revision, and runtime security
projection, proves a restart rollout, and exercises the liveness, readiness, and
Console routes. The verifier refuses to modify a pre-existing cluster with the
same name. Its newly created cluster is deleted after the proof.

To retain it for visual inspection:

```bash
OK_CONSOLE_KEEP_CLUSTER=true ./deploy/kubernetes/verify-local-kind.sh
kubectl --context kind-ok-console-ok169 \
  --namespace openkubes-console \
  port-forward service/ok-console 8787:8787
```

Then open <http://127.0.0.1:8787>. Delete the retained cluster explicitly when
finished:

```bash
kind delete cluster --name ok-console-ok169
```

To verify a published candidate, select it by digest, never only by tag:

```bash
OK_CONSOLE_IMAGE='ghcr.io/openkubes/ok-console@sha256:<64-hex-digest>' \
OK_CONSOLE_EXPECTED_REVISION='<40-hex-git-revision>' \
./deploy/kubernetes/verify-local-kind.sh
```

The local overlay preserves non-root execution, the read-only root filesystem,
dropped capabilities, disabled ServiceAccount token mounting, resource bounds,
probes, and default-deny policy. Kind's default CNI does not itself prove target
cluster NetworkPolicy enforcement; that remains an explicit later environment
gate.

## OK-172 ok-shared live slice

The `overlays/ok-shared-live` path is the render-first Phase B1 candidate. Its
`kustomization.yaml` pins the Console and observed-state producer images by
digest; that file, not this README, is the record of the current pins. The
Console uses PostgreSQL-backed sessions with OIDC (`keycloak-openkubes`) and
break-glass local access, and the producer's explicit `hosting-cluster` source. The
source reads Kubernetes version, a bounded Node list, and the exact
`Deployment/openkubes-console/ok-console`; it installs and reads no Crossplane,
KubeVirt, or CAPI APIs.

The Helm-managed `openkubes-observer` primary is distinct from this historical
Producer Deployment. Its dedicated serving CA and two-phase trust transition
are covered by the [managed serving TLS cutover](overlays/ok-shared-live/producer-serving-cutover.md).

The target-specific dependencies are the existing Ready
`ClusterIssuer/ok-shared-internal-ca`, CloudNativePG, `StorageClass/local-path`,
Traefik `IngressClass/ok-ingress`, CoreDNS, and Cilium's explicit
`kube-apiserver` entity. The verifier fails if those facts drift. Certificates
use separate server and client identities; the producer requires the exact
Console SPIFFE URI. NetworkPolicies permit only Traefik ingress, DNS,
PostgreSQL, producer mTLS, and the producer's Kubernetes API read path.
The CNPG operator may reach only the database instance-manager status port
`8000`; application traffic remains restricted to Console pods on `5432`.

Verify a reviewed change package read-only: render, non-forced server-side
dry-run of every admitted object against the approved delta, managedFields
ownership inventory, a drift check of every other rendered object, and the
running Pods' image identity. It never applies and never forces conflicts:

```bash
./deploy/kubernetes/verify-ok-shared-readonly.sh <approved-package-dir> <new-output-dir>
```

`verify-ok-shared-live.sh` dry-runs and applies with `--force-conflicts`, taking
ownership of fields held by other managers. It is the historical Phase B1
transition path; do not use it for a change that must leave other managers'
fields untouched.
The existing Preview ingress-policy identity is deliberately reused and
narrowed to Traefik, preventing the old same-namespace allow rule from
remaining as an additive policy after the transition.

Two application Secrets are deliberately absent from Git. Provision them from
an interactive TTY; the password is hidden, confirmed, never passed in process
arguments, and never printed. The provisioner refuses implicit rotation:

```bash
OK_CONSOLE_APPLY_BOOTSTRAP=true \
  node ./deploy/kubernetes/provision-ok-shared-bootstrap.mjs
```

Store the entered password immediately in the approved credential manager.
Routine DEV Console updates follow [the steps below](#updating-the-dev-console-on-ok-shared).
A future production qualification of the Console follows the
[maintenance procedure](../../docs/evidence/ok-170/maintenance-procedure.md) in a separately
approved window. Do not run `verify-ok-shared-live.sh` with `OK_CONSOLE_APPLY_LIVE=true`
for either: its apply forces conflicts.

For the historical Phase B1 transition, that verifier waits for all certificates, the CNPG database, the producer and
the Console; checks both immutable images and producer allow/deny RBAC; and
proves health, readiness, static delivery, and unauthenticated API denial. It
does not print Secret data and contains no delete or rollback mutation.
The protected projection denial is the BFF contract's bounded `403 FORBIDDEN`;
credential rejection on the dedicated bootstrap authentication route remains
the separate `401` boundary.

The route is `https://console.ok-shared.internal`. Trust only the public CA
certificate carried in `Secret/ok-console-ingress-tls`. Sign-in uses OIDC
through `keycloak-openkubes`; break-glass local access additionally requires a
12–512 character operational reason, and every sign-in writes credential-free
audit Evidence to PostgreSQL.

The recovery overlays (`ok-shared-bootstrap-recovery`, `ok-shared-breakglass`)
pin the linux/amd64 children in `overlays/expected-digests.json`. Both records
retain the signed index and the platform-child digests. The renderer requires
the overlay pin and rendered Console image to match the recorded amd64 child.
Both entries include provenance (`authMode`, `dataMode`,
`releaseTag`, `revision`). The renderer refuses an unreleased sentinel.
`verify-recovery-image.sh local <commit>` checks two clean bootstrap builds without
publishing; `RECOVERY_VERIFY_BUILD_AUTH_MODE=breakglass` must fail at the auth-mode
label. Run `verify-recovery-image.sh registry bootstrap <C1-R-index-ref>` for
bootstrap and `verify-recovery-image.sh registry breakglass <C1-index-ref>` for
breakglass.

## Updating the DEV Console on ok-shared

The Console in `openkubes-console` is a DEV environment. A routine update changes the pinned
digest in `overlays/ok-shared-live` in a reviewed PR, then applies only the Console Deployment
from that overlay, as field manager `ok-172-live`. Never use `--force-conflicts`. Do not use
`verify-ok-shared-live.sh` for the apply, because it forces conflicts, and do not apply the whole
overlay, because that claims field ownership on objects the update does not change.

1. Render the overlay and compare the Deployment with the live one. Continue only if the diff
   shows the intended change and nothing else. `kubectl diff` exits 1 when there is a difference.

   ```bash
   export KUBECTL_KUBERC=false
   render="$(mktemp -d)"
   kubectl kustomize deploy/kubernetes/overlays/ok-shared-live -o "$render"
   kubectl --context ok-shared-admin@ok-shared diff --server-side \
     --field-manager=ok-172-live -f "$render/apps_v1_deployment_ok-console.yaml"
   ```

2. Check that the target worker has room for one extra Console Pod during the rollout (250m CPU,
   256 MiB memory) and keeps more than 15 % of its image filesystem free after the pull; below
   that, kubelet evicts workloads. The overlay places both replicas on the worker that also
   runs the single PostgreSQL instance, because the other workers lack the space. While that
   worker is down, the DEV Console is unavailable.

3. Apply the Deployment and wait. Stop on a conflict. The rollout strategy starts a new Pod before
   it stops an old one (surge 1, unavailable 0).

   ```bash
   kubectl --context ok-shared-admin@ok-shared apply --server-side \
     --field-manager=ok-172-live -f "$render/apps_v1_deployment_ok-console.yaml"
   kubectl --context ok-shared-admin@ok-shared -n openkubes-console \
     rollout status deployment/ok-console --timeout=300s
   ```

4. Check that both Ready Pods report the pinned digest. Sign in as a named user, check the
   Overview, Clusters and Evidence views, then sign out.

To recover, set the previous digest in the overlay, keep the placement, and repeat the steps. A conflict means another writer has taken the image field: stop and resolve the ownership
first. Keep the session epoch and authorization revision unchanged, or every user must sign in
again. Do not use `kubectl rollout undo`: it changes the Deployment under another field manager.

## DEV preview (ok-console-preview)

The DEV Console in `openkubes-console` replaces this preview. Keep the overlay only to recreate
an isolated preview; step 4 creates its accounts from scratch.

This unqualified DEV preview on ok-shared is for non-production, read-only
use. The management cluster card is a configured identity with readiness
Unknown. Its version and region come from configuration and default to
unknown. The hosting cluster name and region also come from configuration.
The producer observes nodes, the hosting cluster's Kubernetes version, and
the two preview Deployments live. The preview has its own PostgreSQL database,
bootstrap identities, and ingress. The preview tests compare its migrations
with the `ok-shared-live` migrations ConfigMap. No GitOps controller may sync
this directory.

Use the dedicated field manager `ok-console-preview` for every apply and
never use --force-conflicts.

1. Create only the namespace with server-side apply.

   ```bash
   kubectl --context ok-shared-admin@ok-shared apply --server-side \
     --field-manager=ok-console-preview -f deploy/kubernetes/overlays/ok-console-preview/namespace.yaml
   ```

2. Run a server-side dry-run of the entire overlay. Proceed only if it succeeds.

   ```bash
   kubectl --context ok-shared-admin@ok-shared apply --server-side --dry-run=server \
     --field-manager=ok-console-preview -k deploy/kubernetes/overlays/ok-console-preview
   ```

3. Apply the overlay.

   ```bash
   kubectl --context ok-shared-admin@ok-shared apply --server-side \
     --field-manager=ok-console-preview -k deploy/kubernetes/overlays/ok-console-preview
   ```

4. Create the two bootstrap Secrets using bash or zsh. Set `PREVIEW_USERS` to
   the complete whitespace-separated list of 1–32 usernames, for example
   `export PREVIEW_USERS="alice bob carol"`. Names must be
   unique after the BFF applies NFKC normalization, trims, and folds to lowercase.
   Choose a separate 16–256 character password for each user, save it in your
   credential manager, and enter it at that user's hidden prompt. Each password
   is entered on one line. The snippet sends passwords to Node over stdin
   using ASCII Unit Separator (U+001F) as the delimiter and rejects passwords
   containing that character. It derives each verifier with a separate raw salt
   and streams both Secret manifests to kubectl over stdin. Passwords and
   generated Secret material stay out of files, command arguments, and logs.
   The shared-cluster `provision-ok-shared-bootstrap.mjs` script targets
   `openkubes-console`.

   ```bash
   (
     set +ax
     set -euo pipefail
     preview_users=$(node -e '
   const users = (process.env.PREVIEW_USERS ?? "").split(/\s+/).filter(Boolean)
   if (users.length < 1 || users.length > 32) throw new Error("Set PREVIEW_USERS to 1–32 usernames.")
   const seen = new Set()
   for (const username of users) {
     const normalized = username.normalize("NFKC").trim().toLowerCase()
     if (username.length > 512 || !normalized || normalized.length > 128 ||
         [...normalized].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
       throw new Error("Invalid preview username.")
     }
     if (seen.has(normalized)) throw new Error("Duplicate preview username.")
     seen.add(normalized)
   }
   process.stdout.write(users.join("\n"))
   ')
     unset preview_password preview_passwords
     preview_passwords=()
     while IFS= read -r preview_user; do
       printf 'Preview password for %s: ' "$preview_user" >&2
       IFS= read -r -s preview_password <&3 || {
         printf '\nPassword input ended before submission.\n' >&2
         exit 1
       }
       printf '\n' >&2
       preview_passwords+=("$preview_password")
     done 3<&0 <<< "$preview_users"
     printf '%s\037' "${preview_passwords[@]}" |
       PREVIEW_USERS="$preview_users" node -e '
   const { readFileSync } = require("node:fs")
   const { randomBytes, scryptSync } = require("node:crypto")
   const users = process.env.PREVIEW_USERS.split("\n")
   const passwords = readFileSync(0, "utf8").split("\x1f").slice(0, -1)
   if (passwords.length !== users.length) throw new Error("Passwords must not contain U+001F.")
   if (passwords.some(password => password.length < 16 || password.length > 256)) {
     throw new Error("Use a 16–256 character password.")
   }
   const accounts = { version: "v1", accounts: users.map((username, index) => {
     const salt = randomBytes(16)
     const verifier = scryptSync(passwords[index], salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
     return {
       username, enabled: true, identityId: username, displayName: username,
       environmentId: "ok-shared-preview", tenantIds: ["platform"],
       permissions: ["platform.read", "clusters.read", "evidence.read"],
       salt: salt.toString("base64"), verifier: verifier.toString("base64"),
     }
   }) }
   const randomKey = () => randomBytes(32).toString("base64")
   const secret = (name, files) => ({
     apiVersion: "v1", kind: "Secret", type: "Opaque",
     metadata: {
       name, namespace: "ok-console-preview",
       labels: {
         "app.kubernetes.io/part-of": "ok-console-preview",
         "openkubes.io/environment": "dev-preview",
       },
     },
     data: Object.fromEntries(Object.entries(files).map(([key, value]) =>
       [key, Buffer.from(value, "utf8").toString("base64")])),
   })
   process.stdout.write(JSON.stringify({ apiVersion: "v1", kind: "List", items: [
     secret("ok-console-preview-local-access", { "accounts.json": JSON.stringify(accounts), pepper: randomKey() }),
     secret("ok-console-preview-session", { "keys.json": JSON.stringify({ "session-key-v1": randomKey() }) }),
   ] }))
   ' |
       kubectl --context ok-shared-admin@ok-shared -n ok-console-preview apply --server-side \
         --field-manager=ok-console-preview -f -
   )
   ```

   To add or remove a user, re-run step 4 with the complete roster and enter
   passwords for every listed user. This replaces the local-access Secret and
   rotates the session Secret. Restart the preview `ok-console` Deployment after
   applying the Secrets so the BFF loads the new accounts. Until the restart,
   running Pods still use their previous accounts and key. Existing sessions
   can continue until restart or expiry (5 minutes idle, 15 minutes maximum).
   After the restart, users must sign in again because the new key cannot
   decrypt their previous sessions.

5. Wait for the database, certificates, and both Deployments to become Ready.
   CNPG creates the database Secrets `ok-console-preview-db-app` (key `uri`)
   and `ok-console-preview-db-ca`
   (key `ca.crt`). cert-manager issues the ingress and producer server
   certificates and the Console client certificate using
   `ClusterIssuer/ok-shared-internal-ca`.

   ```bash
   kubectl --context ok-shared-admin@ok-shared -n ok-console-preview \
     wait --for=condition=Ready cluster.postgresql.cnpg.io/ok-console-preview-db --timeout=300s
   kubectl --context ok-shared-admin@ok-shared -n ok-console-preview \
     wait --for=condition=Ready certificate --all --timeout=300s
   kubectl --context ok-shared-admin@ok-shared -n ok-console-preview \
     rollout status deployment/observed-state-producer --timeout=300s
   kubectl --context ok-shared-admin@ok-shared -n ok-console-preview \
     rollout status deployment/ok-console --timeout=300s
   kubectl --context ok-shared-admin@ok-shared -n ok-console-preview \
     get deployment,ingress,certificate,cluster.postgresql.cnpg.io
   ```

   Add `<ok-shared external ingress IP> console-preview.ok-shared.internal`
   to your hosts file, trust the internal CA, and open
   `https://console-preview.ok-shared.internal`.

Before removal, record the PV names bound to the preview database PVCs and
confirm their `local-path` reclaim policy is `Delete`.

```bash
kubectl --context ok-shared-admin@ok-shared get pv -o json |
  jq -r '.items[] | select(.spec.claimRef.namespace == "ok-console-preview") |
    [.metadata.name, .spec.claimRef.name, .spec.storageClassName, .spec.persistentVolumeReclaimPolicy] | @tsv'
```

To remove the preview and its database data, delete the namespace and both
cluster-scoped RBAC objects. No GitOps controller may sync this directory,
including during removal and readback. The final readback should return no
object names.

```bash
kubectl --context ok-shared-admin@ok-shared delete --ignore-not-found \
  clusterrolebinding/ok-console-preview-observed-state-producer \
  clusterrole/ok-console-preview-observed-state-producer
kubectl --context ok-shared-admin@ok-shared delete namespace/ok-console-preview --ignore-not-found
# Set pv_name to a PV name recorded before deletion and repeat this wait for each recorded PV.
kubectl --context ok-shared-admin@ok-shared wait --for=delete "pv/${pv_name:?set a recorded PV name}" --timeout=120s
kubectl --context ok-shared-admin@ok-shared get --ignore-not-found -o name \
  namespace/ok-console-preview \
  clusterrole/ok-console-preview-observed-state-producer \
  clusterrolebinding/ok-console-preview-observed-state-producer
kubectl --context ok-shared-admin@ok-shared -n ok-console-preview \
  get certificates.cert-manager.io,certificaterequests.cert-manager.io -o name
kubectl --context ok-shared-admin@ok-shared get pv -o json |
  jq -r '.items[] | select(.spec.claimRef.namespace == "ok-console-preview") | .metadata.name'
```

When a preview change intentionally changes the render, regenerate both
fixtures with `kubectl kustomize` and review the golden YAML diff with the
overlay change. The test compares parsed documents with sorted mapping keys
and preserves document and list order. It reports the kubectl client version
on a mismatch.

```bash
kubectl kustomize deploy/kubernetes/overlays/ok-console-preview \
  > deploy/kubernetes/fixtures/ok-console-preview/render.golden.yaml &&
  (
    cd deploy/kubernetes/fixtures/ok-console-preview || exit
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum render.golden.yaml
    else
      shasum -a 256 render.golden.yaml
    fi > render.golden.sha256
  )
```

## Development image publication

`.github/workflows/publish-dev-image.yaml` publishes only a `dev-v*` tag whose
revision is already reachable from `main`. All workflow actions are pinned to
full commit SHAs. The workflow verifies the source, publishes a multi-platform
GHCR image, applies the HIGH/CRITICAL development vulnerability gate, produces
an SPDX SBOM, records build and SBOM attestations, and keylessly signs the exact
digest.

After the implementation is merged and green, an authorized maintainer creates
and pushes an annotated candidate tag, for example:

```bash
git switch main
git pull --ff-only
git tag -s dev-v0.1.0-rc.1 -m 'OpenKubes Console development candidate 0.1.0-rc.1'
git push origin dev-v0.1.0-rc.1
```

The repository must protect the `dev-v*` tag pattern and restrict creation and
deletion to the release maintainers. The GHCR package should be public for the
community preview unless a reviewed distribution policy says otherwise.

Use the immutable identity printed in the workflow summary. Verify its GitHub
attestation and Sigstore identity before deployment:

```bash
gh attestation verify \
  'oci://ghcr.io/openkubes/ok-console@sha256:<64-hex-digest>' \
  --repo openkubes/ok-console

cosign verify \
  --certificate-identity \
  'https://github.com/openkubes/ok-console/.github/workflows/publish-dev-image.yaml@refs/tags/dev-v0.1.0-rc.1' \
  --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' \
  'ghcr.io/openkubes/ok-console@sha256:<64-hex-digest>'
```

A mutable discovery tag is never a deployment identity. Publication here means
**development candidate**, not stable or production-ready release.

## PostgreSQL query deadlines

PostgreSQL client reads use `OK_CONSOLE_POSTGRES_QUERY_TIMEOUT_MS` (default statement timeout + `1000` ms,
integer `250..61000` ms; explicit values must exceed statement timeout), passed as pg `query_timeout`. This bounds queries even
when the server stops responding after startup. Server-side
`OK_CONSOLE_POSTGRES_STATEMENT_TIMEOUT_MS` determines the default client timeout
by adding 1000 ms; an explicit client timeout must exceed it. Pool acquisition uses
`OK_CONSOLE_POSTGRES_CONNECT_TIMEOUT_MS`; idle connections use
`OK_CONSOLE_POSTGRES_IDLE_TIMEOUT_MS`, and `OK_CONSOLE_POSTGRES_POOL_MAX` bounds
pool slots, including in-flight connects. See the BFF diagnostic vocabulary for
`PG_QUERY_TIMEOUT` (no reply within query_timeout), `PG_STATEMENT_TIMEOUT`
(SQLSTATE 57014), `PG_CONNECT_TIMEOUT` and `PG_POOL_TIMEOUT`.

## OK-170 continuity gates

`node deploy/kubernetes/ok170-gates.mjs <mode> --context <context> --namespace
openkubes-console ...` requires Node 22, kubectl **v1.34.1**, and caller environment
`KUBECTL_KUBERC=false`. Every request pins the target and a 10-second timeout.
Inputs are single-object JSON files; failures emit one reason and no PASS line.
Successful runs emit a small JSON result followed by `PASS <mode>`.

- `ownership-inventory --allowlist <file> [--forbid-manager <name>]` checks every
  managedFields manager, operation and subresource against `{ "Kind/name": [{ "manager":
  "name", "operation": "Apply", "subresource": "", "required": true }] }`.
  Empty managedFields fail; required entries must be present.
- `ownership-adopt --snapshot <file> --selected <file> --artifact <file>` checks
  unchanged values, generation and other owners; every selected path must already
  have another owner, with exactly the selected new
  ownership. Selected input is `{ "Kind/name": { "manager": "adopter", "paths":
  [["f:spec", "f:selector"]] } }`; paths use the object's fieldsV1 leaf tokens.
- `ownership-release` takes those same flags plus `--manager <releasing-manager>`.
  It requires prior live adoption and exactly the selected release. Both ownership
  steps support `--apply`, which runs only after the dry-run succeeds, pins the
  snapshot resourceVersion and verifies a fresh read against that snapshot.
- `permissions --matrix <file>` checks SA existence, every positive control, a complete
  SelfSubjectRulesReview (including name-restricted grants), then each
  denial. Matrix shape: `{ "sa": { "allow": [["get", "configmaps"]], "deny":
  [["get", "secrets"]] } }`. Denials require exactly `no` and exit 1. Resources use
  `resource[.group][/subresource]`. Discovery resolves plural, singular, short name
  or kind to one canonical group/resource before checks; unknown or ambiguous
  names fail. Subresources use the explicit can-i `--subresource` flag.
- `admission --snapshot <file> --artifact <file> --manager <name> --delta <file>`
  checks the complete spec/data/binaryData/immutable and metadata
  labels/annotations/finalizers/ownerReferences diff, including
  deletions and ordered arrays. Delta shape: `[{ "path": "/spec/replicas",
  "value": 1 }]` or `[{ "path": "/data/key", "deleted": true }]`. Alternatively,
  `--expect-rejection conflict|invalid --expect-paths '["field.path"]'` requires
  exactly that rejection class and path set. Conflict also requires
  `--expect-conflict-manager <name>`; conflict paths have a leading dot.

Adopt, release and admission require a freshly retained `kubectl get ...
--show-managed-fields -o json` snapshot with matching live uid/resourceVersion, ownership and compared roots.
Artifacts must match its kind/name and target namespace.
Run `pnpm test:deployment` (or `pnpm exec vitest run
deploy/kubernetes/ok170-gates.test.ts` for the CLI fixtures). Run
`KIND_NODE_IMAGE=<locally-built-v1.34.1-image> pnpm verify:gates-kind` with kind,
Node 22 and kubectl v1.34.1 on PATH for the disposable server proof. It creates a
unique cluster, exercises both passing and failing gates, deletes the cluster
on exit, and retains logs under `test-results/ok170-gates/`. Only successful
verification and cleanup emit `KIND-PROOF PASS v1.34.1`.

### Limits

- `--apply` has no rollback. A timeout after sending the request can leave the
  object changed; recover with a fresh snapshot, then run inventory.
- The tool trusts the first kubectl on PATH, after checking its version.
- Deny matrices prove only the pairs listed.
- Ingress is not exercised in the kind proof.
- Expected rejections cannot cover ValidatingAdmissionPolicy denials or multi-key
  list paths (e.g. `.spec.ports[port=80,protocol="TCP"]`).
- An invalid-message reason containing `, <word>: ` can add a phantom path
  (adds, never hides).
- The rules review reflects RBAC only.

- Expected conflicts assume the conflict text forms in the fixture: Apply and
  Update managers without a timestamp suffix. Other forms are unclassified and
  fail closed.
- `--expect-conflict-manager` matches the manager name, not its operation.
- Subresource names in the matrix are not checked against discovery. A misspelt
  deny pair passes for that pair only.
- Cluster-scoped resources (e.g. nodes) are not supported in the matrix.
- Ambiguous names such as `events` must be group-qualified (core: a trailing
  dot, `events.`).
- `api-resources` silently omits groups of unavailable aggregated APIs; pairs
  in those groups fail as unknown.
- Warning-line handling is unit-tested only.

### Build the offline OK-170 G0 package

From the reviewed checkout, use kubectl v1.34.1 (required for G0), and Python 3
with PyYAML.

```sh
node deploy/kubernetes/build-ok170-g0-package.mjs --new-identifiers ledger.json
node deploy/kubernetes/build-ok170-g0-package.mjs --release release.json \
  --identifiers ledger.json --out new-g0-directory --checkpoint g0 \
  --ownership pre-h --deltas deltas.json --allowlist allowlist.json \
  --release-selected release-selected.json --undo-selected undo-selected.json \
  --pre-h-allowlist pre-h-allowlist.json --post-h-allowlist post-h-allowlist.json
```

Use [the release fixture](fixtures/ok170-release.json) for the input shape. Its
C0/P0 linux/amd64 child image references match the tracked pins. The fixture
uses synthetic candidate digests. For a window, record the G0 live pair in
`release.json` as C0 and P0 with their index and platform-child digests.
The builder uses their linux/amd64 children for `C0_ROLLBACK` and
`P0_MANIFEST`. The manifest records their G0 source. The runtime-identity
gate at `g0` verifies the live pair. If the G0 read differs from the tracked
`ok-shared-live` pins, stop and reconcile the pins in a reviewed change. Check the manifest's claimed
`sourceRevision` against `REVIEWED_CHECKOUT` and review the recorded render
versions before approval. Compare `SHA256SUMS` with the verifier's pathname
ordering using `LC_ALL=C`.

Select `g0`, `post-upgrade`, `rollback` or `forward` for the checkpoint's
runtime identity. Phase 3.1 expects C0/P0 during rollback. All Deployments use
the linux/amd64 child, and each release entry retains its index for provenance.
If the producer is unchanged, P1 may equal P0 when the image, platform map and
provenance entries agree. The producer steps still run, and the admission matrix
requires empty producer deltas for this case. Pass the reviewed
baseline overlay's directory name with `--overlay` (default `ok-shared-live`),
and point `OK170_OVERLAY` at that directory when running the verifier.
The builder uses that overlay for verifier inputs and uses `ok-shared-live`
for the baseline and G0 operation artifacts, with the undo Service coming
from `ok-shared-breakglass`. Obtain the deltas and allowlist from the
procedure's admission and inventory steps.

Use `--checkpoint g0` for both G0 packages. Select `--ownership pre-h` with
both producer Service Apply owners required and an explicit empty Service
delta. Select `--ownership post-h` with only `ok-172-live` required for
the Service. Both packages include and hash the two Service-only allowlists
and both selected field-path files for handover and undo. Keep snapshots in
private scratch as directed by the procedure. For a draft, use
`--artifacts-only` and omit `--ownership` and all six verifier input flags.

Generate the ledger with `--new-identifiers` once per window. Reviewers must
confirm first use before approval because the offline builder has no window
history. The retry row supplies `EMERGENCY_C_RETRY.json`, a hashed Console
Deployment artifact. The transition row is allocated only. Further retries
require fresh values and reapproval. The separate per-object
`C1_UPGRADE_CONFIGMAP.json` remains provisional pending the G0 delta and a
procedure decision on its apply step. Build against the reviewed checkout
after the C1 break-glass pin change updates `overlays/expected-digests.json`.
Recovery rendering also requires the matching released bootstrap pin.

After an unresolved apply attempt, only Recovery E can continue the window.
