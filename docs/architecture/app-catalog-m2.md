# App Catalog M2: Git-backed lifecycle for namespace-scoped apps

**Status:** G2 remediation round 2 for independent re-review (2026-12-27). The G2 re-review kept WP01 at NO-GO with four
High findings (token lifetime and identity, manifest normalization, external modification, restart recovery) and the S11
correction; this revision answers them (matrix: [console-v1.2.4-g2-remediation.md](console-v1.2.4-g2-remediation.md)).
Architecture only; nothing implemented; implementation needs a separate founder GO. Founder decisions: D3 Helm
**v4.3.3**, D4 the user's own ServiceAccount, D5 no Editor privilege expansion, **D8 restricted chart contract (§7.2)
accepted**, **D9 Kubernetes 1.34–1.37 targets (§5) accepted**.
**Needs:** the [ADR-046 amendment](https://github.com/openkubes/openkubes/blob/adr/046-amendment-app-catalog-m2/architecture/decisions/ADR-Platform-046-amendment-app-catalog-lifecycle.md)
(openkubes#648). **Builds on:** [App Catalog and Git Connector](app-catalog-git-connector.md) (M1, released in v0.1.4).

## 1. Goal and scope

An Editor installs, previews, upgrades and uninstalls a namespace-scoped Helm application from a registered Git source,
into one selected namespace where Kubernetes already lets them write, with their own short-lived credential. The Console
writes exactly the object set the user confirmed, only in that namespace, only to a release it created and still
observes as unchanged, and records every step durably.

**In scope:** install, preflight, preview, upgrade with diff and confirmation, controlled uninstall, status, history,
audit, explicit re-check after interruption. Repository-owned charts and exactly versioned external charts (HTTPS
repository or OCI), anonymous only. Git-defined environments.

**Out of scope (v1.2.4):** cluster-wide apps, CRDs, installing Argo CD, continuous sync, drift correction, controllers,
multi-cluster rollouts, OKAI, values editors, charts outside the restricted contract (§7.2), private chart registries,
Git tag signature verification, automatic recovery that reads clusters without the user's credential, and the Editor
PVC policy question (Jira OK-273).

## 2. Reuse

| Capability | Where | Use in M2 |
|---|---|---|
| Git Connector | `bff/gitConnector/connector.mjs` | Resolve a listed ref to a commit, read the app's files from that commit. Partial reuse: M2 refuses an app whose tree has skipped entries (symlinks, submodules, unsupported modes) or paths outside the app directory, and binds the canonical tree (§4) |
| Contract and discovery | `bff/appCatalog/contract.mjs`, `discovery.mjs`, `contracts/catalog/v0alpha1/` | Unchanged contract. Metadata validation does not authenticate a publisher (§13) |
| Sources and sealed Git credentials | `sourcesStore.mjs` (029) | Unchanged |
| Native issuer | `bff/nativeAccess/` (`console-issuer`, role `credential-issuer` in `bff/accessAssignments/accessSetup.mjs`) | Creates and deletes the anchor Secret and performs the TokenRequest, as for kubeconfig issuance today; nothing else. A **separate** per-operation function, not the issuer renewal or kubeconfig path (§6) |
| Native anchor reconciler | `bff/nativeAccess/service.mjs` `reconcileCluster` | Deletes leftover anchors by UID precondition; an unknown UID stays cleanup-required and is never deleted by name |
| Presets and admission policies | `bff/accessAssignments/accessSetup.mjs` | Unchanged (D5) |
| Protected namespaces | `protectedNamespaces.mjs` | Never targets |
| R1 decisions | `bff/security/kubernetesDecisions.mjs`, `assignments.mjs` `RESOURCES` | History reads scoped to an explicit resource (§10) |
| Resource inventory | `bff/resourceInventory.mjs` | Workload status by recorded identity (§10) |
| PostgreSQL, audit pattern, runtime roles | `bff/security/postgres/`, `files/runtime-roles.sql` | Migration 032 (§10) |
| Add-on gating | `OK_CONSOLE_ADDONS` | Lifecycle only with `app-catalog` enabled; default off |

**Not used:** the shared Super Admin ServiceAccount, the Console writer, the Access Gateway, the Producer and observer.
The issuer is never used to read releases or app objects. **New runtime component:** the Helm v4.3.3 CLI in the Console
image. No new service, controller, sidecar or database.

## 3. Identity

- **App revision:** source id, app name, commit SHA, canonical app tree SHA, chart name, version and digest.
- **Deployment identity:** tenant, cluster UID, namespace, release name (from `spec.install.releaseName`).
- **Deployment record:** Console row, UUID, owner `console`; unique on the deployment identity while not `Uninstalled`.
- **Execution identity (D4):** the user's own **personal Developer mapping** on that cluster (§6). Never the shared Super
  Admin ServiceAccount, the writer or the issuer.
- **Object identity:** API group, kind, namespace (the target when omitted), name. Duplicates in one rendering are
  refused. Live objects additionally carry their UID.
- **Operation ID:** UUID, the correlation key in every Console event (§10–§12).

## 4. Immutable inputs from Git

1. The user picks a listed tag or branch (M1 rule). Preflight resolves it once to a commit; the plan binds that commit.
   A tag that moves later does not change a plan (pinned commit). That is distinct from a stale plan (§8).
2. **Canonical tree:** every file of the app directory at that commit, with no skipped entry and no path escaping the app
   directory (values and environment files included). The plan binds the Git tree SHA of the app directory.
3. **Values:** `spec.values` in order, then the selected environment's files in order. Each path and sha256 is bound. No
   `--set`, no UI values, no reuse of values from an earlier release.
4. **Local chart:** from the same tree. Subcharts only if vendored under `charts/`; a `Chart.lock` or dependency that is
   not vendored is refused. No dependency is ever fetched.
5. **External chart (credential-free, §5 phase A):** the BFF itself fetches, with its bounded HTTPS client (no redirect
   to another host, download cap 10 MiB, anonymous only):
   - HTTPS repository: the repository index, then the archive for the exact version, verified against
     `spec.chart.external.digest`;
   - OCI: the manifest by digest (bytes verified) and the chart layer by its digest (bytes verified).

   The host must be the contract's host and listed in `networkPolicy.extraEgress`.
6. **Archive extraction:** regular files and directories only; no absolute paths, `..`, links or devices; at most 1,000
   entries and 20 MiB expanded. Violations stop before rendering.
7. **Sample images** in the reference catalog are pinned by digest.
8. **Precondition (not provable by the Console):** Git inputs contain no plaintext secrets (ADR-Platform-011). The object
   kind does not prove this: ConfigMaps can carry anything. The Console never stores values and keeps them out of audit;
   the preview shows only Git-derived content to users who could read the source anyway (§13).

## 5. Helm execution

**Engine (D3):** Helm **v4.3.3**, pinned by version and per-architecture archive SHA256, verified in the Dockerfile build
stage, copied into the distroless image:

| Archive | SHA256 |
|---|---|
| `helm-v4.3.3-linux-amd64.tar.gz` | `6cdf79e68da335e67f615c89c9ff090ff4733dbfef5ee8fd5f93ffbdd7460656` |
| `helm-v4.3.3-linux-arm64.tar.gz` | `4df87b2eb63600185b960efb3eb16524e4cc50a0165555943639fae4ca462637` |

Support status is reassessed before release. Workstation Helm versions are unrelated.

**Two phases, one process each, no shell (`execFile`), bounded output, memory-backed per-operation directory:**

- **Phase A, credential-free rendering.** No Kubernetes credential in the environment (`KUBECONFIG=/dev/null`, no
  `HELM_KUBE*`), `HELM_*_HOME` in the operation directory, no plugins:
  `helm template <release> <chart> --namespace <target> -f … --kube-version <v> --api-versions <list>`. The only cluster
  inputs are the server version and API groups, read beforehand with the user's token and bound into the plan. Phase A
  also renders the generated confirmed chart to verify it (§8).
- **Phase B, execution with the user's token.** `HELM_KUBEAPISERVER`, `HELM_KUBECAFILE`, `HELM_KUBETOKEN` (never an
  argument), `HELM_NAMESPACE`. It installs only the **confirmed chart** (§8), never the original chart. Every mutating
  command disables hooks explicitly:
  - install: `helm install <release> <confirmed-chart> --no-hooks --server-side=true --wait=legacy
    --rollback-on-failure --timeout 3m --labels catalog.openkubes.io/deployment=<id>`;
  - upgrade: `helm upgrade` with the same flags. The rollback Helm performs on failure inherits the upgrade's hook
    setting; no hook exists in any Console-made release anyway (§7.2);
  - uninstall: `helm uninstall <release> --no-hooks --wait=legacy --cascade=foreground --timeout 3m`, then absence of
    every object is verified (§12).

  Conflicts are never forced, objects are never replaced, ownership is never taken over.
- **Bounded execution:** `--timeout 3m` applies per Helm wait (the operation, and the rollback if one runs). The BFF
  kills the Helm process at a **hard deadline** of 390 s after start (210 s for uninstall). Post-verification reads with
  the same token take at most 30 s. A Helm process killed at the deadline leaves whatever Helm left; the record becomes
  `NeedsAttention` (§12).
- **Token budget:** the token must have at least **450 s** remaining when Helm starts (hard deadline + verification +
  30 s margin), otherwise the operation is refused before any app write (§6). Anchor cleanup uses the issuer, not the
  user's token, and is not part of this budget.
- **Concurrency:** one Helm process at a time process-wide, bounded queue, `503 CATALOG_BUSY`; one replica (as for native
  access).
- **Supported targets (D9, accepted):** Helm v4.3.3 uses client-go 0.37; by the Helm skew policy M2 supports Kubernetes
  **1.34–1.37**, qualified on explicit targets. Preflight refuses other server versions. The Console chart's own floor
  (`kubeVersion >=1.27`) is unchanged and unrelated.

## 6. Personal identity and token

**Two identities, strictly separated:**

| Identity | Used for | Never used for |
|---|---|---|
| Native issuer (`console-issuer`, existing role `credential-issuer` in `openkubes-access`) | Create the anchor Secret, TokenRequest for the pinned ServiceAccount, delete the anchor by UID | Reading releases or app objects, dry runs, Helm |
| The user's personal token | Server version and API groups, release and object reads, dry runs, Helm phase B, post-verification, re-check | Anchor operations (it cannot exist before its anchor) |

**Resolver (Developer-only):**
1. The signed-in user's Console identity (local or OIDC subject), tenant and environment.
2. Exactly one **personal** mapping on the target: the Console assignment ServiceAccount for that identity and cluster, or
   a file mapping for that subject. The shared Super Admin mapping is skipped even where the owner enabled it (unlike
   kubeconfig issuance, which prefers it, `bff/nativeAccess/service.mjs` `mappingFor`). Both a Console and a file mapping
   → refused (ambiguous). None → refused (fail closed). A Super Admin deploys through their own Editor assignment.
3. Pinned into the plan: actor, tenant, environment, cluster UID, enrollment (registration fence), ServiceAccount name
   and **UID**.
4. **Re-checked at confirmation** before any app write: session valid, CSRF, kubeconfig eligibility, current assignment,
   registration fence unchanged, ServiceAccount UID unchanged (verified from the issued token's ServiceAccount UID claim).

**Per-operation token (separate from issuer renewal and kubeconfig issuance):**
1. **Journal first:** the start event (§11), including the anchor name, is committed.
2. The issuer creates the anchor Secret. Its UID is committed (`anchor_created`) before any token is requested. A lost
   create result leaves `cleanup_required` with an unknown UID: never deleted by name, administrator cleanup of the
   journaled name, as for kubeconfig anchors today.
3. The issuer requests a token for the pinned ServiceAccount, bound to the anchor (name and UID), API audience,
   `expirationSeconds: 600`.
4. **Verify the issued token** before use: claims as for kubeconfigs (issuer, audience, ServiceAccount name and UID,
   bound object name and UID); **actual lifetime `exp − iat` ≤ 600 s and > 0**; `status.expirationTimestamp` equal to
   `exp` (± 5 s); remaining lifetime ≥ the step's budget (450 s before Helm starts; the remaining read steps of a
   preflight or re-check otherwise). Any failure: the token is discarded unused, the anchor is deleted and the request is
   refused (`overlong` or `insufficient-lifetime` recorded). Requested and actual lifetime are recorded.
5. The token's `jti` (not secret) is recorded for correlation.
6. **On every exit** (success, failure, timeout, refusal, abort) the token is dropped from memory and the issuer deletes
   the anchor with a UID precondition, then confirms absence (`anchor_deleted`, `anchor_absent`). Failures leave
   `cleanup_required`; the existing reconciler retries by UID, also after restart.
7. **Anchor absence is not token rejection.** Kubernetes can keep accepting a bound token for a short window while its
   object is pending deletion; validation is not synchronous with the delete. The Console never records "revoked" or
   "rejected"; the residual window is bounded by the token's verified expiry (≤ 600 s). Qualification measures actual
   rejection (S24).

The token lives only in BFF memory and the phase B process environment: never logged, stored, returned or passed as an
argument. Preflight and re-check mint their own tokens the same way; their anchor writes are the only writes they make.

## 7. Namespace scope, resources and the chart contract

### 7.1 Scope check on the rendering (Console, before any write)

Kubernetes lets a user write wherever they hold Editor. If they hold Editor in two namespaces, RBAC cannot enforce the
selected one. The Console therefore constrains **every write and deletion** by construction: Helm only ever receives the
confirmed chart (§8), and its object set must pass these checks:

- every object's API group and resource (resolved through discovery, not the kind name alone) is in the allowlist derived
  from `EDITOR_RULES`: `pods`, `services`, `configmaps`, `apps/{deployments,replicasets,statefulsets,daemonsets}`,
  `batch/{jobs,cronjobs}`, `autoscaling/horizontalpodautoscalers`;
- no namespace, or exactly the target namespace; never a protected namespace;
- **Pod templates** (Pods and every workload template): no `volumeClaimTemplates` (StatefulSet) and no generic ephemeral
  volume (`volumes[].ephemeral`), so no claim can be created indirectly. Other fields are left to Kubernetes admission;
  preflight reports admission results but does not promise them;
- deletions: only objects of the previous confirmed release, verified unchanged (§9).

The Editor rules are unchanged (D5). Kubernetes RBAC and admission stay the authority for every write; the Console check
is an additional constraint, not a replacement.

### 7.2 Restricted chart contract (D8, accepted)

M2 supports only charts whose rendering:

| Rule | Reason |
|---|---|
| contains **no Secret objects** | Secrets are referenced by name and created out of band. Previews, diffs, plans and audit never carry Secret objects |
| contains **no hooks** except `test`, which are removed and never run; every mutating Helm command runs with `--no-hooks` | No hook ordering or deletion races; what is confirmed is what is applied |
| uses no `lookup` (templates containing it are refused) | Rendering is credential-free; no cluster data enters the preview |
| has no undeclared dependencies | §4 |
| creates no claims (§7.1) | No indirect PVCs without RBAC change |
| stays within the Editor allowlist and the target namespace | §7.1 |

Two checks implement D8's intent without widening it (listed for founder visibility in the matrix):
- objects carrying `helm.sh/resource-policy` (for example `keep`) are refused: Helm would skip deleting them, leaving
  retained objects outside the record;
- a chart or vendored subchart with a `crds/` directory is refused: Helm installs those outside the templates, and CRDs
  are out of scope.

### 7.3 Unsupported chart requirements (documented, D5)

| Requirement | Why refused |
|---|---|
| ServiceAccounts, Roles, RoleBindings, ClusterRoles, ClusterRoleBindings | No RBAC or ServiceAccount writes for Developers |
| Ingresses | Read-only for Editor (ingress annotations configure cluster-wide controllers, OK-269) |
| PersistentVolumeClaims, StatefulSet `volumeClaimTemplates`, generic ephemeral volumes | Read-only for Editor; indirect claims refused by the scope check |
| NetworkPolicies, PodDisruptionBudgets, LimitRanges, ResourceQuotas | Read-only for Editor |
| Secret objects, hooks other than `test`, `lookup`, undeclared dependencies, resource-policy annotations, `crds/` | Restricted contract (§7.2) |
| CRDs, Namespaces, any cluster-scoped object | Cluster scope out of v1.2.4 |
| Objects for another namespace | Namespace isolation |
| Pods that are not Pod Security `restricted`, use a non-default and non-approved ServiceAccount, project other tokens, Services with `externalIPs` | Existing admission policies |
| Private chart registries, chart signature schemes | Anonymous, digest-pinned sources only |

An upstream chart needing any of these is a negative case in qualification, not a reason to widen Editor.

## 8. Rendering, normalization and confirmation

### 8.1 Rendering semantics

The original chart is rendered **once** in phase A with `helm template`, which always uses install semantics
(`.Release.IsInstall` true, `.Release.Revision` 1), for installs and upgrades alike. Values come only from Git (§4); the
previous release's values and revision are not replayed. Non-deterministic template functions (random strings, time,
generated certificates) are evaluated once and frozen. The preview shows exactly this rendering, and exactly this is
applied, so a chart that depends on upgrade context shows that in the preview.

