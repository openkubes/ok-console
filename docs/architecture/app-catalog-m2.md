# App Catalog M2: Git-backed lifecycle for namespace-scoped apps

**Status:** G1 accepted for independent G2 review (founder, 2026-12-27: D4 and D5 approved, D3 deferred to G2).
Architecture only; nothing implemented; implementation needs a separate founder GO. Needs the
[ADR-046 amendment](https://github.com/openkubes/openkubes/blob/main/architecture/decisions/ADR-Platform-046-amendment-app-catalog-lifecycle.md)
(proposed alongside), an independent Codex architecture and security review (G2) and founder GO.
**Builds on:** [App Catalog and Git Connector](app-catalog-git-connector.md) (M1, released in v0.1.4 as a disabled,
read-only Preview add-on), ADR-046 and its final access model.

## 1. Goal and scope

An Editor installs, previews, upgrades and uninstalls a namespace-scoped Helm application from a registered Git source,
into a namespace where Kubernetes already lets them write, with their own short-lived credential. Every operation
deploys exactly one commit and one chart digest, shows what it will do before it does it, and leaves a record and an
audit event.

**In scope:** install, preflight, preview of rendered resources, upgrade with diff and confirmation, controlled
uninstall, deployment status and history, audit. Repository-owned charts and versioned external Helm (HTTPS or OCI)
charts. Git-defined environments.

**Out of scope (v1.2.4):** cluster-wide apps, CRDs, installing Argo CD, continuous sync, drift correction, custom
controllers, multi-cluster rollouts, OKAI, Helm values editors (M3 and M4 of the M1 roadmap are not part of v1.2.4).

## 2. What is reused, unchanged

| Capability | Where | Use in M2 |
|---|---|---|
| Git Connector | `bff/gitConnector/` | Resolve a ref to a commit; read the chart, values and environment files from that commit only |
| App contract and discovery | `bff/appCatalog/contract.mjs`, `discovery.mjs`, `contracts/catalog/v0alpha1/` | Unchanged contract: `spec.chart` (local or external with exact version and digest), `spec.values`, `spec.environments`, `spec.install` |
| Sources and sealed Git credentials | `bff/appCatalog/sourcesStore.mjs` (029) | Unchanged |
| Native issuer | `bff/nativeAccess/issuer.mjs`, `service.mjs` | Mint the user's own ServiceAccount token for one operation (TokenRequest bound to an anchor Secret, existing guards) |
| Access presets and admission policies | `bff/accessAssignments/accessSetup.mjs` | Unchanged. Kubernetes RBAC plus the existing admission policies decide every write |
| Protected namespaces | `bff/accessAssignments/protectedNamespaces.mjs` | Never offered as targets |
| R1 decisions (LSAR) | `bff/security/kubernetesDecisions.mjs` | Extended from `list` to the write verbs the plan needs, to shape the UI before preflight |
| Kubernetes HTTP client | `kubernetesRequest` (`access-gateway/renewal.mjs`) | Server-side dry run and SelfSubjectAccessReview with the user's token |
| Resource inventory | `bff/resourceInventory.mjs` | Workload status of a release, matched by `app.kubernetes.io/instance` |
| Console PostgreSQL, audit pattern, runtime roles | `bff/security/postgres/`, `files/runtime-roles.sql` | Two new tables (one migration), INSERT-only audit |
| Add-on gating | `addOns.enabled` / `OK_CONSOLE_ADDONS` | Lifecycle exists only when `app-catalog` is enabled; default off |

**Not used:** the Console writer (stays limited to assignment RoleBindings), the shared Super Admin ServiceAccount, the
Access Gateway, the Producer and observer (no new kinds or verbs; Helm release Secrets are never read by them).

**The one new runtime component:** the Helm CLI binary in the Console image (§5). There is no new service, controller,
sidecar or database.

## 3. Identity

- **App identity:** `(source id, app name)`. A revision of an app is `(commit SHA, chart reference, chart digest)`.
- **Deployment identity:** `(cluster UID, namespace, release name)`, which is exactly Helm's own release identity. The
  release name comes from `spec.install.releaseName`, so one app has at most one deployment per namespace.
- **Deployment record:** a Console row keyed by a UUID, unique on the deployment identity, owner `console`.
- **Actor:** the Console identity (local or OIDC subject) and, on the target, the user's own Console-managed
  ServiceAccount. The token is bound to an anchor Secret named after the operation, so the Kubernetes audit log ties
  every write to one Console operation.

## 4. Immutable revisions and configuration from Git

1. The user picks a tag or branch. The BFF resolves it once to a commit SHA (`connector.resolve`). Every later step uses
   that SHA; floating refs never reach Helm.
2. **Local chart:** the chart directory is read from that commit's snapshot and written to a per-operation temporary
   directory. Its identity is the commit plus the tree digest of the chart path.
3. **External chart:** `helm pull` of the exact version; the BFF verifies the sha256 of the pulled archive (HTTPS
   repository) or pulls by manifest digest (OCI) against `spec.chart.external.digest` before rendering. A mismatch
   stops the operation.
4. **Values:** `spec.values` in order, then the selected environment's files (`spec.environments.<name>`), all from the
   same commit, passed with `-f`. No `--set`, no values from the UI. The record keeps each file's path and sha256.
5. "To change configuration, change Git" stays the only way to change values.

## 5. Helm execution

- **Engine:** the official Helm CLI, pinned by exact version and sha256 in the Dockerfile build stage, copied into the
  distroless runtime image. Standard Helm release storage (Secrets in the target namespace) provides revisions,
  rollback-on-failure and uninstall. The major version is decided at G2 (D3): Helm 4 is preferred if its compatibility,
  maturity and lifecycle behaviour (server-side apply, rollback on failure, release labels, server dry run, uninstall
  wait) are shown; otherwise Helm 3. Only the exact approved version is pinned.
- **Process:** `execFile` without a shell, one Helm process per operation, a time limit (default 5 minutes), bounded
  output, an empty environment except:
  - `HELM_KUBEAPISERVER`, `HELM_KUBECAFILE` (the pinned CA, written to the operation directory), `HELM_KUBETOKEN` (the
    user's token; never an argument, never logged), `HELM_NAMESPACE`;
  - `KUBECONFIG=/dev/null`;
  - `HELM_CACHE_HOME`, `HELM_CONFIG_HOME`, `HELM_DATA_HOME` in the per-operation directory (memory-backed emptyDir); the
    directory is removed afterwards.
- **Disabled:** plugins, post-renderers, `--set`, `--create-namespace`, CRD installation (charts with a `crds/`
  directory are refused), `helm test`.
- **Reachability:** Helm talks to the same API server endpoint and CA as native access today (`profile.apiServer`),
  so `networkPolicy.extraEgress` already covers it. External charts additionally need their chart host in
  `extraEgress`.
- **Concurrency:** one Helm process at a time process-wide with a small bounded queue (`503 CATALOG_BUSY` beyond it),
  like the Git Connector. The Console already runs one replica when native access is enabled.

## 6. Authorization

| Action | Who | Enforced by |
|---|---|---|
| Browse catalog, deployments, history | Signed-in users (`platform.read`); deployments only where R1 lets them list the namespace | Console |
| Preflight, preview, install, upgrade, uninstall | A user eligible for a native kubeconfig on that cluster (existing issuance checks) whose own ServiceAccount may write there (Editor) | Kubernetes RBAC and admission on the user's token; the Console only shapes the UI |
| Manage sources | Super Admin (`catalog.sources.manage`, unchanged) | Console |

- **Execution identity:** always the user's own Console-managed (or file-mapped) Developer ServiceAccount on that
  cluster, the same identity their kubeconfig carries. Never the shared Super Admin ServiceAccount (even where the owner
  enabled cluster-admin), never the writer, never the issuer. A Super Admin who wants to deploy assigns themselves Editor
  in that namespace, as for any other workload change (final access model, decision 2). (D4, approved.)
- **Token:** minted per operation by the existing issuer: TokenRequest for the user's ServiceAccount, bound to a fresh
  anchor Secret, API audience, the existing minimum lifetime (600 s), claims checked as for kubeconfigs. The anchor is
  deleted when the operation ends, which invalidates the token. The token lives only in the BFF's memory and in the Helm
  process environment.
- **Viewers stay read-only:** the Viewer preset cannot write, so preflight shows the refusal and nothing is applied.
- **No new Console permission and no new Kubernetes permission.** The issuer already holds TokenRequest and anchor rights
  for these ServiceAccounts.

## 7. Namespace isolation and resource scope

Two independent layers; either one alone refuses an out-of-scope object.

1. **Kubernetes (authority):** the Editor preset writes only Pods, Services, ConfigMaps, Secrets, Deployments,
   ReplicaSets, StatefulSets, DaemonSets, Jobs, CronJobs and HPAs, only inside namespaces bound by an assignment, and
   only where the namespace enforces Pod Security `restricted`. The existing admission policies (developer workloads,
   no token Secrets, no external IPs) apply to every object Helm writes.
2. **Console scope check (before anything is sent):** every rendered object, including hooks, must
   - be of a namespaced kind in the allowlist derived from `EDITOR_RULES` (single source in `accessSetup.mjs`);
   - have no namespace or exactly the target namespace;
   - not be a protected namespace target.

   Anything else (ClusterRole, ServiceAccount, Ingress, PVC, Namespace, CRD, an object for another namespace) refuses the
   whole plan with a per-object reason. Objects with `helm.sh/resource-policy: keep` are allowed and flagged ("left in
   place on uninstall").

### 7.1 Unsupported chart requirements

The existing Editor permissions stay unchanged (D5, approved; no privilege expansion for M2). Preflight names the first
refusing object and the reason. In v1.2.4 an Editor cannot install a chart that needs any of:

| Requirement | Why it is refused |
|---|---|
| ServiceAccounts, Roles, RoleBindings, ClusterRoles, ClusterRoleBindings | No RBAC or ServiceAccount writes for Developers (ADR-046) |
| Ingresses | Read-only for Editor: annotations configure cluster-wide ingress controllers (OK-269) |
| PersistentVolumeClaims (including StatefulSet `volumeClaimTemplates`) | Read-only for Editor: a claim can bind a pre-provisioned volume (OK-269). A StatefulSet with claim templates is accepted by RBAC but its controller creates PVCs as itself; the scope check therefore refuses claim templates too |
| NetworkPolicies, PodDisruptionBudgets, LimitRanges, ResourceQuotas | Read-only for Editor |
| CRDs (`crds/` or templates), any cluster-scoped object, Namespaces | Cluster scope is out of v1.2.4 |
| Objects for another namespace | Namespace isolation |
| Pods that are not Pod Security `restricted`, use a ServiceAccount other than `default` or an owner-approved one, project other ServiceAccount tokens, or Services with `externalIPs` | Existing admission policies |
| Webhooks, APIServices, PriorityClasses, StorageClasses | Cluster scope |

Generated objects (ReplicaSets from Deployments, Pods from controllers, Jobs from CronJobs) are not in the plan; their
controllers create them and the admission policies still apply.

## 8. Preflight, preview and execution consistency

**Preflight (no changes on the cluster):**
1. Resolve the commit, fetch and verify the chart, collect values (§4).
2. Render with the user's token: `helm upgrade --install --dry-run=server` (lookups and capabilities from the real
   cluster).
3. Scope check (§7).
4. Server-side dry run of every object with the user's token (`dryRun=All`, create for new objects, apply/patch for
   existing ones): this runs RBAC, admission policies, schema validation and quota exactly as the real write will.
5. For an upgrade: the current release manifest (`helm get manifest` with the user's token) is diffed object by object
   against the new rendering.
6. Result: objects to create, change and delete, warnings, refusals with reasons, and a **plan ID**.

**Hooks:** hook objects are part of the rendering (`helm.sh/hook`), so they are scope-checked and dry-run like every
other object and shown in the preview with their phase and delete policy. Helm creates them only at execution time.
`test` hooks are never run. A hook that needs an unsupported object refuses the plan like any other.

**Preview:** the UI shows the rendered objects and the diff. Secret `data` and `stringData` are always redacted (shown
as "changed / unchanged" only). Nothing rendered is stored.

**Plan ID:** sha256 over the inputs (commit, chart digest, values digests, environment, release name, namespace, cluster
UID, Helm version) and the rendered manifest with Secret data removed, plus the current Helm revision. It expires after
10 minutes.

**Execution:** the user confirms with the plan ID (an upgrade or uninstall also asks for an explicit confirmation). The
BFF repeats steps 1–3 with a fresh token, recomputes the plan ID and runs Helm only if it is identical and the release
revision is unchanged; otherwise `409 CATALOG_PLAN_STALE` and the user previews again. Charts whose non-Secret output is
not reproducible (for example random names) cannot be confirmed; that is reported, not worked around.

## 9. Ownership and existing releases

- A release the Console creates carries Helm release labels `catalog.openkubes.io/managed-by=console` and
  `catalog.openkubes.io/deployment=<record id>` (Helm `--labels`, stored on the release record; to verify for the chosen
  Helm version). Objects carry Helm's standard ownership annotations; no post-renderer adds labels.
- **Install refuses** if any release with that name exists in the namespace and is not this record's
  (`409 CATALOG_RELEASE_EXISTS`). Helm itself refuses to take over objects that belong to another release or none.
- **Upgrade and uninstall** only for a release whose latest revision carries this record's labels. A release changed
  outside the Console (latest revision without the labels) is shown as "Changed outside the Console" and refused
  (`409 CATALOG_RELEASE_FOREIGN`); the user resolves it with their own tools.
- No adoption of unmanaged releases in v1.2.4. GitOps ownership (`gitops`) stays a later step.

## 10. State, history and status

**Migration 032** (number reserved for WP01; WP02 uses 031) adds:

- `ok_console.catalog_deployments`: id, cluster UID and id, namespace, release name, source id, app name, environment,
  current commit, chart reference and digest, values digests, manifest digest, Helm revision, state
  (`Installing`, `Deployed`, `Failed`, `Upgrading`, `Uninstalling`, `Uninstalled`, `Interrupted`), owner `console`,
  timestamps. Unique on the deployment identity while not `Uninstalled`.
- `ok_console.catalog_operations`: INSERT-only history and audit: operation id, deployment id, action
  (`install`, `upgrade`, `uninstall`), actor (Console identity, ServiceAccount, anchor name), inputs (commit, chart
  digest, values digests, environment), plan ID, Helm revision before and after, outcome, sanitized error code,
  correlation id, start and end.

The runtime role gets SELECT/INSERT/UPDATE on deployments and INSERT on operations, as in `runtime-roles.sql` today.
No rendered manifests and no values contents are stored.

**Status** combines the record (what the Console applied, by whom, at which commit, with which result) and the
workloads of the release from the existing Resource inventory, matched by `app.kubernetes.io/instance=<release>`:
Ready, Progressing, Degraded or Unknown, always with the observed time. **History** is the operations table, including
Helm revision numbers. It is visible to whoever may list the namespace, without a Kubernetes call.

## 11. Concurrency

- One operation per deployment: the record row is locked (`FOR UPDATE NOWAIT`) and moved to a transitional state;
  a second request gets `409 CATALOG_OPERATION_IN_PROGRESS`. A first install inserts the record first, so the unique
  index serializes concurrent installs.
- Helm's own `pending-*` release state is a second guard, also against changes from outside the Console.
- Process-wide: one Helm process at a time with a bounded queue (§5).

## 12. Failure, interruption and uninstall

- **Install failure:** Helm with wait and rollback-on-failure removes what it created; the record becomes `Failed` with
  the sanitized reason; the operation is recorded.
- **Upgrade failure:** rollback-on-failure returns to the previous revision; the record stays at the previous commit,
  with `Failed` on the operation.
- **Timeouts:** Helm timeout (5 min) below the token lifetime (10 min).
- **Interruption** (Console restart mid-operation): at start, transitional records older than the timeout become
  `Interrupted` and are audited. A `pending-*` release is shown as such; recovery is uninstall from the Console or the
  user's own Helm CLI. No automatic repair.
- **Uninstall:** only Console-owned releases, after typing the release name. `helm uninstall --wait` with the user's
  token removes the release's objects. Objects marked `keep` and PersistentVolumeClaims created by StatefulSets stay and
  are listed. The record becomes `Uninstalled` and keeps its history.

## 13. Credentials and secrets

- Git credentials: unchanged (sealed, write-only, never sent to another origin).
- User tokens: per operation, memory only, ≤ 10 minutes, revoked by anchor deletion at the end, never logged, never in
  arguments, never stored.
- No plaintext secrets in Git (ADR-Platform-011). Charts reference existing Secrets or generate them in-cluster.
- Secret data is never shown, diffed in clear, logged or stored. Errors are mapped to codes; Helm output is not echoed.

## 14. Compatibility with v0.1.5

- `app-catalog` stays disabled by default; with it disabled nothing changes. With it enabled and no Editor assignment,
  the catalog behaves exactly like M1 (read-only).
- Migration 032 is additive and idempotent; no existing table changes.
- The image gains the Helm binary; the chart gains a memory-backed emptyDir for operation directories (size limit,
  default 128 Mi). No new values are required.
- Clusters without access setup (no issuer) show install as unavailable with the reason.
- Rollback to v0.1.5: the two new tables stay unused. Releases installed by v1.2.4 remain ordinary Helm releases on the
  targets.

## 15. Implementation plan (after GO)

| Step | Content | Tests |
|---|---|---|
| 1 | Helm in the image (pinned, checksum), operation runner (`execFile`, env, temp dir, limits) | Unit: env contents, no token in args, timeout, cleanup |
| 2 | Per-operation token via the issuer (anchor, revoke) | Unit and PG: anchor deleted on success, failure and timeout |
| 3 | Render, scope check, server-side dry run, diff, plan ID | Unit: allowlist from `EDITOR_RULES`, foreign namespace, hooks, CRDs refused, Secret redaction, plan determinism |
| 4 | Migration 032, stores, grants (`okdev.sh`, `runtime-roles.sql`) | PG integration; migrations list |
| 5 | HTTP: preflight, install, upgrade, uninstall, deployments, history; errors | HTTP tests with fake Helm and fake API server |
| 6 | UI: Install drawer (target, revision, environment, preflight/preview), Deployments tab, detail with history, upgrade diff, uninstall confirmation; Preview label kept | Component and e2e |
| 7 | Reference catalog: podinfo with Service and environments, tags v1, v2, plus negative commits | Used by §16 |
| 8 | Kind qualification (§16) under an okguard lease | Evidence folder |

One PR, separate worktree, rebased on main; independent qualification (G3).

## 16. podinfo qualification scenario (disposable kind, okguard lease)

The positive app comes from the planned public reference catalog (D7, [release plan §9](console-v1.2.4-plan.md#9-reference-application-catalog-d7-proposal));
until it is published, and for the negative cases and the external OCI variant always, a local test repository served on
kind is used.

**Setup:** Console candidate with `app-catalog` enabled; one kind target with access setup; namespaces `team-a`
(Pod Security restricted), `team-b`, `team-c`; users `editor` (Editor in `team-a` and `team-c`), `viewer` (Viewer in
`team-a`); `team-c` holds a release `podinfo` installed with the Helm CLI. Reference repository with:
`v1` (local chart: Deployment + Service, image 6.7.1, environments `dev` 1 replica / `prod` 2 replicas),
`v2` (image 6.7.2, chart version bump), `bad-scope` (adds a ServiceAccount and a ClusterRole), `bad-image`
(unpullable image), and an external variant (upstream podinfo OCI chart, exact version and digest).

| # | Step | Expected |
|---|---|---|
| S1 | `editor` preflights v1/dev into `team-a` | Plan: Deployment and Service to create, no refusals, plan ID |
| S2 | Install S1's plan | Release revision 1, record `Deployed` at the v1 SHA, operation recorded, pods Ready in inventory |
| S3 | `viewer` preflights into `team-a` | Refused by Kubernetes (dry run 403); nothing applied |
| S4 | `editor` preflights into `team-b` (not assigned) | Refused; nothing applied |
| S5 | Preflight `bad-scope` | Refused by the scope check before any request, per-object reasons |
| S6 | Upgrade to v2/prod with diff | Diff shows image and replicas; after confirmation revision 2, record at v2 SHA |
| S7 | Upgrade with a stale plan (push a new commit to the tag's branch between preview and confirm, or wait 10 min) | `409 CATALOG_PLAN_STALE`, nothing applied |
| S8 | Upgrade to `bad-image` | Fails, rolls back to revision 2, record stays v2, operation `Failed` |
| S9 | Two concurrent upgrades | One proceeds, the other `409 CATALOG_OPERATION_IN_PROGRESS` |
| S10 | Install into `team-c` (existing CLI release) | `409 CATALOG_RELEASE_EXISTS`; the CLI release untouched |
| S11 | `helm upgrade` from the CLI on the `team-a` release, then upgrade from the Console | `409 CATALOG_RELEASE_FOREIGN` |
| S12 | Uninstall (after S11 is rolled back) with name confirmation | Objects removed, record `Uninstalled`, history kept |
| S13 | External OCI variant install and uninstall | Digest verified; a wrong digest stops before rendering |
| S14 | Token hygiene | After each operation the anchor is gone; no token in logs, process arguments or database |
| S15 | Kubernetes audit | Each write attributed to the user's ServiceAccount with the operation's anchor |

## 17. Acceptance criteria

**Functional**
- F1 Install, upgrade and uninstall of podinfo from Git work end to end (S1, S2, S6, S12, S13).
- F2 Every operation is pinned to one commit and one chart digest, shown in the UI and recorded.
- F3 Preview shows the rendered objects; upgrade shows a per-object diff; Secret data is redacted.
- F4 Environments come only from Git files; no values input exists in the UI or API.
- F5 Status and history are visible to users who may list the namespace.
- F6 Failed installs and upgrades leave the previous state and a `Failed` operation (S8).
- F7 With `app-catalog` disabled, v1.2.4 behaves like v0.1.5; with it enabled and no Editor assignment, like M1.

**Security**
- S-1 Every write uses the requesting user's own ServiceAccount token; no shared, writer, issuer or cluster-admin
  identity reaches Helm (code review plus S15).
- S-2 Viewers and unassigned namespaces are refused by Kubernetes (S3, S4).
- S-3 Out-of-scope objects are refused before any request (S5) and by Kubernetes if the check were bypassed (unit test
  with the check disabled against the kind target).
- S-4 Preview and execution are identical or execution is refused (S7).
- S-5 Unmanaged and foreign releases are never modified (S10, S11).
- S-6 Tokens are per operation, revoked after use and never logged, stored or passed as arguments (S14).
- S-7 No new Console permission, Kubernetes permission, service or controller.
- S-8 Every operation has an audit row with actor, inputs, plan ID, result and Helm revision.

## 18. Risks

- **Chart compatibility:** the Editor preset and Pod Security restricted exclude many public charts (ServiceAccounts,
  Ingress, PVCs, root containers). This is intended; the reference catalog must carry restricted-ready values.
- **Image size and supply chain:** the Helm binary adds roughly 50 MB and a new scanned component (Trivy gate applies).
- **Helm major version:** flags and defaults differ between Helm 3 and 4 (server-side apply, rollback-on-failure naming,
  `--labels`). Decide once, test the flags used.
- **Reproducibility:** charts with random non-Secret output cannot be confirmed (by design).
- **Memory:** rendering large charts in a memory-backed directory; bounded by the size limit and one process at a time.
- **First in-BFF use of user tokens:** the ADR-046 amendment and G2 review must accept it.
- **Pre-existing, outside M2 (for G2):** the Editor preset can create StatefulSets, whose controller creates PVCs from
  `volumeClaimTemplates` as itself, although PVCs are read-only for Editor (OK-269). M2's scope check refuses claim
  templates; the plain kubectl path is unchanged. No RBAC change is proposed here; Codex to assess whether the
  admission policies should cover it separately.
