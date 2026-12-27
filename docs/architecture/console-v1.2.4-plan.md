# OpenKubes Console v1.2.4: GitOps App Catalog, F06 and release version display

**Status:** G2 remediation round 2 for independent re-review (2026-12-27). G2 re-review: WP02 GO, WP03 GO, WP01 and
ADR-046 NO-GO (four High findings, answered here and in [app-catalog-m2.md](app-catalog-m2.md)); findings and resolution
in [console-v1.2.4-g2-remediation.md](console-v1.2.4-g2-remediation.md). D8 and D9 accepted by the founder. Architecture only: no
implementation, migration, merge, publication, repository creation or deployment is authorized.
**Release:** Console application v1.2.4 and Helm chart v1.2.4, published together. Previous accepted baseline: v0.1.5.
No v0.1.6 or v0.2.0. Console and BYOH keep independent releases.

## 1. Baseline (G0)

| Item | Value |
|---|---|
| Source | `main` = tag `console-v0.1.5` = `c6be360` ("Release Console and Helm chart 0.1.5") |
| Chart | `deploy/helm/openkubes-console` version 0.1.5, appVersion 0.1.5; Producer subchart 0.9.0 |
| Published | Release `console-v0.1.5` (publish-release run 52110917155); image index `sha256:d6fb9bdc…`; chart `sha256:d22b8c41…` |
| Included | App Catalog M1 (#360, disabled Preview add-on), Local Cluster native access (#363), Pull routes (#362), F01–F04 (#364, #365) |
| Last migration | `030_native_local_binding.sql` |
| Acceptance | Founder Acceptance PASS on the DEV installation (recorded in the evidence store); standard `helm upgrade` to 0.1.5: revision 6, deployed, 18 s (founder-reported) |

## 2. Work packages

| WP | Scope | Document | Worktree and PR |
|---|---|---|---|
| WP01 | App Catalog M2: Git-backed lifecycle of namespace-scoped apps | [app-catalog-m2.md](app-catalog-m2.md) | own |
| WP02 | F06: Show Virtual Machines, default off | §3 | own |
| WP03 | Console release version display | §4 | own |

The three are independent; they meet only in the release qualification (G5). Reserved migration numbers: **031 WP02**,
**032 WP01**. WP03 needs none.

## 3. WP02: F06 Show Virtual Machines

**Requirement (OK-272 F06):** a persistent, Console-wide, admin-only Settings toggle "Show Virtual Machines", default
off. On shows the Virtual Machines entry regardless of hosting topology, including remote KubeVirt clusters. No RBAC or
inventory collection changes. Test persistence and authorization.

**Today (v0.1.5):** Virtual Machines is always in the navigation and on its direct route; the cluster detail tab and the
page show data, empty, denied or unavailable states. The BFF serves VM rows on `GET …/overview` when the request carries
the VM header and `vmClusterId` (`bff/app.mjs` 439–479). Collection is a separate opt-in per cluster (observer
`vmInventory.namespaces`, Pull route `vmInventory`). R1 keeps only VMs the user may list.

**Design:**
- **Persistence (D2):** migration 031 (reserved, not written at G2) adds `ok_console.platform_settings` (one row:
  `show_virtual_machines boolean not null default false`, `revision`, updated by, updated at) and
  `ok_console.platform_settings_audit` (actor, method, previous and new value, revision, correlation ID). A missing row
  means off.
- **Write:** `PUT /api/console/v0/settings/platform`, CSRF, JSON with `revision`. Requires all of:
  - Super Admin role **and** the dedicated permission `platform.settings.manage`;
  - **Local:** a fresh TOTP code in the same request, always, independent of the Local TOTP policy. A Super Admin
    without an enrolled authenticator, or a password-only session, is refused (`403 MFA_REQUIRED`). This is stricter than
    Security settings, which allow password-only changes while TOTP is disabled;
  - **OIDC:** refused (`428 FEDERATED_REAUTHENTICATION_REQUIRED`) as for Security settings today, until a verified OIDC
    step-up (fresh `auth_time` with MFA `amr`) exists. OIDC Super Admins use a Local Super Admin for this switch;
  - `revision` equal to the stored one (`409 PLATFORM_SETTINGS_CHANGED` otherwise).

  The row update and its audit row are written in **one transaction**.
- **Read:** `GET /api/console/v0/settings/platform` for any signed-in user (`platform.read`).
- **Server-side enforcement (authoritative):** every VM request (header or `vmClusterId` present) reads the setting
  from the database, with no cache, so an ON cached on one replica cannot outlive OFF written on another. While it is off **or unknown** (missing row means off; read error means off), the overview
  handler ignores both the VM header and `vmClusterId` **before any local or remote read** and returns no VM section.
  No VM data leaves the BFF while off.
- **Client:** unknown means off (fail closed). On off: the navigation entry and the cluster detail tab disappear, a direct
  `#/virtual-machines` lands on Overview, the page hook and the cluster-detail hook send no VM request, and cached VM data
  is cleared. Other open sessions pick up changes on their next background refresh and on focus; the BFF already
  refuses VM data in the meantime.
- **On:** exactly the v0.1.5 behaviour for every registered cluster (Local, Pull, Outbound), including clusters where only
  a remote cluster runs KubeVirt.
- **Unchanged:** collection settings, R1 VM filtering, Viewer/Editor rules, the VM contract.
- **UI:** a "Display" section in Settings with one switch, its last change (who, when), and the TOTP prompt.

**Upgrade (D1):** the setting lives only in the Console database. After upgrading from v0.1.5 it is off (no row) until a
Super Admin switches it on; once on, every later upgrade and restart preserves it, because Helm does not touch it. The
release notes say so.

**Acceptance criteria**
- A1 Fresh install and upgrade from v0.1.5: off; no VM entry, route, tab or request; the BFF returns no VM section even for
  a request with the VM header and `vmClusterId`.
- A2 Switched on by a Local Super Admin with fresh TOTP: the entry appears for users who may see VMs; persists across
  restart and a second Helm upgrade.
- A3 Refused: non-Super-Admin; Super Admin without the permission; password-only or no-authenticator Local Super Admin;
  replayed or wrong TOTP; OIDC Super Admin (428); stale revision (409).
- A4 Every change has an audit row written atomically with it; a failed audit write fails the change.
- A5 With it on, VM rows equal v0.1.5 for the same data and user on Local, Pull and Outbound, including a remote-only
  KubeVirt cluster; limited and denied users see what R1 allows.
- A6 Off after on: stale tabs stop showing VMs on the next refresh; the BFF refuses immediately, also on another replica;
  cached data cleared. Requests with the header alone or the selector alone get no VM section while off.
- A7 Settings read failure or missing row: off on client and server.
- A8 No change to RBAC, R1, collection values or the VM contract (diff review); producer collection unchanged.

**Effort:** 3–5 days including tests.

## 4. WP03: Console release version display

**Requirement:** a permanent, unobtrusive line at the bottom of the navigation: **OpenKubes Console v1.2.4**, derived
from authoritative release metadata; no hardcoded version; no suffixes; development builds never look like releases; no
new service or dependency; correct after a standard Helm upgrade.

**Today:** the image carries only `VCS_REF` (OCI revision label) and copies `package.json` (`Dockerfile` line 38).
`main` carries the last release's number between releases, so `package.json` alone does not prove a release. The release
workflow verifies tag `console-v<version>` against the chart version (`publish-release.yaml` 58–61) and refuses an
existing version.

**Design (immutable, verifiable):**
1. **Release workflow (only place that creates a release marker):** verify that the tag version equals `Chart.yaml`
   `version`, `Chart.yaml` `appVersion` and `package.json` `version`; then pass one build argument
   `OK_CONSOLE_RELEASE=${VERSION}`.
2. **Image:** the Dockerfile writes the marker into the image at build time, `/app/release.json` =
   `{"version": "<VERSION>", "revision": "<VCS_REF>"}`, only when the argument is set, and adds the label
   `org.opencontainers.image.version`. The file is part of the image layers (read-only root filesystem); no runtime
   environment variable is read for the version.
3. **BFF:** at start, reads `/app/release.json`. It accepts the version only if it is plain `MAJOR.MINOR.PATCH` (no
   prerelease or build suffix) and equals the image's `package.json` version; otherwise `release = null`. The value is
   added to the existing installation document injected into `index.html` (`bff/installation.mjs`). No new endpoint.
4. **UI:** the navigation footer shows `OpenKubes Console v<release>`; with `null` it shows `OpenKubes Console ·
   Development build`. Collapsed sidebar: hidden, available as a tooltip. Feature Preview badges unchanged.
5. **Trust boundary:** the signed, published image digest. Anyone can build an image with the argument; only the release
   workflow publishes signed images. Verification of a running installation is "image digest equals the signed release
   digest", which the release record already lists.
6. **Helm:** nothing new; the release chart pins the image by digest, so an upgrade changes image and footer.

**Acceptance criteria (G4b)**
- V1 Release-path fixture build (isolated, unpublished, marker 1.2.4, `package.json` 1.2.4): footer exactly
  `OpenKubes Console v1.2.4`.
- V2 Ordinary CI, local and preview builds: no marker, "Development build".
- V3 Missing marker, mismatched version, prerelease marker (`1.2.4-rc.1`), malformed file: "Development build".
- V4 An environment variable `OK_CONSOLE_RELEASE` set through Helm values has no effect.
- V5 No version literal in frontend sources (test guard); Preview badges unchanged; tooltip in collapsed navigation.
- V6 Release workflow refuses tag, chart version, appVersion or package mismatch (workflow test).
- V7 After `helm upgrade` from v0.1.5 to the candidate the footer appears; after a further image change it follows.
- V8 No new endpoint, service or runtime dependency.

**Effort:** about 1 day.

## 5. Release and upgrade

- **Version alignment:** the release commit sets `package.json` 1.2.4 and `Chart.yaml` version and appVersion 1.2.4; tag
  `console-v1.2.4` runs the release workflow (with WP03's alignment check and build argument). Tags, image tags and chart
  versions 1.2.4 do not exist yet.
- **Migrations:** 031 (WP02) and 032 (WP01) are independent and additive; each PR works standalone from 030; the chart
  applies them in numeric order (`templates/deployment.yaml` 116, 132–144). The explicit lists (`scripts/dev/okdev.sh`,
  `bff/security/migrations.integration.test.ts`, `bff/security/localIdentity.integration.test.mjs`) and grants
  (`files/runtime-roles.sql`) are reconciled at integration.
- **Direct upgrade v0.1.5 → v1.2.4 (mandatory G5 acceptance):** Helm has no version-order constraint and the chart only
  `kubeVersion >=1.27`; no value is renamed or removed. G5 must show on kind, with defaults and with a configured
  installation separately:
  1. fresh zero-values install of the candidate;
  2. install of the **published** v0.1.5, then direct standard `helm upgrade` to the candidate; both migrations applied;
  3. preserved PVC and data, identities, access assignments, catalog source credentials, Secrets, registrations, and
     Local, Pull and Outbound observations without re-enrollment;
  4. retest F01–F04, Native Access, App Catalog M1 (disabled and enabled), VM setting off then on with 22 fixture VMs in
     eight namespaces, release footer `OpenKubes Console v1.2.4`, Helm values unchanged;
  5. a repeat upgrade preserves the VM setting and data;
  6. downgrade claims verified separately (settings visibility, lingering catalog releases, interrupted operations).
- **Downgrade:** to v0.1.5 with the previous values; new tables stay unused. The migration 017 recovery boundary from
  v0.1.4 still applies to older pairs.
- **Naming:** BYOH also has a v1.2.4. Release notes, tags and documents always say "Console v1.2.4". Catalog tags never
  use Console version numbers.

## 6. Gates

| Gate | Scope | Status |
|---|---|---|
| G0 | v0.1.5 baseline reconciled | Reconciled (§1) |
| G1 | This plan, M2 architecture, ADR-046 amendment | Accepted for G2 handoff |
| G2 | Independent Codex architecture and security review | Re-review 2026-12-27: WP02 GO, WP03 GO; WP01 and ADR NO-GO; round 2 remediation submitted |
| G3 | WP01 implementation and independent qualification | Not authorized |
| G4 | WP02 implementation and qualification | Not authorized |
| G4b | WP03 implementation and lightweight acceptance (D6) | Not authorized |
| G5 | Combined v1.2.4 release qualification including upgrade from v0.1.5 | — |
| G6 | Founder acceptance on DEV and release approval | — |

## 7. Founder decisions (2026-12-27)

| # | Decision | Status |
|---|---|---|
| D1 | VM visibility stays off after upgrade until a Super Admin enables it | Approved |
| D2 | Dedicated platform-settings table and permission, separate from Security settings | Approved |
| D3 | Helm for the embedded CLI | **Approved: Helm v4.3.3**, pinned with per-architecture SHA256 ([M2 §5](app-catalog-m2.md#5-helm-execution)) |
| D4 | Every lifecycle operation uses the requesting user's own Kubernetes ServiceAccount | Approved |
| D5 | Existing Editor permissions unchanged; no privilege expansion; unsupported chart requirements documented ([M2 §7.3](app-catalog-m2.md#73-unsupported-chart-requirements-documented-d5)) | Approved |
| D6 | WP03 gets its own lightweight acceptance gate G4b | Approved |
| D7 | Public Git-backed OpenKubes reference catalog, initially podinfo only | Approved in principle; creation and publication need separate approval (§9) |
| D8 | Restricted chart contract for M2: no Secret objects, no hooks except `test` (stripped), no `lookup`, no undeclared dependencies, no claim templates ([M2 §7.2](app-catalog-m2.md#72-restricted-chart-contract-d8-accepted)) | **Accepted** (founder, 2026-12-27); M2 uses it together with the final-write guard |
| D9 | M2 lifecycle only on Kubernetes 1.34–1.37 targets (Helm v4.3.3 skew), refused elsewhere ([M2 §5](app-catalog-m2.md#5-helm-execution)) | **Accepted** (founder, 2026-12-27) |

## 8. Regression risks

- WP02 changes a default: VM users lose the entry after upgrade until it is switched on (D1, release notes).
- WP02 touches `App.tsx` navigation and its tests; WP01 touches the App Catalog add-on; WP03 touches the sidebar
  footer. Expected conflicts are small; rebase order is set at G5.
- WP01 adds the Helm binary and an emptyDir to the image and chart; image size and Trivy gate.
- **Tracked separately (not part of v1.2.4):** controller-created PVCs from StatefulSet `volumeClaimTemplates` and
  generic ephemeral volumes versus the read-only PVC intent of the Editor preset: Jira OK-273. No preset or admission
  change in v1.2.4; M2 refuses claim-generating templates.
- Migrations 031 and 032 are additive; both PRs must keep the migrations list and test selections consistent.

## 9. Reference application catalog (D7 proposal)

- **Repository:** `openkubes/ok-app-catalog` (public, Apache-2.0). Alternative: `openkubes/app-catalog`.
- **Structure** (the v0alpha1 contract, unchanged):

  ```
  README.md                    purpose, contract version, how to register it as a source
  LICENSE
  apps/podinfo/
    openkubes-app.yaml         local chart, values, environments dev and prod, Namespaced
    README.md
    values.yaml                restricted-ready defaults (non-root, no privilege escalation, drop ALL, RuntimeDefault)
    values-dev.yaml            1 replica
    values-prod.yaml           2 replicas
    chart/                     repository-owned chart: Deployment and Service only (Editor-installable)
  .github/workflows/validate.yaml
  ```

- **Validation in CI:** contract validation, `helm lint`, `helm template` for both environments, and the M2 contract
  and scope check (Editor allowlist, restricted contract); restricted admission under an Editor identity is verified in
  the Console qualification.
- **Versions:** repository tags `podinfo-v1`, `podinfo-v2`, … (never Console version numbers). Protected `main`,
  reviewed changes only, signed tags verified against a trusted signer list before tagging; the Console itself does not
  verify signatures in v1.2.4.
- **Labels:** the chart sets `app.kubernetes.io/name` and `app.kubernetes.io/instance` at the top level and in the Pod
  template (the M1 seed lacks the top-level instance label); images pinned by digest.
- **Seed:** `examples/app-catalog-reference/apps/podinfo` from ok-console plus a Service and the two environments. The
  Argo CD example stays out (cluster scope is out of v1.2.4).
- **Qualification does not depend on publication:** the negative cases (scope violation, bad image) and the external OCI
  variant live in a local test repository served on kind; the public catalog only carries the positive podinfo app.
- **Publication steps (each needs approval):** create the repository, push the seed, enable CI and protections, verify the
  signature and tag `podinfo-v1`, then link it from the Console documentation.

## 10. G2 findings and re-review

The G2 findings, their resolution and what remains open are tracked finding by finding in
[console-v1.2.4-g2-remediation.md](console-v1.2.4-g2-remediation.md).