### 8.2 Normalized object set

Helm sorts documents by kind and adds `# Source:` comments, so raw bytes are never compared with `helm get manifest`.
One deterministic function is used everywhere:

1. parse the manifest as YAML documents (safe load, no custom tags); drop empty documents; every document must be an
   object with `apiVersion`, `kind` and `metadata.name`;
2. compute the object identity (§3); **refuse duplicate identities**;
3. serialize each object as canonical JSON (RFC 8785);
4. sort by identity; the **object-set digest** is SHA-256 over the sorted canonical objects.

Comments, document order, YAML formatting and Helm's source annotations do not affect it. Rendered output is limited to
256 KiB, so the Helm release record (which stores the chart snapshot and the manifest) stays well below the 1 MiB
Secret limit.

### 8.3 Confirmed chart

A generated chart directory: `Chart.yaml` (the original chart's name, version and appVersion), `manifest.yaml` (the
rendered output) and one template `templates/manifest.yaml` containing `{{ .Files.Get "manifest.yaml" }}`. Template
output is not evaluated again, so literal `{{ }}` text in the rendered content stays literal.

- The **confirmed chart digest** binds the exact bytes of these files (sorted paths and sha256).
- The **confirmed object-set digest** binds the parsed object set (§8.2).
- Before confirmation is offered, phase A renders the confirmed chart and its object-set digest must equal the
  original rendering's; otherwise preflight fails.
