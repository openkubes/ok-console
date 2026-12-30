# Local development environment

New here? Start with the [development workflow](workflow.md): onboarding, and the path from a local change to the ok-shared DEV Console.

One orchestrator, `scripts/dev/okdev.sh`, driven by `make dev-*`. It has two modes:

| Mode | What runs | Use it for |
| --- | --- | --- |
| **Lightweight** (default) | PostgreSQL 16 container + host-process BFF in the existing `ok-local` profile, serving the built Console over HTTPS loopback, + two persistent kind clusters with real observations | Day-to-day Console and BFF work with real PostgreSQL sessions, Local sign-in, cluster registration and Get Kubeconfig |
| **Kind** | The existing OK-258 qualification runners on a disposable kind cluster | End-to-end Get Kubeconfig qualification before a PR touching that path |

Lightweight mode uses the unchanged `ok-local` security profile described in
[OK-214 local identity](../security/ok214-local-identity.md). The orchestrator only
automates that procedure; it adds no bypass, prototype session or fixture login.

## Prerequisites

macOS with Docker Desktop, `openssl`, `curl`, `nc`, Python 3, pnpm and Node.js 22
(the CI version; Node 24 also works). Run `pnpm install --frozen-lockfile` once per worktree.
If the `node` on your `PATH` is broken, the orchestrator falls back to Homebrew
`node@22`/`node@24`, or set `OKDEV_NODE_BIN` to a Node `bin` directory.
Lightweight mode also needs `kind`, `kubectl` and `helm`. Kind mode additionally needs
the Playwright Chromium browser (`pnpm exec playwright install chromium`).

## Lightweight mode

```sh
make dev-init     # once: local CA + loopback cert, named Bootstrap account, PostgreSQL, migrations
make dev-up       # start PostgreSQL and the local clusters, build the Console, start the BFF
```

`dev-init` is attended. It prompts for the named Bootstrap password (15+ characters)
through `bff/cli/provisionLocalBootstrap.mjs`. That account can only initialize and
recover Local users. Then create your accounts through the running BFF:

```sh
make dev-admin ARGS="initialize dev-admin --admin boot-operator"
make dev-admin ARGS="create alice --admin dev-admin --console-reader"
make dev-restart  # exceptional Bootstrap access closes once the store is initialized
```

Open the printed origin (default `https://127.0.0.1:8787`) and sign in as `alice`.
The browser must trust the per-environment CA printed by `dev-up`. Import it into a
dedicated browser profile rather than your system keychain.

### Local TOTP (mandatory)

Every Local account signs in with password **and** an authenticator code (RFC 6238 TOTP: SHA-1, 6 digits, 30 s).
An account without an authenticator gets a session that can only enrol one: sign in with the code field left
empty, choose **Show authenticator secret**, add it to an authenticator app, and confirm with a code. Then sign in
again with the *next* code; each 30-second code is accepted once.

Because `make dev-admin create …` signs in as the named administrator, enrol that administrator in the browser
first. For development and QA accounts you may keep the secret in a private file instead of a phone app, and
compute codes from it. Never commit the file, paste it into tickets or log a code:

```sh
umask 077
pbpaste | node scripts/dev/localTotp.mjs save ~/.okdev-secrets/dev-admin.totp   # the setup key shown once at enrolment
node scripts/dev/localTotp.mjs code ~/.okdev-secrets/dev-admin.totp             # current code; the file must be 0600
```

Automation (labs, e2e) uses `signInWithTotp()` from the same module: it enrols an account on its first sign-in,
writes the secret to the given 0600 file and waits for a fresh time step between sign-ins. An administrator can
reset another account's authenticator (**Users → Manage → Reset MFA**); that signs the account out and it enrols
again at the next sign-in (delete its stale secret file). Bootstrap recovery also clears the administrator's
authenticator. The OK-258 Kubernetes profile keeps its client-certificate possession factor and needs no TOTP.

### Attended first administrator (bootstrap-admin)

Instead of `make dev-admin ARGS="initialize …"` through the Bootstrap account, the first administrator can be created
with the attended command a Helm installation uses inside the Console pod. It connects with the Console's own database
configuration, requires a terminal, reads the username and password from a hidden prompt and refuses once any
administrator exists:

