# App Catalog and Git Connector: architecture proposal

**Historical design proposal.** This document preserves the original scope for review.
[Console v1.2.5](https://github.com/openkubes/ok-console/releases/tag/console-v1.2.5)
ships an opt-in App Catalog M2 Preview. See the [reference catalog](../../examples/app-catalog-reference/)
for examples and the release notes for supported operations and limitations.
**Date:** 2026-12-26
**Related:** OK-270 (GitOps and Skills), ADR-Platform-011 (GitOps and its Secret Contract), ADR-Platform-030 (execution
model), ADR-Platform-046 and its amendments (two-role access, GitOps optional, final access model).
**UI concept:** the App Catalog UI concept page (six screens), linked from the review request.

## Principle

**Git is the single source of truth** for application definitions, Helm charts, versions and configuration. The
Console discovers, deploys and observes. It is not a second configuration editor: there is no Helm values editor, and
a configuration change is a Git change.

## Recommendation in brief

1. **One reusable Git Connector** in the BFF. It reads registered repositories at an exact commit; it never writes in
   the MVP. App Catalog, GitOps and Skills-as-Code are consumers of the same connector.
2. **A small metadata contract:** one `openkubes-app.yaml` per application directory. The chart is either in the
   repository or an external Helm/OCI chart pinned by version **and digest**. Values are files in Git.
3. **Install from Git without any controller:** the Console runs Helm for one operation, **with the requesting user's
   own short-lived Kubernetes credential**. Kubernetes RBAC and the existing admission policies decide. The Console
   gains no new cluster privilege, and the read-only Observer is unchanged.
4. **Every deployment is pinned to a commit SHA** and a chart digest, previewed with a server-side dry run, and recorded
   in Console audit.
5. **Continuous GitOps is a second, optional mode** with explicit ownership (`console` or `gitops`), following the
   ADR-046 GitOps-optional pattern. Argo CD is the first real use: installed from the catalog, then reconciling.
6. **Start with a read-only catalog (M1).** Cluster writes come only after an ADR amendment and a security review (M2).

## 1. Git Connector

**Responsibilities (MVP):**
- register a source (Super Admin only);
- resolve a ref (tag, branch or commit) to a **commit SHA**;
- list and read files at that commit;
- report the source's health and trust state.

**Not in the MVP:** writing, webhooks, pull requests, submodules, Git LFS, hooks of any kind.

**Protocol:** plain Git over HTTPS, which works with GitHub, GitLab and any self-hosted Git server alike. SSH with a
pinned host key is the second transport. Provider adapters (GitHub and GitLab APIs) are optional add-ons for
later needs only: webhooks for faster refresh, and pull-request creation for the Git write path (M5).

**Credentials:** none for public repositories; otherwise a read-only token or deploy key per source.
- Write-only in the UI: never returned, never logged.
- Sealed in the existing Console PostgreSQL, like the native issuer's token custody.
- Least privilege is the source owner's job; the Console only checks the credential can read.

**Cache:** content-addressed by commit SHA, size-bounded, disposable. A commit's content never changes, so a cached
commit is safe to reuse, and nothing is served from a branch tip without resolving it first.

**Interface sketch** (internal, used by every consumer):

```
resolve(sourceId, ref)            -> { commit, resolvedAt, ref }
list(sourceId, commit, pattern)   -> [path]
read(sourceId, commit, path)      -> bytes (size-limited)
status(sourceId)                  -> { reachable, lastCommit, lastError, trust }
```

Consumers declare their own metadata kinds: the App Catalog reads `openkubes-app.yaml`; Skills read `skill.yaml`.
The connector knows nothing about either.

## 2. Repository structure and metadata contract

**Minimal layout.** Discovery scans `apps/*/openkubes-app.yaml`; everything else is optional.

```
apps/
  argo-cd/
    openkubes-app.yaml      # required: the contract below
    values.yaml             # base values, in Git
    values-dev.yaml         # optional environment overlay
    README.md               # shown in the Console
  my-service/
    openkubes-app.yaml
    chart/                  # optional repository-local Helm chart
    values.yaml
skills/                     # later: Skills-as-Code in the same repository (optional)
```

**Contract** (`catalog.openkubes.io/v0alpha1`, kind `App`):

```yaml
apiVersion: catalog.openkubes.io/v0alpha1
kind: App
metadata:
  name: argo-cd                       # unique per source
  title: Argo CD
  description: Declarative GitOps continuous delivery
  categories: [gitops, platform]
  icon: icon.svg                      # optional, path in this directory
spec:
  chart:                              # exactly one of local or external
    external:
      repository: https://argoproj.github.io/argo-helm   # or oci://registry/path
      name: argo-cd
      version: 9.1.0                  # example
      digest: sha256:<archive or OCI manifest digest>     # required
    # local: {path: chart}            # repository-local chart at the same commit
  values: [values.yaml]               # applied in order; files in this directory
  environments:                       # optional; the user picks one, nothing else
    dev: [values-dev.yaml]
  install:
    releaseName: argo-cd
    namespace: argocd                 # fixed, or "selectable" for namespaced apps
    scope: Cluster                    # Namespaced | Cluster (CRDs, cluster roles)
  requires:
    kubernetes: ">=1.30"
```

**Rules:**
- Values come only from files in Git. The user may choose a target, a revision and a Git-defined environment; nothing
  else.
- Without a `digest`, an external chart is refused.
- Invalid metadata is shown per app, with the reason; it never blocks other apps.
- The contract is versioned (`v0alpha1`) and documented in `contracts/`, like the existing contracts.

## 3. App Catalog UI concept

One primary-navigation page **App Catalog**, with three tabs. Sources, the administration part, is visible to Super
Admins only.

A clickable UI concept with six screens (Catalog, App detail, Install with preflight, Deployments, Deployment detail
with upgrade diff and GitOps handover, Sources) accompanies this proposal for review. It uses example data only.

| Tab | Purpose | Main actions |
|---|---|---|
| **Catalog** | Browse apps from all sources: cards with name, source, chart kind (local or pinned external), scope (Namespaced or Cluster), latest revision, deployments | Search, filter by source, category and scope; open an app |
| **Deployments** | Every catalog deployment the user may see: app, cluster and namespace, mode, revision (tag and short SHA), status with observed time, who, when | Open: history, upgrade to another revision with a rendered diff, uninstall, hand over to GitOps (later) |
| **Sources** (Super Admin) | Registered repositories: URL, detected provider, access (public or credential set), default ref, last resolved commit, discovered apps, errors | Add, test, refresh, remove |

**App detail:** the README from Git; the source with its repository, path, revision and commit SHA; the chart with its
local path or external reference, version and digest; the values files, read-only with "Open in Git" links; the
environments; the requirements; existing deployments.

**Install flow** (a side panel in four steps):
1. **Target:** cluster, then namespace. Only targets where the user's access allows the install are selectable;
   others show why not.
2. **Revision:** a tag or a commit, always resolved and shown as a commit SHA. There is no floating "latest".
3. **Environment:** one of the Git-defined overlays, or base only.
4. **Preflight:** a server-side dry run with the user's own credential. It shows the objects to create or change,
   authorization problems before anything is applied, and warnings (cluster-scoped objects, Secrets generated by the
   chart, image references). Then **Install**.

Next to every values view: "To change configuration, change Git", with a link to the file.

**Reused components:** `DataTable`, `Drawer`, `Tabs`, `PageHeader`, `StatusBadge`, `StateMessage`, the add-on card, the
Read-only / Changes-state badges from the GitOps and Skills preview, and the design tokens.

## 4. Install from Git and continuous GitOps

| | **Install from Git** (MVP) | **GitOps-managed** (later) |
|---|---|---|
| Who acts | The Console, once, when a user asks | A reconciler (Argo CD), continuously |
| Credential | The requesting user's short-lived credential | The reconciler's own service account |
| Revision | An exact commit SHA chosen by the user | A ref the reconciler tracks (tag or branch), pinned by policy |
| Drift | Not corrected. Shown honestly as "not reconciled" | Detected and corrected by the reconciler |
| Upgrade | The user picks a newer revision, reviews the rendered diff, installs | A Git change; the reconciler applies it |
| Ownership | `console` | `gitops`: the Console refuses direct upgrade and uninstall (409) |
| Needs | Nothing installed on the target | A reconciler on or for the target |

**Ownership** follows the ADR-046 GitOps-optional amendment. Every deployment record and every applied object carries
`catalog.openkubes.io/managed-by: console|gitops`. Ownership moves only by an explicit, audited handover.

**Handover** (later): the Console creates an Argo CD `Application` from the same metadata, with the same repository,
path, values files, destination and revision policy. External charts use Argo CD's multi-source form, with the chart
from its repository and the values from Git. After Argo CD reports Synced and Healthy, the Helm release record is
retired without deleting resources, and ownership becomes `gitops`.

**Execution detail (MVP):**
- Helm runs in a **bounded worker process**, like the access-gateway workers: one operation, a time limit, no shell.
- The user's token lives in memory only and reaches Helm through the environment, never as an argument.
- Post-renderers and plugins are off. Chart hooks run with the same user credential.
- Helm keeps its own release record in the target namespace, which gives a familiar history and rollback.

**Status** comes from two sources, both existing or Console-internal:
- the Console deployment record: what was applied, by whom, at which commit, with which result;
- the workloads of the release from the existing read-only Resource inventory, matched by the standard Helm labels:
  Ready, Progressing, Degraded or Unknown, always with the observed time.

## 5. Argo CD: the first real use

1. A reference catalog repository holds `apps/argo-cd`: the upstream chart pinned by version and digest, values in
   Git (ClusterIP Service, OIDC optional), and a README.
2. **Bootstrap without a GitOps controller:** a Super Admin installs Argo CD from the catalog. Argo CD is a Cluster
   scope app (CRDs and cluster roles), so it uses the Super Admin's own credential. That works only where the cluster
   owner granted the Super Admin binding during access setup; the Console never grants it.
3. Qualify on a disposable kind cluster first. A shared environment follows only with founder approval.
4. **Then continuous GitOps:** hand Argo CD itself and further apps over to Argo CD (App-of-Apps from the same
   repository). The Console shows Argo CD's sync and health state.

## 6. GitOps and Skills-as-Code

- **One connector, three consumers.** App Catalog (`apps/`), GitOps (Argo CD `Application` sources, later the desired
  set of apps per cluster), and Skills (`skills/`, kind `Skill`, OK-270) share sources, credentials, trust, commit
  pinning and audit.
- **Skills can attach to apps:** an app can name a read-only verification skill, for example an Argo CD health check,
  that runs after an install.
- **One approval model, later:** state-changing skills and GitOps changes become Git changes (pull requests) through
  the provider adapters (M5), with the second-person approval bound to the commit (OK-270 Track B).

## 7. Trust, revisions, authorization, secrets and audit

**Repository trust:**
- Only sources registered by a Super Admin exist; there is no "install from any URL".
- TLS uses the system or a configured CA; SSH uses a pinned host key.
- Later, a per-source signature policy: only signed tags or commits from allowed keys may be deployed.

**Immutable revisions:**
- Every operation resolves its ref to a commit SHA once and deploys exactly that.
- External charts are verified against their digest before rendering.
- The record keeps the commit, the chart digest, the values files with their sha256, and the sha256 of the rendered
  manifest.

**Authorization:**

| Action | Who | Enforced by |
|---|---|---|
| Add, change, remove a source or its credential | Super Admin | Console role check |
| Browse the catalog and app details | Any signed-in user | Console |
| Install, upgrade, uninstall a Namespaced app | A user whose access allows it on that cluster and namespace (Editor) | R1 preflight with SelfSubjectAccessReview; then Kubernetes RBAC and the admission policies, evaluated on the user's own credential |
| Install a Cluster scope app | Super Admin with the owner-granted binding | Kubernetes RBAC |
| Hand over to GitOps (later) | Super Admin | Console and Argo CD RBAC |

The Console's checks only shape the UI. Kubernetes decides, and it decides fail-closed.

**Secrets (ADR-Platform-011 Secret Contract):**
- No plaintext secret values in Git. Charts reference existing Secrets (`existingSecret`) or generate random ones
  inside the cluster.
- The Console stores only manifest digests, never rendered manifests. It never logs values and never shows Secret data.
- Git credentials are write-only and sealed. User tokens are per operation, in memory, and expire within an hour.
- Encrypted secrets in Git (SOPS-style) or external secret stores are out of scope for the MVP.

**Audit:** every operation writes a deployment record and an audit event:
- who acted, the source, the commit and the chart digest;
- the target cluster and namespace, the mode and ownership;
- the preflight summary, the result and the Helm revision.

Evidence & Audit shows them next to the existing records.

## 8. Reuse and privilege boundaries

- **Observer and Producer: unchanged.** No new verbs or kinds in the MVP. Status reuses the inventory kinds that exist
  today. Helm release Secrets are never read.
- **Access Gateway: unchanged.** It stays read-only.
- **Native issuer:** reused to mint the user's own token for one operation, under the existing guards (at most one
  hour, API audience, anchor-bound). Using it inside the BFF instead of in a downloaded kubeconfig is a new use. It
  needs an **ADR-046 amendment** and an independent security review before M2.