- Disclosed consequence: the Helm release stores this snapshot with empty user values. `helm get values` is empty;
  the stored chart is not the original editable chart, and `--reuse-values` from the CLI has no meaning for it.

### 8.4 Preflight (no app writes; anchor writes by the issuer only)

1. Resolve identity (§6) and inputs (§4); read the server version and API groups with the user's token.
2. Phase A rendering; normalized object set; contract and scope checks (§7); confirmed chart built and verified (§8.3).
3. Read the live release with the user's token: latest revision, status, hooks, manifest (object-set digest), history.
4. Ownership and drift checks (§9), including absence of every newly introduced object.
5. Server-side dry run (`dryRun=All`, server-side apply, no force) of each new object with the user's token. This is
   advisory: it reports RBAC and admission results now; it does not promise the result at execution.
6. Build the **private plan**, kept only in BFF memory (one replica), keyed by a random 128-bit ID, expiring after
   10 minutes, **single use**, bound to: actor, tenant, cluster UID, namespace, release, action, source and app, commit
   and tree SHA, chart digest, values digests in order, environment, ServiceAccount UID, confirmed chart digest,
   confirmed object-set digest, observed release state (absent, or revision + status + object-set digest) and the live
   object identities and UIDs.
7. Record `preflight_completed` or `preflight_rejected` (reason code).