```sh
set -a; . "$(make -s dev-config | awk '/^state dir/ {print $3}')/ok-local.env"; set +a   # paths only, no secrets
node bff/cli/bootstrapAdmin.mjs --reason "Initial dev installation"
# In a pod: kubectl exec -it <console-pod> -- /nodejs/bin/node bff/cli/bootstrapAdmin.mjs --reason "Initial installation"
```

The audit record (`Initialized`, actor `bootstrap`, reason and host) is written in the same transaction.

### Standalone in-cluster profile (`OK_CONSOLE_PROFILE=standalone`)

The Helm chart runs Local identity with `OK_CONSOLE_PROFILE=standalone`: password plus mandatory TOTP for every Local
account, the ordinary (not read-only) installation and the same authorization model; OIDC may be enabled alongside.
The Console serves HTTPS itself (`OK_CONSOLE_LOCAL_TLS_CERT_FILE`/`_KEY_FILE`) and requires `NODE_ENV=production`, an
exact HTTPS `OK_CONSOLE_ORIGIN`, PostgreSQL sessions over TLS (`OK_CONSOLE_POSTGRES_CA_FILE`) and the usual session,
envelope-key and pepper settings. It refuses to start with exceptional access (`OK_CONSOLE_LOCAL_ACCESS_MODE` other
than `disabled`, recovery), a deployment policy, insecure loopback PostgreSQL, or any OK-258 client-certificate or
single-operator setting. The first administrator comes only from `bootstrap-admin`.

| Command | Effect |
| --- | --- |
| `make dev-up` | Starts PostgreSQL, the local clusters and the BFF; applies idempotent migrations 001–021; rebuilds `dist/` unless `OKDEV_SKIP_BUILD=true` |
| `make dev-restart` | Stops the BFF, rebuilds and starts it again. Use after frontend or BFF changes, and after registering the workload cluster |
| `make dev-down` | Stops the BFF and the PostgreSQL container. **The database volume, credentials and both kind clusters are kept** |
| `make dev-env` | Prints the shell settings for running the Console's install command against the workload cluster |
| `make dev-status` / `dev-logs` | Show state and readiness / follow the BFF log |
| `make dev-config` | Show the resolved names, ports and paths |
| `make dev-reset` | **Destructive.** See below |

Lightweight mode shows only real, registered or observed infrastructure, like the
canonical DEV Console. It never falls back to fixture data: an unavailable or stale
source stays visible with its actual status. Prototype features are hidden like on the
shared Console (see [workflow.md](workflow.md)). Fixtures remain for automated tests and the
explicit demo mode: `pnpm dev` (fixture data) for fast UI iteration without a backend.
Lightweight mode serves the production-shaped build because the `ok-local` profile
requires the browser origin to equal the BFF's HTTPS origin.

### Local clusters

`dev-up` creates two single-node kind clusters on first use and keeps them across Console
restarts and `dev-down`:

| Cluster | Role |
| --- | --- |
| `ok-local-mgmt` | Runs the primary catalogue Producer from the signed chart (`openkubes-observed-state-producer` 0.5.0, image rc.32, both digest-pinned) with `clusterRole: management`, so it is the observed management plane. The Console reads it over mutual TLS on `127.0.0.1:8791`. |
| `ok-local-workload` | Target for the normal **Register cluster** workflow (Outbound). Has the demo Deployments `web` and `api` in namespace `demo`. |

Register the workload cluster once through the Console, as on canonical DEV:

1. Sign in as a Local administrator and open **Register Existing Cluster**. Keep
   **Outbound**, choose a cluster name, and select **Get install command**.
2. In a terminal, load the local settings and paste the install command:
   ```sh
   eval "$(make -s dev-env)"   # Node.js 22, kind-ok-local-workload context, local CA for curl and Node
   # paste the command from the Console
   ```
   The installer verifies the signed chart and confirms the connection through your
   signed-in browser. The Producer then sends observations to
   `https://host.docker.internal:8789`. The Console certificate covers that name.
