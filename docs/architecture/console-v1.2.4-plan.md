# OpenKubes Console v1.2.4: GitOps App Catalog, F06 and release version display

**Status:** G1 proposal (architecture only). No implementation, merge, publication or deployment is authorized.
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
| Acceptance | Founder Acceptance PASS on the DEV installation (recorded in the evidence store) |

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
page show data, empty, denied or unavailable states. Collection is a separate, existing opt-in per cluster (observer
`vmInventory.namespaces`, Pull route `vmInventory`). R1 keeps only VMs the user may list.

**Design (reuses the Security settings pattern):**
- **Persistence:** migration 031 adds `ok_console.platform_settings` (one row: `show_virtual_machines boolean not null
  default false`, revision, updated by, updated at) and `ok_console.platform_settings_audit` (actor, previous and new
  value, method, correlation id), modelled on `027_security_settings`. A missing row means off.
- **Write:** `PUT /api/console/v0/settings/platform` with CSRF, permission `platform.settings.manage` (Super Admin only,
  same fresh TOTP rule as Security settings; OIDC Super Admins through their subject mapping). Every change is audited.
- **Read:** `GET /api/console/v0/settings/platform` for any signed-in user (`platform.read`), read at start and after a
  change.
- **Off:** no Virtual Machines entry; a direct `#/virtual-machines` lands on Overview; no cluster detail tab; no VM
  request is sent (the page hook and the cluster-detail hook are both gated); the BFF ignores `vmClusterId` while off.
- **On:** exactly the v0.1.5 behaviour, for every registered cluster (Local, Pull, Outbound).
- **Unchanged:** observer and route collection settings, R1 VM filtering, Viewer/Editor rules, the VM contract.
- **UI:** a "Display" section in Settings with one switch and its last change (who, when).

**Upgrade behaviour:** after upgrading from v0.1.5 the entry is hidden until a Super Admin switches it on (decision D1).

**Acceptance criteria**
- A1 Fresh install and upgrade: off; no VM entry, route, tab or VM request.
- A2 A Super Admin switches it on; the entry appears for all users who may see VMs; survives a Console restart and a
  Helm upgrade (persistence).
- A3 Non-Super-Admins and Super Admins without fresh TOTP are refused (403) and see the switch read-only.
- A4 Every change creates an audit row with actor and values.
- A5 With it on, VM rows are identical to v0.1.5 for the same data and user (Local and a remote KubeVirt cluster).
- A6 No change to RBAC, R1, collection values or the VM contract (diff review).
- A7 Existing VM tests pass with the setting on; new tests cover off, direct route, both hooks and the BFF.

**Effort:** 3–5 days including tests (the v0.1.5 estimate for the persistent variant).

## 4. WP03: Console release version display

**Requirement:** a permanent, unobtrusive line at the bottom of the navigation: **OpenKubes Console v1.2.4**. Derived
automatically from authoritative release metadata; no hardcoded version; no suffixes; development builds must not look
like releases; no new service or dependency; correct after a standard Helm upgrade.

**Today:** the runtime image carries only `VCS_REF` (OCI revision label). `package.json` and `Chart.yaml` hold the version,
but `main` also carries the last release's number between releases, so it does not prove a build is a release. The
release workflow `publish-release.yaml` already verifies that the tag `console-v<version>` matches the chart version and
refuses an existing version.

**Design:**
1. **Authoritative source:** the verified release tag in `publish-release.yaml`. It passes one extra build argument,
   `OK_CONSOLE_RELEASE=${VERSION}`. No other build (CI verify, local, preview) sets it.
2. **Image:** `ARG OK_CONSOLE_RELEASE=""` → `ENV OK_CONSOLE_RELEASE` and label `org.opencontainers.image.version`.
3. **BFF:** at start, accept the value only if it matches `^\d+\.\d+\.\d+$` and equals the image's `package.json`
   version; otherwise `null`. Add `release` to the existing installation document that the BFF already injects into
   `index.html` (`bff/installation.mjs`). No new endpoint.