**Preview:** a field-level diff per object (create, change, delete) of rendered content. No Secret objects, lookup
results, NOTES or raw Helm or API errors (errors are mapped to codes). The browser receives only the plan ID and the
safe preview.

### 8.5 Confirmation and the final-write guard

The user sends the plan ID (upgrade and uninstall also need the typed release name). The BFF:
1. takes the plan out of memory (single use) and checks expiry and actor;
2. claims the deployment and commits the start event with the expected pending state (§11);
3. re-checks identity (§6) with a fresh token;
4. re-reads release and objects and repeats the ownership, drift and absence checks (§9); any difference → **abort**:
   `409 CATALOG_PLAN_STALE`, outcome `aborted`, no Helm process, no app writes, claim released;
5. **final-write guard:** recomputes the confirmed chart digest from the bytes on disk; Helm receives exactly that
   directory; deletions are limited to the verified previous release;
6. runs Helm (§5); from here any failure is an executed failure, never an abort;
7. **verifies afterwards** with the user's token: latest revision equals the expected target revision, status
   `deployed`, `helm get manifest` object-set digest equals the confirmed one, no hooks, retained objects keep their
   recorded UIDs, new objects exist with Helm's ownership annotations; records the new UIDs and each object's Helm field
   manager. Any mismatch → `NeedsAttention`, never adopted.