3. Run `make dev-restart`. Once the registration is active, okdev enables
   **Local Gateway access** under **Get kubeconfig** for that cluster. It renders and applies the gateway RBAC with
   `deploy/kubernetes/ok258-access-rbac.mjs`: `get`/`list` on pods in `demo` for exactly
   one operator. It also issues the gateway worker a fresh one-hour TokenRequest
   credential on every start; the worker renews it while running (OK-261). The operator
   is `OKDEV_GATEWAY_OPERATOR`, or the only enabled Super Admin if that is unset.

A downloaded kubeconfig points at the gateway on `127.0.0.1:8790` and keeps working
after sign-out and Console restarts until it expires, is replaced or is revoked
(**Revoke kubeconfigs** on the cluster page).

Outbound and Pull Producers report the same default resource inventory
(`openkubes.resource-inventory/v1`) without any namespace or Deployment scope; the Resource Explorer shows it, filtered
per session by R1 (assigned namespaces AND Kubernetes `list` permission per kind; Nodes withheld from restricted
sessions). The okdev Producer pin (chart 0.5.0, rc.32) predates that inventory and reports none, so with the current
pin the demo Deployments are visible through `kubectl` with the downloaded kubeconfig rather than in the Explorer.

### Optional native-access cluster

Set `OKDEV_NATIVE_CLUSTER=<name>` and `OKDEV_NATIVE_DEVELOPER=<local username>` (optionally `OKDEV_NATIVE_PRODUCER_PORT`,
default 8795) to add a third kind cluster for **Native Kubernetes access** (ADR-046 two-role):

1. `make dev-restart` creates the cluster and applies the cluster owner's **access setup** with okdev's kind admin
   kubeconfig (the owner's credential): the same objects `node scripts/access-setup.mjs` prints for any cluster owner
   ([access setup](../install/access-setup.md)). It also adds the demo fixture: namespace `demo` (Pod Security
   `restricted`), the file-mapped Developer ServiceAccount `dev-<OKDEV_NATIVE_DEVELOPER>` with a small read Role in
   `demo`, and two demo Deployments.
2. As a Local administrator, open **Register Existing Cluster** and register the native cluster with either connection
   method: **Outbound connector** under any cluster name, or **Private mTLS pull** and the native cluster's route. Run the
   install command in an attended terminal:
   `eval "$(OKDEV_ENV_CLUSTER=<name> make -s dev-env)"`. The installer asks for the administrator's username, password and authenticator code.
3. `make dev-restart` again. okdev finds the single active registration of the native cluster's UID, writes the native
   issuer profile for it (with a fresh one-hour issuer seed) and the Developer can download **Native Kubernetes access**
   on that cluster's Access tab. The cluster keeps the name it was registered under (for Outbound, the entered cluster
   name). Issuance is bound to that registration and its pin (Pull: the enrolled server certificate; Outbound: the
   connector's peer certificate fingerprint), so it stops when the registration is revoked or replaced; run
   `make dev-restart` after re-registering.

#### Access assignments (Super Admin) and the final access model

ADR-046 amendment *final access model*: two product roles. **Super Admin** sees every namespace of every cluster of the
tenant and manages users and access. **Developer** sees only assigned clusters and namespaces. **Viewer** and
**Editor** are Kubernetes access levels for Developer assignments, not Console roles.

- **Users → Cluster access** (Super Admin): one form — User, Cluster, Namespaces (chosen namespaces or *All namespaces
  (except protected)*), Access level (Viewer or Editor). The Console writer (`openkubes-system/console-writer`) creates
  one ServiceAccount per user and cluster (`openkubes-access/ok-dev-<hash>`) and one RoleBinding per namespace to
  `openkubes-access-viewer` or `openkubes-access-editor` (labels `access.openkubes.io/managed-by=console`,
  `access.openkubes.io/assignment-id`, `access.openkubes.io/service-account`). Records live in PostgreSQL (migrations
  022, 024 and 036) and every change is audited in `ok_console.access_assignment_audit`; a removal request (1.4.0) is
  audited in `ok_console.access_assignment_revocation_audit`, so that the replayed 024 action list keeps holding.
- **All namespaces** is reconciled every 15 s with the native reconcile: new namespaces get a RoleBinding, deleted or
  newly protected namespaces lose it, and Editor is skipped (listed as *Skipped* with the reason) where the namespace
  does not enforce Pod Security `restricted` or its `default` ServiceAccount holds RBAC grants.
- **Protected namespaces** are never assignment targets (400 `PROTECTED_NAMESPACE`): default `kube-system`,
  `kube-public`, `kube-node-lease`, `openkubes-*`, `argocd`, `flux-system`, `crossplane-system`, `cert-manager`.
  `OK_CONSOLE_PROTECTED_NAMESPACES` (comma-separated; `*` suffix for a prefix) replaces the list and
  `OK_CONSOLE_NAMESPACE` adds the Console's own namespace. Render the access setup with the same list. The list never
  limits what a Super Admin sees.
- **Remove access** deletes the record's RoleBindings and, with no access left on the cluster, the ServiceAccount (its
  kubeconfigs stop working). **Revoke kubeconfigs** only invalidates downloaded kubeconfigs; access stays.
