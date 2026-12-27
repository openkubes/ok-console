# App Catalog M2: Git-backed lifecycle for namespace-scoped apps

**Status:** G2 remediation for independent re-review (2026-12-27). G2 was NO-GO for WP01 as first written; this revision
answers every G2 finding (matrix: [console-v1.2.4-g2-remediation.md](console-v1.2.4-g2-remediation.md)). Architecture
only; nothing implemented; implementation needs a separate founder GO. Founder decisions: D3 Helm **v4.3.3**, D4 the
user's own ServiceAccount, D5 no Editor privilege expansion. **Open founder decisions: D8 (restricted chart contract,
§7.2) and D9 (supported target versions, §5).**
**Needs:** the [ADR-046 amendment](https://github.com/openkubes/openkubes/blob/adr/046-amendment-app-catalog-m2/architecture/decisions/ADR-Platform-046-amendment-app-catalog-lifecycle.md)
(openkubes#648). **Builds on:** [App Catalog and Git Connector](app-catalog-git-connector.md) (M1, released in v0.1.4).

## 1. Goal and scope

An Editor installs, previews, upgrades and uninstalls a namespace-scoped Helm application from a registered Git source,
into one selected namespace where Kubernetes already lets them write, with their own short-lived credential. The Console
writes exactly the content the user confirmed, only in that namespace, only to a release it created and still verifiably
owns, and records every step.

**In scope:** install, preflight, preview, upgrade with diff and confirmation, controlled uninstall, status, history,
audit. Repository-owned charts and exactly versioned external charts (HTTPS repository or OCI), anonymous only.
Git-defined environments.

**Out of scope (v1.2.4):** cluster-wide apps, CRDs, installing Argo CD, continuous sync, drift correction, controllers,
multi-cluster rollouts, OKAI, values editors, charts outside the restricted contract (§7.2), private chart registries,
Git tag signature verification.

## 2. Reuse

| Capability | Where | Use in M2 |
|---|---|---|
| Git Connector | `bff/gitConnector/connector.mjs` | Resolve a listed ref to a commit, read the app's files from that commit. Partial reuse: M2 refuses an app whose tree has skipped entries (symlinks, submodules, unsupported modes) or paths outside the app directory, and binds the canonical tree (§4) |
| Contract and discovery | `bff/appCatalog/contract.mjs`, `discovery.mjs`, `contracts/catalog/v0alpha1/` | Unchanged contract. Metadata validation does not authenticate a publisher (§13) |
| Sources and sealed Git credentials | `sourcesStore.mjs` (029) | Unchanged |
| Native issuer credential | `bff/nativeAccess/` | Mint the user's per-operation token through a **separate** function, not the issuer renewal or kubeconfig path (§6) |
| Presets and admission policies | `bff/accessAssignments/accessSetup.mjs` | Unchanged (D5) |
| Protected namespaces | `protectedNamespaces.mjs` | Never targets |
| R1 decisions | `bff/security/kubernetesDecisions.mjs`, `assignments.mjs` `RESOURCES` | History reads scoped to an explicit resource (§10) |
| Resource inventory | `bff/resourceInventory.mjs` | Workload status by namespace + kind + name from the recorded manifest; Unknown if missing, stale or truncated |
| Native anchor reconciler | `bff/nativeAccess/` | Deletes leftover anchors by UID precondition (§6) |
| PostgreSQL, audit pattern, runtime roles | `bff/security/postgres/`, `files/runtime-roles.sql` | Migration 032 (§10) |
| Add-on gating | `OK_CONSOLE_ADDONS` | Lifecycle only with `app-catalog` enabled; default off |

**Not used:** the shared Super Admin ServiceAccount, the Console writer, the Access Gateway, the Producer and observer.
**New runtime component:** the Helm v4.3.3 CLI in the Console image. No new service, controller, sidecar or database.

## 3. Identity

- **App revision:** source id, app name, commit SHA, canonical app tree SHA, chart name, version and digest.
- **Deployment identity:** cluster UID, namespace, release name (from `spec.install.releaseName`).
- **Deployment record:** Console row, UUID, owner `console`; unique on the deployment identity while not `Uninstalled`.
- **Execution identity (D4):** the user's own **personal Developer mapping** on that cluster (§6). Never the shared Super
  Admin ServiceAccount, the writer or the issuer.
- **Operation ID:** UUID, the correlation key in every Console event (§10, §12).

## 4. Immutable inputs from Git

1. The user picks a listed tag or branch (M1 rule). Preflight resolves it once to a commit; the plan binds that commit.
   A tag that moves later does not change a plan (pinned commit). That is distinct from a stale plan (§8).
2. **Canonical tree:** every file of the app directory at that commit, with no skipped entry and no path escaping the app
   directory (values and environment files included). The plan binds the Git tree SHA of the app directory.
3. **Values:** `spec.values` in order, then the selected environment's files in order. Each path and sha256 is bound. No
   `--set`, no UI values.
4. **Local chart:** from the same tree. Subcharts only if vendored under `charts/`; a `Chart.lock` or dependency that is
   not vendored is refused. No dependency is ever fetched.
5. **External chart (credential-free, §5 phase A):** the BFF itself fetches, with its bounded HTTPS client (no redirect
   to another host, size cap 10 MiB, anonymous only):
   - HTTPS repository: the repository index, then the archive for the exact version, verified against
     `spec.chart.external.digest`;
   - OCI: the manifest by digest (bytes verified) and the chart layer by its digest (bytes verified).

   The host must be the contract's host and listed in `networkPolicy.extraEgress`.
6. **Sample images** in the reference catalog are pinned by digest.

## 5. Helm execution

**Engine (D3):** Helm **v4.3.3**, pinned by version and per-architecture archive SHA256, verified in the Dockerfile build
stage, copied into the distroless image:

| Archive | SHA256 |
|---|---|
| `helm-v4.3.3-linux-amd64.tar.gz` | `6cdf79e68da335e67f615c89c9ff090ff4733dbfef5ee8fd5f93ffbdd7460656` |
| `helm-v4.3.3-linux-arm64.tar.gz` | `4df87b2eb63600185b960efb3eb16524e4cc50a0165555943639fae4ca462637` |

Support status is reassessed before release. Workstation Helm versions are unrelated; standard Console chart users need no
Helm-specific tooling.

**Two phases, one process each, no shell (`execFile`), bounded output, memory-backed per-operation directory:**

- **Phase A, credential-free rendering.** Environment without any Kubernetes credential (`KUBECONFIG=/dev/null`, no
  `HELM_KUBE*`), `HELM_*_HOME` in the operation directory, no plugins:
  `helm template <release> <chart> --namespace <target> -f … --kube-version <v> --api-versions <list>`. The only cluster
  inputs are the server version and API groups read in phase B beforehand, and they are bound into the plan.
- **Phase B, execution with the user's token.** `HELM_KUBEAPISERVER`, `HELM_KUBECAFILE`, `HELM_KUBETOKEN` (never an
  argument), `HELM_NAMESPACE`. It installs the **confirmed rendering** (§8), never the original chart:
  - install: `helm install <release> <confirmed-chart> --server-side=true --wait=legacy --rollback-on-failure
    --timeout 4m --labels catalog.openkubes.io/deployment=<id>`;
  - upgrade: `helm upgrade` with the same flags;
  - uninstall: `helm uninstall <release> --wait=legacy --cascade=foreground --timeout 4m`, then absence is verified.

  Conflicts are never forced and ownership is never taken over. `--timeout` applies per phase.
- **Time budget:** Helm phase (4 min) + rollback phase (4 min) + cleanup margin (≤ 60 s) stays below the token's actual
  remaining lifetime; otherwise the operation is refused before any write (§6).
- **Concurrency:** one Helm process at a time process-wide, bounded queue, `503 CATALOG_BUSY`; one replica (as for native
  access).
- **Supported targets (D9, open):** Helm v4.3.3 uses client-go 0.37; by the Helm skew policy M2 supports Kubernetes
  **1.34–1.37**, qualified on explicit targets. Preflight refuses other server versions. The Console chart's own floor
  (`kubeVersion >=1.27`) is unchanged and unrelated.

## 6. Personal identity and token

**Resolver (Developer-only):**
1. The signed-in user's Console identity (local or OIDC subject), tenant and environment.
2. Exactly one **personal** mapping on the target: the Console assignment ServiceAccount for that identity and cluster, or
   a file mapping for that subject. The shared Super Admin mapping is skipped even where the owner enabled it (unlike
   kubeconfig issuance, which prefers it, `bff/nativeAccess/service.mjs` `mappingFor`). Both a Console and a file mapping
   → refused (ambiguous). None → refused (fail closed). A Super Admin deploys through their own Editor assignment.
3. Pinned into the plan: actor, tenant, environment, cluster UID, enrollment (registration fence), ServiceAccount name
   and **UID**.
4. **Re-checked at confirmation** before any write: session valid, CSRF, kubeconfig eligibility, current assignment,
   registration fence unchanged, ServiceAccount UID unchanged.

**Token (separate from issuer renewal and kubeconfig issuance):**
1. **Journal first:** an `operation_started` (or `preflight_started`) event with the anchor name is committed.
2. Create the anchor Secret; record its UID.
3. TokenRequest for the pinned ServiceAccount, bound to the anchor (name and UID), API audience,
   `expirationSeconds: 600` requested explicitly.
4. Verify the issued token: claims as for kubeconfigs, `exp − iat` (accept ≤ 3600, the ADR maximum; record requested and
   actual), `status.expirationTimestamp`, and **remaining lifetime ≥ the operation's time budget** (§5). Otherwise delete
   the anchor and refuse.
5. Record the token's `jti` (not secret) for correlation.
6. **On every exit** (success, failure, timeout, refusal): delete the anchor with a UID precondition, then confirm it is
   absent. If deletion or confirmation fails, a `cleanup_required` event stays and the existing anchor reconciler retries
   by UID, also after restart.
7. **Invalidation is not assumed to be immediate.** Kubernetes rejects a bound token after it observes the bound object
   gone; a delete request does not promise synchronous rejection. The residual window is bounded by the token expiry.
   Events record "anchor deleted" and "anchor observed absent" separately. No event says "revoked".

The token lives only in BFF memory and the phase B process environment: never logged, stored, returned or passed as an
argument. Preflight also creates an anchor (a temporary write in `openkubes-access`), journaled the same way.

## 7. Namespace scope, resources and the chart contract

### 7.1 Scope check on the rendering (Console, before any write)

Kubernetes lets a user write wherever they hold Editor. If they hold Editor in two namespaces, RBAC cannot enforce the
selected one. The Console therefore constrains **every write and deletion** by construction: Helm only ever receives the
confirmed rendering (§8), and that rendering must pass these checks:

- every object's API group and resource (resolved through discovery, not the kind name alone) is in the allowlist derived
  from `EDITOR_RULES`: `pods`, `services`, `configmaps`, `apps/{deployments,replicasets,statefulsets,daemonsets}`,
  `batch/{jobs,cronjobs}`, `autoscaling/horizontalpodautoscalers`;
- no namespace, or exactly the target namespace; never a protected namespace;
- **Pod templates** (Pods and every workload template): no `volumeClaimTemplates` (StatefulSet) and no generic ephemeral
  volume (`volumes[].ephemeral`), so no claim can be created indirectly. Other fields are left to Kubernetes admission;
  preflight reports admission results but does not promise them;
- deletions: only objects of the previous confirmed release manifest, which is verified as unchanged (§9).

The Editor rules are unchanged (D5). Kubernetes RBAC and admission stay the authority for every write; the Console check
is an additional constraint, not a replacement.

### 7.2 Restricted chart contract (D8, founder decision required)

To make the final writes provably equal to the confirmed content and keep Secrets out of every Console surface, M2
supports only charts whose rendering:

| Rule | Reason |
|---|---|
| contains **no Secret objects** | Secrets are referenced by name and created out of band (GitOps or kubectl). Previews, diffs, plans and audit never carry secret values; Helm release Secrets carry no secret values from the catalog |
| contains **no hooks** except `test`, which are removed and never run | No hook ordering or deletion races; what is confirmed is what is applied |
| uses no `lookup` (templates containing it are refused) | Rendering is credential-free; no cluster data enters the preview |
| has no undeclared dependencies | §4 |
| creates no claims (§7.1) | No indirect PVCs without RBAC change |
| stays within the Editor allowlist and the target namespace | §7.1 |

### 7.3 Unsupported chart requirements (documented, D5)

| Requirement | Why refused |
|---|---|
| ServiceAccounts, Roles, RoleBindings, ClusterRoles, ClusterRoleBindings | No RBAC or ServiceAccount writes for Developers |
| Ingresses | Read-only for Editor (ingress annotations configure cluster-wide controllers, OK-269) |
| PersistentVolumeClaims, StatefulSet `volumeClaimTemplates`, generic ephemeral volumes | Read-only for Editor; indirect claims refused by the scope check |
| NetworkPolicies, PodDisruptionBudgets, LimitRanges, ResourceQuotas | Read-only for Editor |
| Secret objects, hooks other than `test`, `lookup`, undeclared dependencies | Restricted contract (§7.2) |
| CRDs, Namespaces, any cluster-scoped object | Cluster scope out of v1.2.4 |
| Objects for another namespace | Namespace isolation |
| Pods that are not Pod Security `restricted`, use a non-default and non-approved ServiceAccount, project other tokens, Services with `externalIPs` | Existing admission policies |
| Private chart registries, chart signature schemes | Anonymous, digest-pinned sources only |

An upstream chart needing any of these is a negative case in qualification, not a reason to widen Editor.

## 8. Preflight, confirmation and the final-write guard

**Preflight** (no app writes; one journaled anchor):
1. Resolve identity (§6) and inputs (§4); read the server version and API groups with the user's token.
2. Phase A rendering (credential-free).
3. Contract and scope checks (§7).
4. Read the current release with the user's token (latest revision, status, manifest) and the live objects of both the
   previous and the new manifest (identity, UID, Helm ownership annotations) (§9).
5. Server-side dry run (`dryRun=All`) of each object with the user's token. This is advisory: it reports RBAC and
   admission results now; it does not promise the result at execution.
6. Build the **confirmed chart**: a generated chart with the original chart's name, version and appVersion whose only
   template emits the rendered manifest verbatim (`{{ .Files.Get "manifest.yaml" }}`), so Helm's render is the identity.
7. Build the **private plan**, kept **only in BFF memory** (one replica), keyed by a random 128-bit ID, expiring after
   10 minutes, **single use**, bound to: actor, tenant, cluster UID, namespace, release, action (install, upgrade or
   uninstall), source and app, commit and tree SHA, chart digest, values digests in order, environment, ServiceAccount
   UID, the confirmed chart's digest, the observed release state (absent, or revision + manifest digest + status) and
   the live object UIDs.

**Preview:** a field-level diff per object (create, change, delete) of the rendered content. Rendered content derives only
from Git inputs the user can read; there are no Secret objects, no lookup results, no NOTES and no raw Helm or API errors
(errors are mapped to codes). The browser receives only the plan ID and the safe preview.

**Confirmation:** the user sends the plan ID (upgrade and uninstall also need the typed release name). The BFF:
1. takes the plan out of memory (single use) and checks expiry and actor;
2. claims the deployment (§11);
3. re-checks identity (§6) with a fresh token;
4. re-reads the release state and live objects and compares them with the plan; any difference → `409 CATALOG_PLAN_STALE`;
5. **final-write guard:** recomputes the confirmed chart's digest; Helm receives exactly that chart; deletions are limited
   to the verified previous manifest;
6. runs Helm (§5);
7. **verifies afterwards:** latest revision and status, `helm get manifest` digest equal to the confirmed manifest, live
   objects present with Helm ownership; records the new object UIDs. Any mismatch → state `NeedsAttention`.

If the BFF restarts between preview and confirmation, the plan is gone and the user previews again.

## 9. Ownership of releases

Helm merges labels across upgrades, so labels prove nothing; they are kept only as a hint. Ownership is established
from the **trusted Console record**:

- **Install** only if no release of that name exists in the namespace in any state (including uninstalled with history)
  and none of the rendered objects exists. Otherwise `409 CATALOG_RELEASE_EXISTS`.
- **Upgrade and uninstall** only if the live release's latest revision number, status `deployed` and manifest digest
  equal the record, and every object of that manifest exists with the recorded UID and Helm's ownership annotations for
  this release. Missing, replaced (UID changed), recreated, drifted (manifest changed) or ambiguous → refused
  (`409 CATALOG_RELEASE_FOREIGN`), shown as "Changed outside the Console". The user resolves it with their own tools.
- **No adoption** of unmanaged releases; GitOps-managed objects are never touched.
- **Residual race:** an external writer can still change an object between the final check and Helm's write. Helm's own
  guards (pending state, ownership annotations, server-side apply conflicts without force) and the post-verification
  (§8 step 7) detect it; the record then becomes `NeedsAttention`. This is documented, not prevented.

## 10. State, history and audit

**Migration 032** (reserved; not written at G2):

- `ok_console.catalog_deployments` (mutable current state): identity, source and app, environment, current commit and
  tree SHA, chart digest, values digests, manifest digest, Helm revision, recorded object UIDs, state
  (`Installing`, `Deployed`, `Upgrading`, `Uninstalling`, `Uninstalled`, `Failed`, `NeedsAttention`), claiming
  operation ID, timestamps.
- `ok_console.catalog_operation_events` (**INSERT-only**): operation ID, deployment ID, event type
  (`preflight_started`, `preflight_rejected`, `preflight_completed`, `operation_started`, `cleanup_required`,
  `anchor_deleted`, `anchor_absent`, `operation_outcome`, `recovered`), actor (Console identity, ServiceAccount name and
  UID), action, inputs (commit, tree SHA, chart digest, values digests, environment), plan binding digest (over the
  bound fields; no secret is hashed because none exists in the contract), token `jti`, requested and actual lifetime,
  Helm revision before and after, observed status, mapped error code, correlation ID, time.

History is built from start and outcome events; nothing is updated in the event table. Runtime grants: SELECT, INSERT,
UPDATE on deployments; SELECT, INSERT on events (SELECT for the authorized read path below). No rendered manifest, values
content or token is stored by the Console. **Helm itself stores release contents (the rendered manifest) in Secrets in
the target namespace**; with the restricted contract they carry no catalog secret values.

**Authorized read path:** `GET …/catalog/deployments` and `…/deployments/<id>/history` return sanitized records (display
actor, action, commit, chart, environment, outcome code, revisions, times) only for deployments in the current tenant
where R1 allows `list` on `apps/deployments` in that cluster and namespace for the user (an explicit resource, not
namespace visibility). Rejected preflights are recorded and shown to the actor and Super Admins only.

**Status:** record state plus workloads from the inventory matched by namespace + kind + name from the recorded manifest
(the reference chart also sets `app.kubernetes.io/instance`); Unknown when inventory is missing, stale or truncated.

## 11. Concurrency and claims

1. **Claim before confirming against fresh state:** a conditional, committed update moves the record into a transitional
   state with this operation ID (`… WHERE state IN (allowed) AND claiming_operation IS NULL`). A first install inserts
   the record; the unique index serializes concurrent installs. Losers get `409 CATALOG_OPERATION_IN_PROGRESS`.
2. Fresh checks (§8) run after the claim.
3. Helm's `pending-*` state is the second guard, also against changes from outside the Console.
4. One Helm process at a time (§5).

## 12. Failure, interruption and recovery

- **Failure:** after any Helm error or timeout the BFF re-reads the release (latest revision, status, manifest) and the
  live objects and records what it **observed**. Rollback on failure creates a **new revision** with the previous
  content; the record moves to that revision only if its manifest equals the previous confirmed manifest. Rollback or
  uninstall success is never assumed.
- **Lost response:** the outcome event and record carry the result; the UI re-reads history.
- **DB commit failure after Helm:** the operation has a start event and no outcome; recovery (below) reconciles from
  observed Helm and object state.
- **Interrupted operation (restart at any time, no timeout needed):** the BFF keeps the set of operations running in this
  process. A record that is transitional and whose operation is not running here is interrupted. On start and whenever
  such a record is read or claimed, recovery re-reads the release and objects and sets `Deployed` (observed state equals
  a confirmed manifest of this record), `Uninstalled` (release and objects absent after an uninstall) or
  `NeedsAttention` (anything else, including `pending-*`), with a `recovered` event. No automatic repair; no controller.
- **Uninstall:** only verifiably owned releases (§9), typed name, `--wait=legacy --cascade=foreground`, then absence of
  every object is verified. Objects that are not absent are listed and the record becomes `NeedsAttention`.

## 13. Secrets and trust

- Git credentials: unchanged (sealed, write-only, origin-bound).
- User tokens: §6.
- **Secret-bearing inputs are excluded from the supported workflow** (§7.2). Values files must not contain secrets
  (ADR-Platform-011); charts reference existing Secrets.
- Preview, diff, plan, logs and audit contain no secret values; raw values are kept out of the browser and the audit;
  Helm and API errors are mapped to codes; output is bounded.
- **Publisher trust:** a source exists only if a Super Admin registered it; deployments pin a commit. M1 metadata
  validation does not authenticate a publisher, and Git tag signatures are not verified in v1.2.4 (disclosed limit).

## 14. Compatibility with v0.1.5

- `app-catalog` stays disabled by default; disabled, nothing changes; enabled without a personal Editor mapping, the
  catalog is read-only like M1.
- Migration 032 is additive and idempotent and does not depend on 031 (WP02).
- The image gains Helm v4.3.3; the chart gains a memory-backed emptyDir with a size limit. No new required values.
- **G5 (mandatory):** fresh zero-values install and the direct standard `helm upgrade` from published v0.1.5 to the
  v1.2.4 candidate (release plan §5).
- Downgrade to v0.1.5: the new tables stay unused; releases installed by v1.2.4 remain ordinary Helm releases.

## 15. Implementation plan (after founder GO)

| Step | Content | Tests |
|---|---|---|
| 1 | Helm v4.3.3 in the image (checksums), phase A/B runner | Env contents, no credential in phase A, no token in args, timeouts, cleanup |
| 2 | Personal resolver and per-operation token (journal, verify lifetime, UID cleanup, reconciler) | Super Admin skipped, ambiguous and missing mappings, SA UID change, lifetime checks, cleanup on every exit |
| 3 | Inputs: canonical tree, values order, bounded external fetch (HTTPS, OCI) | Skipped entries, path escape, digest mismatch, redirect, size cap, undeclared dependency |
| 4 | Rendering, contract and scope checks, confirmed chart, private plan, final-write guard, post-verification | Allowlist by group/resource, foreign namespace, claim templates, ephemeral volumes, Secrets, hooks, lookup, identity render |
| 5 | Migration 032, stores, grants, events, authorized read path | PG integration; migration lists; R1 resource scoping |
| 6 | HTTP endpoints and error mapping | Fake Helm and fake API server |
| 7 | UI: install drawer, safe preview, Deployments, history, upgrade diff, uninstall confirmation; Preview label | Component and e2e |
| 8 | Local HTTPS Git fixture with positive and negative apps; kind qualification (§16) | Evidence |

One PR in its own worktree, standalone from migration 030.

## 16. Qualification (G3, disposable kind, okguard lease)

**Setup:** candidate with `app-catalog` enabled; kind targets on explicit versions within 1.34–1.37; access setup;
namespaces `team-a`, `team-b`, `team-c`, all Pod Security `restricted`; users `editor` (Editor in `team-a` and
`team-c`), `viewer` (Viewer in `team-a`), `admin` (Super Admin with the owner-enabled Super Admin binding and no
personal Editor assignment); `team-c` holds a CLI-installed release `podinfo`. A local HTTPS Git fixture serves: podinfo
`v1` (Deployment + Service, image by digest, environments dev 1 / prod 2), `v2` (new image digest), negatives
(Secret object, hook, `lookup`, ServiceAccount, ClusterRole, object for `team-c`, StatefulSet with claim template,
generic ephemeral volume, undeclared dependency, symlink), an upstream chart needing extra permissions, an external HTTPS
chart and an external OCI chart (both Editor-compatible).

| # | Step | Expected |
|---|---|---|
| S1 | `editor` preflights v1/dev and v1/prod into `team-a` | Safe previews; plans bound; no app writes; anchors journaled and absent afterwards |
| S2 | Confirm v1/dev | Revision 1; record `Deployed` at the v1 commit; manifest digest matches; workloads Ready by kind/name |
| S3 | `viewer` preflights into `team-a` | Refused (possibly already at the release Secret read); nothing written |
| S4 | `editor` preflights into `team-b` | Refused by Kubernetes; nothing written |
| S5 | `admin` preflights anywhere | Refused: no personal mapping; the shared Super Admin account is never used |
| S6 | Each negative app | Refused by the Console check before any write, with the reason |
| S7 | RBAC negatives with the Console check disabled in a test build | Kubernetes refuses ServiceAccount and ClusterRole writes and the other kinds the Editor preset lacks (only those) |
| S8 | Upgrade to v2/prod with diff, confirm | Revision 2 at the v2 commit; post-verification passes |
| S9 | Tag moves after preview | Confirmation still applies the pinned commit |
| S10 | Stale plan: expiry; release changed between preview and confirm; replayed plan ID; assignment revoked between preview and confirm | `409 CATALOG_PLAN_STALE` / single-use refusal / identity refusal; nothing written |
| S11 | Upgrade to an unpullable image | Fails; rollback creates revision 3 with v2 content; record at revision 3 after manifest comparison; outcome `Failed` |
| S12 | Rollback failure (fixture that blocks rollback) | Observed state recorded; `NeedsAttention`; nothing assumed |
| S13 | Two concurrent upgrades; concurrent installs | One proceeds; others `409 CATALOG_OPERATION_IN_PROGRESS` |
| S14 | Install into `team-c` (CLI release) | `409 CATALOG_RELEASE_EXISTS`; CLI release untouched |
| S15 | On a separate owned release: CLI upgrade; object deleted and recreated; release deleted and recreated | `409 CATALOG_RELEASE_FOREIGN` in each case |
| S16 | Restart the Console during an upgrade (before and after Helm starts) | On next read: `recovered` event, state from observation |
| S17 | Clean owned fixture: uninstall with typed name | Objects absent (verified); record `Uninstalled`; history kept |
| S18 | External HTTPS and OCI charts, each separately | Digest verified; wrong digest, redirect to another host or oversize stops before rendering |
| S19 | Token hygiene | Requested and actual lifetime recorded; anchors deleted and observed absent; no token in logs, arguments, database or browser |
| S20 | Attribution | Console events carry the operation ID; the target's audit log shows the user's ServiceAccount; where the API server records the credential ID it matches the recorded `jti`, otherwise correlation is by ServiceAccount and time window |
| S21 | DB unavailable during outcome write | Next read recovers from observation; history shows the gap |
| S22 | History authorization | `viewer` sees `team-a` history; a user without `list deployments` there does not; rejected preflights visible to actor and Super Admins only |
| S23 | Logs and preview output review | No secret values, lookup data, NOTES or raw errors |

## 17. Acceptance criteria

**Functional**
- F1 Install, upgrade and uninstall work end to end from Git, including both environments and external HTTPS and OCI
  charts (S1, S2, S8, S17, S18).
- F2 Every operation is pinned to commit, tree, chart digest and values digests; shown and recorded.
- F3 Safe field-level preview and diff; no Secret objects, lookup data, NOTES or raw errors.
- F4 No values input in UI or API.
- F5 Status by recorded objects; Unknown when inventory is not current.
- F6 Failed operations record observed state; rollback is recognised as a new revision (S11, S12).
- F7 With `app-catalog` disabled, v1.2.4 behaves like v0.1.5; enabled without a personal mapping, like M1.

**Security**
- S-1 Only the personal Developer mapping is used; the shared Super Admin account never (S5, code review).
- S-2 Viewers and unassigned namespaces are refused by Kubernetes (S3, S4).
- S-3 Every write and deletion stays within the confirmed content and the target namespace (S6, S8, final-write guard
  and post-verification). Kubernetes RBAC negatives are tested only for what the Editor preset lacks (S7).
- S-4 Confirmation is single-use, expiring and bound; stale, replayed or re-scoped confirmations are refused (S10).
- S-5 Unmanaged, foreign, replaced or drifted releases are never modified (S14, S15).
- S-6 Tokens: explicit 600 s request, actual lifetime verified and recorded, anchors cleaned by UID on every exit,
  invalidation not assumed (S19).
- S-7 No new Console or Kubernetes permission, service or controller; Editor unchanged.
- S-8 Every preflight and operation has durable start and outcome events with actor, inputs, revisions and result;
  interrupted operations are recovered (S16, S21).
- S-9 History reads are tenant-, cluster- and resource-scoped (S22).

## 18. Risks and limits

- Restricted contract (D8) excludes many public charts (Secrets, hooks, lookups, Ingress, PVCs). Intended.
- Helm v4.3.3 behaviour (server-side apply, wait strategies, rollback revisions) is the qualified baseline; another
  version needs requalification.
- Residual races with concurrent external writers (§9) are detected, not prevented.
- Token invalidation after anchor deletion is asynchronous; bounded by the 600 s expiry.
- No publisher authentication beyond Super Admin registration and commit pinning.
- **Separate policy follow-up (not M2):** the Editor preset has no direct PVC writes, but a StatefulSet's controller
  creates PVCs from `volumeClaimTemplates` as itself, which is expected Kubernetes behaviour. If the intent is "no
  indirect provisioning", that is a policy consistency gap for kubectl users; it is tracked separately (release plan §8).
  M2 refuses claim-generating templates; no RBAC or admission change here.