If the BFF restarts between preview and confirmation, the plan is gone and the user previews again.

## 9. Ownership, drift and external modification

Helm merges labels across upgrades, so labels prove nothing; they are kept only as a hint. The Console starts an
operation only when it observes the release exactly as it recorded it:

- **Install** only if no release of that name exists in the namespace in any state (including uninstalled with history)
  and none of the rendered objects exists. Otherwise `409 CATALOG_RELEASE_EXISTS`.
- **Upgrade and uninstall** only if:
  - the live release's latest revision, status `deployed`, empty hooks and object-set digest equal the record;
  - every recorded object exists with its recorded UID and Helm's ownership annotations for this release;
  - **no drift in managed fields:** a server-side apply dry run (`dryRun=All`, no force) of each recorded object as
    its recorded Helm field manager returns no conflict and no change to the live object apart from server-managed
    metadata and status. A change by any other writer to a field the release sets (also with the same UID, annotations
    and Helm manifest) yields a conflict or a difference;
  - every object the new rendering introduces is **absent**.

  Otherwise `409 CATALOG_RELEASE_FOREIGN` or `409 CATALOG_RELEASE_DRIFTED`, shown as "Changed outside the Console". The
  user resolves it with their own tools.
- **Controllers count as writers:** for example an HPA changing `spec.replicas` that the chart also sets is reported as
  drift. Charts that pair an HPA with a workload must not set its replicas.
- **No adoption** of unmanaged releases, of objects found with another UID, or of GitOps-managed objects.
- **Exclusive operational ownership:** while a Console operation runs, nobody else may change the release or its
  objects. Kubernetes and Helm offer no atomic exclusion of external writers through the CLI, so this is an operating
  rule, not an enforced lock. The Console sets `NeedsAttention` for every conflict or uncertainty it can observe
  (server-side apply conflicts, Helm pending states, post-verification mismatches, UID changes). Changes that leave no
  evidence, such as a write of the same field between the final check and Helm's write, or a replacement immediately
  before Helm deletes an object by name, may go undetected. A stronger guarantee would need a different execution model
  than the Helm CLI and is out of scope.

## 10. State, history and audit

**Migration 032** (reserved; not written at G2):

- `ok_console.catalog_deployments` (mutable current state): deployment identity (tenant, cluster UID, namespace,
  release), source and app, environment, current commit and tree SHA, chart digest, values digests, confirmed chart
  digest, object-set digest, Helm revision, recorded objects (identity, UID, Helm field manager), state (`Installing`,
  `Deployed`, `Upgrading`, `Uninstalling`, `Uninstalled`, `Failed`, `NeedsAttention`), claiming operation ID, timestamps.
- `ok_console.catalog_operation_events` (**INSERT-only**): operation ID, deployment ID, tenant, cluster UID, namespace,
  release, event type (`preflight_started`, `preflight_rejected`, `preflight_completed`, `operation_started`,
  `anchor_created`, `cleanup_required`, `anchor_deleted`, `anchor_absent`, `operation_outcome`, `interrupted`,
  `recheck`), actor (Console identity, ServiceAccount name and UID), action, inputs (commit, tree SHA, chart digest,
  values digests, environment), **expected pending state** (§11), anchor name and UID, token `jti`, requested and actual
  lifetime, Helm revision before and after, observed status and object-set digest, outcome (`succeeded`, `aborted`,
  `failed`, `failed_restored`, `needs_attention`), mapped error code, correlation ID, time.

History is built from start and outcome events; nothing is updated in the event table. Runtime grants: SELECT, INSERT,
UPDATE on deployments; SELECT, INSERT on events. No rendered manifest, values content or token is stored by the Console.
**Helm itself stores release contents (chart snapshot and rendered manifest) in Secrets in the target namespace**; with
the restricted contract they contain no Secret objects (see §4 item 8 for the content precondition).

**Authorized read path:** `GET …/catalog/deployments` and `…/deployments/<id>/history` return sanitized records (display
actor, action, commit, chart, environment, outcome code, revisions, times) only for deployments in the current tenant
where R1 allows `list` on `apps/deployments` in that cluster and namespace for the user (an explicit resource, not
namespace visibility). Rejected preflights are shown to the actor and Super Admins only. Reads never touch the cluster
and never trigger recovery reads.

**Status:** record state plus workloads from the inventory matched by recorded identity and, where the inventory carries
it, UID. A name-only match is shown as "not verified", never as owned. Unknown when inventory is missing, stale or
truncated.