- **Full administration for Super Admins** is the cluster owner's explicit switch: `OKDEV_SUPERADMIN_CLUSTER_ADMIN=true`
  makes okdev apply `ClusterRoleBinding openkubes-super-admin` (`cluster-admin` → `openkubes-access/ok-super-admin`)
  with the kind admin kubeconfig and add `nativeIssuer.superAdmin` to the profile; every enabled Super Admin then
  downloads a full-administration native kubeconfig (audited per user and grant). Without the flag okdev deletes that
  binding and ServiceAccount, and a Super Admin assigns themselves Editor like anyone else. The Console writer can
  never create this binding.
- `configure_native` writes one-hour issuer and writer seeds (`native-issuer.token`, `native-writer.token`, mode 0600)
  and the profile `nativeIssuer.writer { serviceAccount, seedFile }`. Both identities renew their own tokens;
  `make dev-restart` reseeds them.
- The file mapping wins: an identity already mapped on the cluster in the profile (`OKDEV_NATIVE_DEVELOPER`) is refused
  with `FILE_OWNED` (409); assign other users.
- **Native kubeconfig availability**: the cluster page answers *Not provisioned* only when the user has no access;
  while the issuer starts or the cluster's observation is not current it shows *Temporarily unavailable* with the
  reason and checks again every 30 s, after a failed download and after **Revoke kubeconfigs**.
- **Acceptance on a cluster**: `scripts/dev/access-acceptance.sh` runs kubectl checks with downloaded kubeconfigs
  (Editor, Viewer, Editor negatives, Super Admin with and without the owner switch) and cleans up what it creates.

### What lightweight mode enforces

- Exceptional local access is `bootstrap` only until `ok_identity.state.initialized` is true, then `disabled`.
  For an attended recovery, run `OKDEV_RECOVERY=true make dev-restart`, follow the recovery
  steps in the OK-214 document, then `make dev-restart` again.
- The BFF connects as `okdev_runtime`: a non-superuser login with the least-privilege
  grants from the OK-214 document, plus enrollment and gateway credential access and
  `INSERT` only on the audit tables. Identity tables are owned by a separate `NOLOGIN` role.
- The BFF is started with a clean environment from a generated env file. That file
  contains only file paths. Keys, the pepper, the Bootstrap verifier and database
  passwords are generated locally into mode-0600 files in the state directory.
- PostgreSQL is published on `127.0.0.1` only and uses the documented
  disposable-loopback database exception. Never point this environment at a shared database.

## Parallel worktrees

Every resource is derived from `OKDEV_NAME`, which defaults to the worktree directory
name. Ports must be distinct. Put overrides in `.okdev.env` at the worktree root (gitignored).
Variables exported in the shell take precedence.

```sh
# .okdev.env
OKDEV_NAME=feature-x
OKDEV_PG_PORT=55433
OKDEV_BFF_PORT=8887
OKDEV_OUTBOUND_PORT=8889
OKDEV_GATEWAY_PORT=8890
OKDEV_PRODUCER_PORT=8891
OKDEV_MGMT_CLUSTER=feature-x-mgmt
OKDEV_WORKLOAD_CLUSTER=feature-x-workload
```