- **The Console writer is not used.** It stays limited to assignment RoleBindings.
- **Also reused:** UAM and R1, the Resource inventory, Evidence & Audit, the existing Console PostgreSQL (new tables
  only), and the UI components above.

## 9. MVP and roadmap

| Step | Scope | Accepted when | Gate |
|---|---|---|---|
| **M0** | This proposal and the UI concept | Founder agrees on the design and the decisions below | Founder |
| **M1** | Git Connector (HTTPS, public or token), Sources tab, read-only Catalog and app detail; reference repository with `apps/argo-cd` | Register a source; pin a commit; discover Argo CD; show its chart, digest and values read-only; invalid metadata reported per app. No cluster access at all | Founder GO, normal review |
| **M2** | Install from Git for Namespaced apps: preflight, install, upgrade with diff, uninstall, deployment records, audit, status | On disposable kind: an Editor installs into their namespace; a Viewer and an unassigned namespace are refused by Kubernetes; the record matches the commit | ADR-046 amendment, security review, founder GO |
| **M3** | Cluster scope apps for Super Admins; Argo CD installed from the catalog | Argo CD Healthy on kind from a pinned chart digest; then a shared environment with approval | Founder GO |
| **M4** | Handover to GitOps: Argo CD `Application` from the metadata, `gitops` ownership, Argo CD status | A handed-over app is reconciled; direct upgrade is refused; status visible | Producer kind review, founder GO |
| **M5** | Git write path (pull requests via GitHub and GitLab adapters), signature policy, Skills on the same connector | A config change proposed from the Console lands as a reviewed pull request | Founder GO |