## 11. Claims and the durable start

1. **Claim and start in one transaction:** a conditional update moves the record into a transitional state with this
   operation ID (`… WHERE state IN (allowed) AND claiming_operation IS NULL`), and in the same transaction the
   `operation_started` event is inserted with the **expected pending state**:
   - tenant, cluster UID, namespace, release, action, actor, ServiceAccount name and UID;
   - previous state: revision, object-set digest, recorded objects with UIDs;
   - expected result: target revision (previous + 1; 1 for install; none for uninstall), confirmed chart digest,
     confirmed object-set digest, identities of objects to create, keep and delete;
   - anchor name (its UID follows in `anchor_created` before any token exists).

   A first install inserts the record; the unique index serializes concurrent installs. Losers get
   `409 CATALOG_OPERATION_IN_PROGRESS`.
2. Fresh checks (§8.5) run after the claim; a stale result aborts and releases the claim.
3. Helm's `pending-*` state is a second guard, also against changes from outside the Console.
4. One Helm process at a time (§5).

## 12. Failure, interruption and recovery

- **Abort versus failure:** an abort (stale plan, identity or lifetime refusal before Helm starts) has outcome `aborted`,
  no app writes, and the record returns to its previous state. Once Helm has started, every non-success is an executed
  failure with observed state.
- **Failure:** after a Helm error or timeout the BFF re-reads, with the same user token while it is within budget, the
  release history, status and object-set digest, and the objects. Helm's rollback on failure creates a **new revision**
  with the previous content (from deployed 2: failed 3, rollback 4). The record moves to the rollback revision only if
  that revision's object-set digest equals the previous confirmed digest and retained UIDs are unchanged (outcome
  `failed_restored`); otherwise `NeedsAttention`. Rollback or uninstall success is never assumed.
- **Lost response:** the outcome event and record carry the result; the UI re-reads history.
- **Interrupted operation** (restart, hard-deadline kill, DB failure before the outcome, token budget exhausted before
  verification): the plan and token are gone, and the BFF borrows no other identity. A transitional record whose
  operation is not running in this process is set to `NeedsAttention` with an `interrupted` event, **from database
  facts only**: on start, and when it is read or claimed. Anchors are still cleaned up by the issuer reconciler (anchor
  operations only).
- **Explicit re-check (personal, read-only):** `POST …/deployments/<id>/recheck` with CSRF by a user whose personal
  mapping (§6) is valid in that namespace. With a fresh personal token the BFF reads the release and objects, compares
  them with the durable expected pending state and sets:
  - `Deployed` at the target revision: latest revision equals it, status `deployed`, object-set digest equals the
    confirmed one, retained UIDs unchanged, new objects present with Helm ownership (their UIDs recorded);
  - `Deployed` at the previous or a rollback revision: object-set digest equals the previous confirmed one and recorded
    UIDs unchanged (outcome `failed_restored` or no change);
  - `Uninstalled`: after an uninstall, release and every recorded object absent;
  - otherwise it stays `NeedsAttention` with what was observed (for example a `pending-*` release, which the user
    resolves with their own tools).

  The re-check never writes app objects and is recorded as a `recheck` event with its actor.
- **Uninstall:** only verifiably owned, undrifted releases (§9), typed name, `--no-hooks --wait=legacy
  --cascade=foreground`, then absence of every recorded object is verified by identity. Objects still present, or
  present with another UID, are listed and the record becomes `NeedsAttention`.

## 13. Secrets and trust

- Git credentials: unchanged (sealed, write-only, origin-bound).
- User tokens: §6.
- **Secret-bearing inputs are excluded from the supported workflow** (§7.2); Git inputs must not contain plaintext
  secrets (§4 item 8), which the Console cannot prove.
- Preview, diff, plan, logs and audit contain no Secret objects; values are kept out of the audit; Helm and API errors
  are mapped to codes; output is bounded.
- **Publisher trust:** a source exists only if a Super Admin registered it; deployments pin a commit. M1 metadata
  validation does not authenticate a publisher, and Git tag signatures are not verified in v1.2.4 (disclosed limit).

## 14. Compatibility with v0.1.5

- `app-catalog` stays disabled by default; disabled, nothing changes; enabled without a personal Editor mapping, the
  catalog is read-only like M1.
- Migration 032 is additive and idempotent and does not depend on 031 (WP02).
- The image gains Helm v4.3.3; the chart gains a memory-backed emptyDir with a size limit. No new required values, no
  new Kubernetes permissions.
- **G5 (mandatory):** fresh zero-values install and the direct standard `helm upgrade` from published v0.1.5 to the
  v1.2.4 candidate (release plan §5).
- Downgrade to v0.1.5: the new tables stay unused; releases installed by v1.2.4 remain ordinary Helm releases.

## 15. Implementation plan (after founder GO)