| Variable | Default |
| --- | --- |
| `OKDEV_NAME` | worktree directory name (lowercase, 1–20 characters) |
| `OKDEV_PG_PORT` / `OKDEV_BFF_PORT` | `55432` / `8787` |
| `OKDEV_STATE_DIR` | `${XDG_STATE_HOME:-~/.local/state}/ok-console-dev/$OKDEV_NAME` (outside the repository) |
| `OKDEV_PG_CONTAINER` / `OKDEV_PG_VOLUME` | `okdev-$OKDEV_NAME-pg` / `okdev-$OKDEV_NAME-pgdata` |
| `OKDEV_KIND_PREFIX` | `okdev-$OKDEV_NAME` (a random suffix is always appended) |
| `OKDEV_BOOTSTRAP_USER` | `boot-operator` |
| `OKDEV_ENVIRONMENT_ID` / `OKDEV_TENANT_ID` | `community-preview` / `platform` |
| `OKDEV_MGMT_CLUSTER` / `OKDEV_WORKLOAD_CLUSTER` | `ok-local-mgmt` / `ok-local-workload` |
| `OKDEV_OUTBOUND_PORT` / `OKDEV_GATEWAY_PORT` / `OKDEV_PRODUCER_PORT` | `8789` / `8790` / `8791` |
| `OKDEV_GATEWAY_OPERATOR` | the only enabled Super Admin |
| `OKDEV_CLUSTERS` | `kind`; `none` runs without clusters on recorded fixture observations |

A second worktree environment needs its own cluster names and ports, for example
`OKDEV_MGMT_CLUSTER=feature-x-mgmt`. okdev refuses to adopt a kind cluster it did not create.

A second environment that only needs accounts, sessions and the UI (for example a disposable
QA instance) can skip clusters entirely with `OKDEV_CLUSTERS=none`. It gets its own PostgreSQL,
state and Local accounts, shows the recorded fixture observations, and creates or changes no kind
cluster. Get Kubeconfig and Register need `kind`.

A taken port is reported before anything is created.

## Reset

`make dev-reset` deletes this environment's PostgreSQL container, volume, kind clusters,
certificates, keys and accounts. It requires the environment name as confirmation:

```sh
OKDEV_CONFIRM_RESET=feature-x make dev-reset
```

Reset only removes a container or volume labelled `io.openkubes.okdev=<name>`, kind
clusters whose `kube-system` UID this environment recorded when it created them, and a
state directory that contains this environment's marker file. It never touches other
kind clusters, other worktrees' environments or anything it did not create.

## Kind mode: Get Kubeconfig qualification

```sh
OKDEV_PRODUCER_DIR=/path/to/openkubes/platform/console/observed-state-producer make dev-kind
```

This delegates to the existing runners in `scripts/ok258-lab/`:

- `OKDEV_KIND_RUNNER=kubernetes` (default) builds `ok-console:okdev-$OKDEV_NAME` with
  `bff`/`local-oidc` and runs `kubernetes.py`. The runner qualifies the in-cluster Console and
  delegated worker ([OK-258 Kubernetes DEV](ok258-kubernetes-dev.md)).
- `OKDEV_KIND_RUNNER=gateway` runs `run.py`. It qualifies the host-process Console and
  Local gateway ([Local access gateway](ok258-local-access-gateway.md)).

Both create a brand-new kind cluster named `$OKDEV_KIND_PREFIX-<random>` and their own
PostgreSQL. They enforce a 10-minute deadline, then remove everything they created and
fail if the Docker/kind baseline differs afterwards. Evidence is written to
`$OKDEV_EVIDENCE_DIR/<name>-<runner>-<UTC timestamp>`. The default is
`~/Engineering-Evidence/openkubes/ok-console-dev`, and the runners require
a location under `~/Engineering-Evidence`.

The baseline check covers all Docker containers and kind clusters on the machine.
Avoid starting, stopping or resetting other environments while a Kind run is in progress.
A running lightweight environment that stays up throughout is fine.
Kind mode is independent of lightweight mode and does not use its database or accounts.
