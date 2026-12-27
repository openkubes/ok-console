# Console v1.2.4 · G2 remediation matrix

**Status:** submitted for independent Codex G2 re-review (2026-12-27). Architecture and documentation corrections only:
no implementation, migration, RBAC change, live change, merge or publication.

**Inputs:** Codex G2 review of ok-console#366 at `ebde325` and openkubes#648 at `25c4158` (PR comments and the complete
review record), founder decisions of 2026-12-27 (D3 Helm v4.3.3 approved).

**Documents:** M = [app-catalog-m2.md](app-catalog-m2.md), P = [console-v1.2.4-plan.md](console-v1.2.4-plan.md),
ADR = [ADR-046 amendment](https://github.com/openkubes/openkubes/blob/adr/046-amendment-app-catalog-m2/architecture/decisions/ADR-Platform-046-amendment-app-catalog-lifecycle.md)
and ADR-046 §4 (openkubes#648).

Status values: **Addressed** (resolved in the documents), **Decision** (needs a founder decision), **Limit** (disclosed,
accepted residual), **Separate** (tracked outside v1.2.4).

## WP01 · App Catalog M2 (High)

| ID | Finding | Resolution | Where | Status |
|---|---|---|---|---|
| H1 | Native resolution prefers the shared Super Admin account; need a Developer-only resolver pinned to actor, tenant, cluster UID, SA UID, rechecked at execution; fail closed | Developer-only resolver skips the Super Admin mapping, refuses ambiguous (Console + file) and missing mappings; pins actor, tenant, environment, cluster UID, enrollment, SA name and UID; re-checks session, CSRF, eligibility, assignment, registration fence and SA UID at confirmation | M §6; ADR decisions 1–2 | Addressed |
| H1 | Request 600 s explicitly; check actual issued lifetime and remaining budget including cleanup | `expirationSeconds: 600`; verify `exp − iat`, `status.expirationTimestamp`, remaining ≥ Helm 4 min + rollback 4 min + cleanup ≤ 60 s; record requested and actual | M §5, §6 | Addressed |
| H1 | Journal before mint; clean by UID on every exit; retry after interruption; never infer immediate revocation from DELETE | Start event before the anchor; UID-precondition delete on every exit; `cleanup_required` retried by the existing anchor reconciler; "deleted" and "observed absent" recorded separately; no "revoked" claim; residual window bounded by expiry | M §6, §10; ADR decision 1 | Addressed; asynchronous invalidation is a Limit |
| H1 | Separate user-token issuance from issuer renewal; anchor write occurs even on preflight | Separate mint function; preflight anchors journaled the same way | M §2, §6 | Addressed |
| H2 | The final CLI call renders again; a hash excluding Secret contents cannot guarantee identical writes; need an enforceable final comparison or a founder-approved narrower contract | **Final-write guard:** render once credential-free; Helm installs a generated *confirmed chart* that emits the confirmed manifest verbatim; its digest is re-verified before Helm and the release manifest after Helm. **Plus** restricted contract: no Secret objects, no hooks except `test` (stripped), no `lookup` | M §7.2, §8 | Addressed in design; **D8 needs founder approval** |
| H2 | Bind an expiring single-use confirmation to actor, target, action, source/app, immutable inputs, full private output and observed release state; no bare client digest | Private plan in BFF memory only, random 128-bit ID, 10 min, single use, bound to all listed fields plus SA UID, confirmed chart digest, observed release state and object UIDs | M §8 | Addressed |
| H2 | Separate credential-free fetching from Kubernetes execution; limit external hosts, redirects, dependencies, extraction | Phase A (no credential) for Git, chart fetch and rendering; BFF fetcher: contract host only, no cross-host redirect, 10 MiB cap, anonymous, digest-verified archive or OCI manifest and layer; no dependency fetch | M §4, §5 | Addressed |
| H2 | Do not promise that dry run equals admission at execution | Dry run is advisory and labelled so | M §7.1, §8 | Addressed |
| H3 | Helm merges labels; compare trusted recorded revision and content with the actual release; check live object identity and ownership before change, delete and recovery; reject missing, replaced, drifted or ambiguous targets | Ownership from the Console record: revision, status, manifest digest, object UIDs and Helm ownership annotations must match; labels are hints only | M §9 | Addressed |
| H3 | Separate install and upgrade; include existing hooks and deletion policies; hook deletion can precede creation | Install only when no release (any state) and no rendered object exists; upgrade only on a verified owned release; no hooks in M2 releases (restricted contract), so no hook deletion ordering | M §7.2, §9 | Addressed (D8) |
| H3 | Document residual races with concurrent external writers; reject unsupported cases | Residual race documented; detected by Helm guards and post-verification → `NeedsAttention` | M §9 | Limit (disclosed) |
| H4 | A user may edit two namespaces; RBAC cannot enforce the selected one | Every write and deletion constrained by construction: confirmed chart contains only target-namespace objects; deletions only from the verified previous manifest | M §7.1, §8 | Addressed |
| H4 | Check exact API group/resource, target, Pod templates, StatefulSet and generic ephemeral PVC creation; keep Editor unchanged | Group/resource via discovery against the `EDITOR_RULES` allowlist; namespace; Pod templates refuse `volumeClaimTemplates` and `volumes[].ephemeral`; Editor unchanged | M §7.1, §7.3 | Addressed |
| H4 | Do not expose unrestricted rendered YAML, lookup results, NOTES or errors; safe field-level diff | Safe field-level preview of Git-derived content; no Secret objects, no lookup, no NOTES, errors mapped to codes | M §8, §13 | Addressed |
| H4 | Helm stores release contents in namespace Secrets; limit the no-storage claim; exclude secret-bearing inputs | Claim limited to Console records; Helm release Secrets stated; secret-bearing inputs excluded from the supported workflow | M §10, §13 | Addressed |
| H5 | INSERT-only operations cannot supply the specified history; define a scoped, sanitized read path with tenant, cluster, namespace authorization; R1 checks specific resources | INSERT-only start/outcome events plus a mutable deployments table; read path scoped by tenant and R1 `list apps/deployments` in that cluster and namespace; sanitized fields | M §10 | Addressed |
| H5 | Durable start/outcome events, committed conditional ownership of transitional state, recovery even if restart occurs before timeout | Conditional committed claim; process-local running set; any transitional record not running here is recovered on start and on read/claim; no timeout | M §11, §12 | Addressed |
| H5 | Re-read Helm status and revision after failure; rollback creates another revision; never assume rollback or uninstall succeeded | Observed state recorded after every failure; rollback recognised as a new revision with manifest comparison; uninstall verified by absence | M §12 | Addressed |
| R2 | M1 reuse is partial: incomplete trees, path escapes, canonical tree binding, values order, chart identity, archive and OCI verification, no implicit dependencies, moving refs vs commits, sample images by digest, no publisher authentication | Canonical tree with no skipped entries and no escapes; tree SHA and ordered values bound; archive/manifest+layer verification; vendored subcharts only; pinned commit vs stale plan distinguished; images by digest; publisher authentication disclosed | M §2, §4, §13 | Addressed; publisher authentication is a Limit |
| R3 | Private plan integrity and expiry incl. Secret changes; raw values out of browser and audit; no public hash of low-entropy secrets; bounded reads and output; previous manifests and delete privileges; preflight cannot predict everything | Plan in memory, bound and expiring; no Secrets in the contract, so no secret is ever hashed; bounded fetch, render and output; previous manifest verified and included in the dry run and deletion scope | M §4, §5, §8, §10, §13 | Addressed |
| R4 | Status matching by namespace + kind/name and ownership; Unknown for missing, stale or truncated inventory; record rejected preflights safely | Status from recorded manifest objects; Unknown otherwise; `preflight_rejected` events, visible to actor and Super Admins | M §10 | Addressed |
| D3 | Helm v4.3.3 with per-architecture checksums, explicit apply/wait semantics, tested target matrix; per-phase timeout; budget below expiry; rollback may fail; skew 1.34–1.37; chart floor distinct | Pinned v4.3.3 with both SHA256; `--server-side=true --wait=legacy --rollback-on-failure --timeout 4m`; uninstall `--wait=legacy --cascade=foreground` + absence check; per-phase timeout; budget; rollback failure handled; targets 1.34–1.37, chart floor unchanged | M §5, §12 | Addressed (D3 approved); **D9 target range needs founder decision** |

## ADR-046 amendment (openkubes#648)

| ID | Finding | Resolution | Status |
|---|---|---|---|
| A1 | Decisions 1–2: Developer-only identity; verify actual 600 s maximum and remaining lifetime; journal anchors, delete by UID, keep cleanup-required state, confirm invalidation separately | Decisions 1–2 rewritten to the M §6 contract | Addressed; asynchronous invalidation is a Limit |
| A2 | Decisions 3–5: distinguish authenticated reads and temporary anchor writes from app mutations; constrain every write and deletion to target and confirmed content incl. previous objects and hooks; ownership beyond labels; limits of concurrent external mutation | Decisions 3–5 rewritten: read and anchor operations separated from app mutations; confirmed chart; ownership from the record; residual race stated | Addressed (D8) |
| A3 | Decision 6: durable operation ID with actor, target, SA UID, revisions, result; anchor names are not Kubernetes audit fields; test attribution separately; separate RBAC negatives from Console-only checks | Operation ID is the Console correlation key; token `jti` recorded; Kubernetes-side correlation by credential ID where the API server records it, otherwise by ServiceAccount and time window; RBAC negatives separated (M S7) | Addressed |
| A4 | Policy follow-up: direct PVC writes absent; controller-created claims are expected behaviour; document direct vs effective; M2 refuses claim-generating templates incl. generic ephemeral volumes; no preset or admission changes | ADR-046 §4 states direct and effective behaviour; M2 refuses both template kinds; tracked as **Jira OK-273** | Addressed / Separate |

## WP02 · F06 (Medium)

| ID | Finding | Resolution | Where | Status |
|---|---|---|---|---|
| W2-1 | Gate both VM header and selector before local or remote reads | BFF ignores both while off or unknown, before any read | P §3 | Addressed |
| W2-2 | Clear stale data on off; fail closed while unknown; refresh other sessions | Client clears cached VM data; unknown = off on client and server; background refresh and focus re-read; BFF authoritative | P §3 | Addressed |
| W2-3 | Explicit MFA: fresh local TOTP, verified OIDC step-up or deny; Security settings permit password-only | Local: fresh TOTP in the request, always; password-only or no authenticator refused; OIDC: 428 until verified step-up exists | P §3 | Addressed; OIDC Super Admins cannot switch it (Limit) |
| W2-4 | Super Admin plus dedicated permission, revision check, atomic audit | Required; revision 409; row and audit in one transaction | P §3 | Addressed |
| W2-5 | Preserve the default across upgrades; second upgrade preserves on | Database-only setting, missing row = off; preserved by later upgrades | P §3, §5 | Addressed |
| W2-6 | Tests: stale tabs, concurrent changes, failed read, missing row, fresh/replayed auth, audit, restart, second upgrade, header-only requests, Local/Pull/Outbound, remote-only KubeVirt, limited/denied users | Acceptance criteria A1–A8 | P §3 | Addressed |
| W2-7 | Qualify "always offered" in `docs/development/workflow.md` as v0.1.5 behaviour | Wording qualified | `docs/development/workflow.md` | Addressed |

## WP03 · Version display (Medium)

| ID | Finding | Resolution | Where | Status |
|---|---|---|---|---|
| W3-1 | Runtime ENV is replaceable; read an image-baked release marker | `/app/release.json` written at build only from the release argument; no environment variable read | P §4 | Addressed |
| W3-2 | Compare package version and verify tag/chart/appVersion alignment in the release build | Release workflow checks tag = chart version = appVersion = package version; BFF checks marker = package version | P §4 | Addressed |
| W3-3 | Separate isolated release-path fixtures from development builds; keep the verified image digest as the trust boundary | Isolated release-path fixture in G4b; signed image digest stated as trust boundary | P §4 | Addressed |
| W3-4 | Test missing, mismatched, prerelease and overridden metadata, collapsed navigation, unchanged Preview badges, upgraded footer | V1–V8 | P §4 | Addressed |

## Qualification and release (Medium/Low)

| ID | Finding | Resolution | Where | Status |
|---|---|---|---|---|
| Q1 | Restricted team-c; pinned commit vs stale plan; rollback to prior content at a new revision; isolate S11 from S12; audit correlation without anchor field; both environments; fresh/stale approval; replay; revoked assignment; multi-namespace Editor; delete denial; drift; timeout; rollback failure; early restart; missing audit; safe preview and logs; Viewer denial at Secret read; HTTPS and OCI separately; upstream chart needing permissions as a negative; GitOps objects untouched | Scenario S1–S23 rewritten accordingly | M §16 | Addressed |
| Q2 | A blanket Kubernetes denial in S-3 is unprovable | S-3 rewritten: Console constraint for every write; RBAC negatives only for what Editor lacks | M §17 | Addressed |
| Q3 | G5 must prove fresh install and direct v0.1.5 → v1.2.4 with both migrations and preserved baseline state; defaults and configured upgrades separately; repeat upgrade; downgrade claims | Mandatory G5 list | P §5 | Addressed |
| Q4 | Migration integration: 031 then 032, each standalone from 030, explicit lists, grants and tests | Stated | P §5; M §14 | Addressed |
| L1 | Reference catalog: name, Apache-2.0, podinfo only, dev/prod, protected branch, signed tags against trusted signer, instance label, local HTTPS fixture, catalog tags distinct from Console versions | Updated proposal | P §9 | Addressed; creation needs separate approval |

## Open decisions and disclosed limits

| # | Item | Owner |
|---|---|---|
| D8 | Approve the restricted chart contract for M2 (M §7.2) | Founder, before G3 |
| D9 | Approve M2 lifecycle only on Kubernetes 1.34–1.37 targets (M §5) | Founder, before G3 |
| L-1 | Token invalidation after anchor deletion is asynchronous; bounded by 600 s expiry | Disclosed |
| L-2 | Residual race with concurrent external writers between final check and Helm write; detected, not prevented | Disclosed |
| L-3 | No publisher authentication beyond Super Admin source registration and commit pinning; no Git signature verification | Disclosed |
| L-4 | OIDC Super Admins cannot switch the VM setting until a verified OIDC step-up exists | Disclosed |
| L-5 | Helm release records reference the generated confirmed chart (original name and version, empty values); `helm get values` is empty by design | Disclosed |
| S-1 | Controller-created PVCs vs read-only PVC intent of the Editor preset (kubectl path) | Separate: Jira OK-273 |