Each step is one or two small PRs, with its own tests and acceptance.

**M1 status (local branch, not merged or deployed):** implemented as the built-in add-on `app-catalog` (Preview).
Git Connector in `bff/gitConnector/` (Git smart HTTP protocol v2 in Node, since the runtime image has no `git`),
catalog, sources and HTTP in `bff/appCatalog/`, page in `src/addons/appCatalog/`, migration
`029_catalog_sources.sql`, contract in `contracts/catalog/v0alpha1/`, reference catalog staged in
`examples/app-catalog-reference/` (publication not approved). Sources need `catalog.sources.manage` (Local Super
Admins under the Security settings TOTP rule; OIDC Super Admins through their subject mapping). The chart does not
enable the add-on by default; enabling it needs `addOns.enabled` and `networkPolicy.extraEgress` naming only the Git
hosts (the egress policy is the boundary for private addresses, which sources may use). Readers choose among a
source's listed tags and branches; fetches run one at a time process-wide with a bounded queue. A stored token never
follows a source to another origin. Ships as Console app 0.1.4 with chart 0.1.4 (image and chart together): the chart
grants on the 029 tables, so it cannot run with an older image.

## 10. Decisions requested

1. **Execution identity:** the requesting user's own short-lived credential (recommended), instead of a new deployer
   identity with standing rights.
2. **Engine:** Helm in a bounded worker, keeping Helm's release history and rollback (recommended), instead of
   rendering and applying plain manifests.
3. **Contract and layout:** `apps/<name>/openkubes-app.yaml`, `catalog.openkubes.io/v0alpha1`, kind `App`.
4. **Configuration choice:** Git-defined environments only, plus target selection (recommended). No free-form values.
5. **Reference catalog:** a new public repository with Argo CD as the first app. Installations register their own
   private sources next to it.
6. **Next step:** M1 only. M2 starts after the ADR amendment and the security review.

## Non-goals

A Helm values editor; installs from arbitrary URLs; a new controller or database; secrets in Git; replacing Argo CD or
Flux; changes to the Observer, the Access Gateway or the Console writer.