| Step | Content | Tests |
|---|---|---|
| 1 | Helm v4.3.3 in the image (checksums), phase A/B runner, hard deadlines | Env contents, no credential in phase A, no token in args, `--no-hooks` on every mutating command, deadline kill, cleanup |
| 2 | Personal resolver; per-operation token (issuer anchor and TokenRequest, journal, lifetime verification, UID cleanup, reconciler) | Super Admin skipped, ambiguous and missing mappings, SA UID change, overlong and insufficient lifetime (fake API server), unknown anchor UID, cleanup on every exit |
| 3 | Inputs: canonical tree, values order, bounded external fetch (HTTPS, OCI), archive extraction bounds | Skipped entries, path escape, digest mismatch, redirect, size and entry caps, undeclared dependency |
| 4 | Rendering, normalization, contract and scope checks, confirmed chart and its verification, private plan, final-write guard, post-verification | Multi-document output, duplicate identities, literal template text, comments and order ignored, allowlist by group/resource, foreign namespace, claim templates, ephemeral volumes, Secrets, hooks, lookup, resource policy, `crds/` |
| 5 | Ownership and drift checks (server-side apply dry run), absence of new objects | Same-UID field drift, controller drift, pre-existing new object, UID change |
| 6 | Migration 032, stores, grants, claim-with-start transaction, events, authorized read path, interruption and re-check | PG integration; migration lists; R1 resource scoping; DB-only interruption; re-check outcomes |
| 7 | HTTP endpoints and error mapping | Fake Helm and fake API server |
| 8 | UI: install drawer, safe preview, Deployments, history, upgrade diff, uninstall confirmation, re-check; Preview label | Component and e2e |
| 9 | Local HTTPS Git fixture with positive and negative apps; kind qualification (§16) | Evidence |

One PR in its own worktree, standalone from migration 030.

## 16. Qualification (G3, disposable kind, okguard lease)

**Setup:** candidate with `app-catalog` enabled; kind targets on explicit versions within 1.34–1.37; access setup;
namespaces `team-a`, `team-b`, `team-c`, all Pod Security `restricted`; users `editor` (Editor in `team-a` and
`team-c`), `editor2` (Editor in `team-a`), `viewer` (Viewer in `team-a`), `admin` (Super Admin with the owner-enabled
Super Admin binding and no personal Editor assignment); `team-c` holds a CLI-installed release `podinfo` and a
GitOps-labelled release. A local HTTPS Git fixture serves: podinfo `v1` (Deployment + Service + ConfigMap with ordinary
config data and literal `{{ }}` text, image by digest, environments dev 1 / prod 2), `v2` (new image digest, one new
ConfigMap), negatives (Secret object, hook, `lookup`, ServiceAccount, ClusterRole, object for `team-c`, StatefulSet with
claim template, generic ephemeral volume, undeclared dependency, symlink, duplicate identity, `helm.sh/resource-policy:
keep`, `crds/` directory, archive with path escape, oversized archive), an upstream chart needing extra permissions, an
external HTTPS chart and an external OCI chart (both Editor-compatible).

"No app writes" below means no write to app objects; anchor create and delete by the issuer are expected and checked.

| # | Step | Expected |
|---|---|---|
| S1 | `editor` preflights v1/dev and v1/prod into `team-a` | Safe previews; plans bound; no app writes; anchors created and deleted by the issuer and observed absent |
| S2 | Confirm v1/dev | Revision 1; record `Deployed` at the v1 commit; object-set digest of `helm get manifest` equals the confirmed one (multi-document, literal text intact); `helm get values` empty; UIDs and field managers recorded |
| S3 | `viewer` preflights into `team-a` | Refused (possibly already at the release Secret read); no app writes |
| S4 | `editor` preflights into `team-b` | Refused by Kubernetes; no app writes |
| S5 | `admin` preflights anywhere | Refused: no personal mapping; the shared Super Admin account is never used |
| S6 | Each negative app | Refused by the Console before any app write, with the reason |
| S7 | RBAC negatives with the Console check disabled in a test build | Kubernetes refuses ServiceAccount and ClusterRole writes and the other kinds the Editor preset lacks (only those) |
| S8 | Upgrade to v2/prod with diff, confirm | Revision 2 at the v2 commit; retained UIDs unchanged; new ConfigMap recorded; post-verification passes |
| S9 | Tag moves after preview | Confirmation still applies the pinned commit |
| S10 | Stale plan: expiry; release changed between preview and confirm; replayed plan ID; assignment revoked between preview and confirm | Outcome `aborted` (or refusal before claim); no Helm process; no app writes; record unchanged |
| S11 | From deployed revision 2, upgrade to an unpullable image | Revision 3 `failed`, rollback revision 4 `deployed` with revision 2 content (observed history 2 superseded, 3 failed, 4 deployed); live image digest is v2's; record at revision 4 after object-set digest comparison; outcome `failed_restored` |
| S12 | Rollback failure (separate fixture that blocks rollback) | Observed state recorded; `NeedsAttention`; nothing assumed |
| S13 | Timeout: readiness never reached within 3 min; hard-deadline kill (fault injection) | Timeout: Helm rollback observed as in S11. Kill: `NeedsAttention`; anchors cleaned |
| S14 | Two concurrent upgrades; concurrent installs | One proceeds; others `409 CATALOG_OPERATION_IN_PROGRESS` |
| S15 | Install into `team-c` over the CLI release and over the GitOps release | `409 CATALOG_RELEASE_EXISTS`; both untouched |
| S16 | On a separate owned release: CLI upgrade; object deleted and recreated (new UID); release deleted and recreated | `409 CATALOG_RELEASE_FOREIGN` in each case; no adoption |
| S17 | Same-UID drift: `kubectl patch` of a field the release sets (image, ConfigMap value); controller drift (HPA on replicas) | `409 CATALOG_RELEASE_DRIFTED` for upgrade and uninstall |
| S18 | An object the v2 rendering introduces already exists | Refused at preflight and at confirmation re-check |
| S19 | Restart the Console during an upgrade, before and after Helm starts | `NeedsAttention` with `interrupted`, without any cluster read; `editor2` re-check resolves to the observed state; `viewer` and `admin` cannot re-check |
| S20 | DB unavailable during the outcome write | Next read shows `NeedsAttention`; re-check resolves; history shows start, interruption and re-check |
| S21 | Clean owned fixture: uninstall with typed name | Objects absent by identity (verified); record `Uninstalled`; history kept |
| S22 | Uninstall where a test admission policy denies deleting one object | Uninstall fails; remaining object listed; `NeedsAttention` |
| S23 | External HTTPS and OCI charts, each separately | Digest verified; wrong digest, redirect to another host or oversize stops before rendering |
| S24 | Token hygiene | Requested 600 s and actual ≤ 600 s recorded; overlong and insufficient-lifetime refusal (fake API server); anchors created and deleted only by the issuer; after `anchor_absent`, time until the token is actually rejected measured and within expiry; failed cleanup leaves `cleanup_required` and the reconciler deletes by UID; an unknown UID is never deleted by name; no token in logs, arguments, database or browser |
| S25 | Attribution | Console events carry the operation ID; the target's audit log shows the user's ServiceAccount; where the API server records the credential ID it matches the recorded `jti`, otherwise correlation is by ServiceAccount and time window |
| S26 | History authorization | `viewer` sees `team-a` history; a user without `list deployments` there does not; rejected preflights visible to actor and Super Admins only |
| S27 | Logs, preview and audit review | No Secret objects, lookup data, NOTES or raw errors; ConfigMap values appear in the preview only, never in audit or logs |