4. **UI:** the navigation footer shows `OpenKubes Console v<release>`; with `null` it shows `OpenKubes Console ·
   Development build`. In the collapsed sidebar the line is hidden and available as a tooltip. Feature Preview labels
   are unchanged.
5. **Helm:** nothing new. The release chart pins the image by digest, so an upgrade changes the image and the version.

**Acceptance criteria**
- V1 A release-built image shows `OpenKubes Console v1.2.4`; no suffix, no SHA.
- V2 CI, local and preview builds show "Development build", never a version.
- V3 A mismatch between build argument and `package.json` shows "Development build" (unit test).
- V4 No version string in frontend sources (lint/test guard).
- V5 After `helm upgrade` from v0.1.5 to the v1.2.4 candidate, the footer appears with v1.2.4; after a second
  candidate upgrade it changes accordingly.
- V6 No new endpoint, service or runtime dependency.

**Effort:** about 1 day.

## 5. Release and upgrade

- **Version alignment:** the release commit sets `package.json` 1.2.4 and `Chart.yaml` version and appVersion 1.2.4;
  tag `console-v1.2.4` runs the unchanged release workflow (plus WP03's build argument). Tags, image tags and chart
  versions 1.2.4 do not exist yet.
- **Direct upgrade v0.1.5 → v1.2.4 is supported:** Helm has no version-order constraint; the chart has none apart from
  `kubeVersion >=1.27`; the chart applies all migrations on every start and 031/032 are additive and idempotent;
  no value is renamed or removed. G5 proves it on kind: install the published 0.1.5, upgrade to the candidate, verify
  data, identities, connections, migrations, VM toggle off, version display, `app-catalog` still off.
- **Downgrade:** to v0.1.5 with the previous values; new tables stay unused. The migration 017 recovery boundary from
  v0.1.4 still applies to older pairs.
- **Naming:** BYOH also has a v1.2.4. Release notes, tags and documents always say "Console v1.2.4".

## 6. Gates

| Gate | Scope | Status |
|---|---|---|
| G0 | v0.1.5 baseline reconciled | Reconciled (§1) |
| G1 | This plan, M2 architecture, ADR-046 amendment | Proposed |
| G2 | Independent Codex architecture and security review | Pending |
| G3 | WP01 implementation and independent qualification | Not authorized |
| G4 | WP02 implementation and qualification | Not authorized |
| G4b | WP03 implementation and qualification | Not authorized (proposed gate) |
| G5 | Combined v1.2.4 release qualification including upgrade from v0.1.5 | — |
| G6 | Founder acceptance on DEV and release approval | — |

## 7. Decisions requested

- **D1 (WP02):** after upgrade, VMs hidden until a Super Admin switches them on (recommended, matches "default off"), or
  a one-time Helm seed value for existing VM installations.
- **D2 (WP02):** new `platform_settings` table and permission `platform.settings.manage` (recommended), or a column in
  the existing Security settings.
- **D3 (WP01):** Helm major version for the embedded CLI (Helm 4 current, or Helm 3), decided with Codex at G2.
- **D4 (WP01):** catalog operations always use the user's own Developer ServiceAccount, never the shared Super Admin
  identity (recommended).
- **D5 (WP01):** keep the Editor preset unchanged, so charts needing ServiceAccounts, Ingresses or PVCs are not
  installable in v1.2.4 (recommended), or widen the preset in a separate ADR-046 change.
- **D6 (WP03):** gate G4b for WP03, or fold WP03 into G4.
- **D7:** publication of the reference catalog repository (needed for S13 external variant only on kind; can stay a
  local Git server for qualification).

## 8. Regression risks

- WP02 changes a default: VM users lose the entry after upgrade until it is switched on (D1, release notes).
- WP02 touches `App.tsx` navigation and its tests; WP01 touches the App Catalog add-on; WP03 touches the sidebar
  footer. Expected conflicts are small; rebase order is set at G5.
- WP01 adds the Helm binary and an emptyDir to the image and chart; image size and Trivy gate.
- Migrations 031 and 032 are additive; both PRs must keep the migrations list and test selections consistent.