## 17. Acceptance criteria

**Functional**
- F1 Install, upgrade and uninstall work end to end from Git, including both environments and external HTTPS and OCI
  charts (S1, S2, S8, S21, S23).
- F2 Every operation is pinned to commit, tree, chart digest and values digests, and confirmed by chart and object-set
  digest; shown and recorded.
- F3 Safe field-level preview and diff; no Secret objects, lookup data, NOTES or raw errors.
- F4 No values input in UI or API.
- F5 Status by recorded identity and UID; name-only matches not shown as owned; Unknown when inventory is not current.
- F6 Failed operations record observed state; rollback is recognised as a new revision (S11–S13).
- F7 With `app-catalog` disabled, v1.2.4 behaves like v0.1.5; enabled without a personal mapping, like M1.

**Security**
- S-1 Only the personal Developer mapping is used for target actions; the shared Super Admin account never; the issuer
  only for anchors and TokenRequest (S5, S24, code review).
- S-2 Viewers and unassigned namespaces are refused by Kubernetes (S3, S4).
- S-3 Every write and deletion stays within the confirmed object set and the target namespace (S6, S8, final-write guard
  and post-verification). Kubernetes RBAC negatives are tested only for what the Editor preset lacks (S7).
- S-4 Confirmation is single-use, expiring and bound; stale, replayed or re-scoped confirmations abort without app
  writes (S10).
- S-5 The Console does not start an operation on a release it observes as unmanaged, foreign, replaced or drifted, or
  over a pre-existing new object (S15–S18); unobservable concurrent changes are a documented limit.
- S-6 Tokens: explicit 600 s request, actual ≤ 600 s verified, remaining-time budget enforced, anchors handled by the
  issuer and cleaned by UID on every exit, rejection measured rather than assumed (S24).
- S-7 No new Console or Kubernetes permission, service or controller; Editor unchanged.
- S-8 Every preflight and operation has durable start (with expected pending state) and outcome events; interrupted
  operations become `NeedsAttention` without borrowed identity and are resolved only by an explicit personal re-check
  (S19, S20).
- S-9 History reads are tenant-, cluster- and resource-scoped and never read the cluster (S26).

## 18. Risks and limits

- Restricted contract (D8) excludes many public charts (Secrets, hooks, lookups, Ingress, PVCs, resource policies).
  Intended.
- Helm v4.3.3 behaviour (server-side apply, wait strategies, rollback revisions, document sorting) is the qualified
  baseline; another version needs requalification.
- Concurrent external changes that leave no evidence may go undetected (§9); exclusive operational ownership is an
  operating rule.
- A bound token can be accepted briefly after its anchor is gone; bounded by the verified ≤ 600 s expiry.
- After an interruption a human re-check is needed; there is no automatic recovery that reads the cluster.
- The Helm release stores a snapshot chart with empty values, not the original chart.
- No publisher authentication beyond Super Admin registration and commit pinning.
- **Separate policy follow-up (not M2):** controller-created PVCs from StatefulSet `volumeClaimTemplates` and generic
  ephemeral volumes versus the read-only PVC intent of the Editor preset, Jira OK-273. M2 refuses claim-generating
  templates; no RBAC or admission change here.
