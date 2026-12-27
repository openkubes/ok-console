# Console v1.2.4 · G2 remediation matrix

**Status:** round 2 submitted for independent Codex G2 re-review (2026-12-27). Architecture and documentation
corrections only: no implementation, migration, RBAC change, live change, merge or publication. Round 1 (below the
round 2 table) answered the first G2 review; round 2 answers the re-review. Where round 2 changes a round 1 resolution,
round 2 governs.

**Inputs:** Codex G2 review of ok-console#366 at `ebde325` and openkubes#648 at `25c4158` (PR comments and the complete
review record), founder decisions of 2026-12-27 (D3 Helm v4.3.3 approved).

**Documents:** M = [app-catalog-m2.md](app-catalog-m2.md), P = [console-v1.2.4-plan.md](console-v1.2.4-plan.md),
ADR = [ADR-046 amendment](https://github.com/openkubes/openkubes/blob/adr/046-amendment-app-catalog-m2/architecture/decisions/ADR-Platform-046-amendment-app-catalog-lifecycle.md)
and ADR-046 §4 (openkubes#648).

Status values: **Addressed** (resolved in the documents), **Decision** (needs a founder decision), **Limit** (disclosed,
accepted residual), **Separate** (tracked outside v1.2.4).

## Round 2 · G2 re-review findings (2026-12-27)

Input: Codex G2 re-review of #366 at `eb5aa0e` and #648 at `15e9e97` (combined NO-GO: WP01 and ADR-046 NO-GO, WP02 GO,
WP03 GO; no Critical findings). Line references in the "Finding" column are to the reviewed revisions.

| ID | Finding | Resolution | Where | Status |
|---|---|---|---|---|
| R2-H1a | Actual lifetime up to 3600 s accepted while 600 s promised; require actual ≤ 600 s, consistent response expiry, sufficient remaining time at launch; bound total execution including rollback | Actual `exp − iat` must be > 0 and ≤ 600 s; `status.expirationTimestamp` = `exp` ± 5 s; otherwise token discarded unused, anchor deleted, `overlong` recorded. Helm `--timeout 3m` per wait (operation and inherited rollback), hard process kill at 390 s (uninstall 210 s), post-verification ≤ 30 s; ≥ 450 s remaining required at Helm start | M §5, §6 steps 3–4; ADR decision 2 | Addressed |
| R2-H1b | Anchor creation and deletion assigned to the user's token, which cannot exist before its anchor; use the issuer for anchor operations and TokenRequest only, the personal token for target actions | Two-identity table: issuer (existing `credential-issuer` role) only creates and deletes the anchor and performs TokenRequest; personal token only for target reads, dry runs, Helm, verification and re-check; issuer never reads releases or app objects | M §2, §6; ADR decisions 2–3 | Addressed |
| R2-H1c | Preserve unknown-UID cleanup-required without deletion by name | Lost anchor create result → `cleanup_required` with unknown UID, never deleted by name, administrator cleanup (as `reconcileCluster` today) | M §2, §6 step 2 | Addressed |
| R2-H1d | Anchor absence and token rejection are distinct; pending-deletion window; test actual rejection, failed cleanup and overlong issuance | Never records "revoked" or "rejected"; window bounded by verified ≤ 600 s expiry; S24 measures time to actual rejection, failed cleanup, unknown UID, overlong and insufficient lifetime (fake API server) | M §6 step 7, S24 | Addressed; window is Limit L-1 |
| R2-H2a | Helm sorts documents and adds source comments; do not compare raw bytes with `helm get manifest` | Deterministic object-set digest: YAML documents parsed, identity (group, kind, namespace, name), RFC 8785 canonical JSON, sorted, SHA-256; same function for original rendering, confirmed chart rendering and `helm get manifest` | M §8.2 | Addressed |
| R2-H2b | Bind exact generated chart bytes separately from the parsed object set; verify generated output before execution; compare stored release on the same basis; reject duplicate identities | Confirmed chart digest (file bytes) and object-set digest bound separately; phase A renders the confirmed chart and must reproduce the digest before confirmation is offered; post-verification compares `helm get manifest` by object-set digest; duplicates refused | M §8.2, §8.3, §8.5 | Addressed |
| R2-H2c | Define original rendering semantics for upgrades (install mode; original revision and values not replayed) | `helm template` install semantics for installs and upgrades; values only from Git; non-deterministic functions frozen; preview shows exactly what is applied | M §8.1 | Addressed |
| R2-H2d | Document the stored chart as a snapshot with empty user values; test multi-document output, literal template text, empty `helm get values` | Disclosed (L-5); S2 checks multi-document output, literal `{{ }}` text and empty values; rendered output ≤ 256 KiB to stay below the release Secret limit | M §8.3, S2 | Addressed; snapshot is Limit L-5 |
| R2-H2e | Explicit no-hooks on all mutating commands including uninstall and inherited rollback; reject prior hooks; refuse keep policies or model retained resources | `--no-hooks` on install, upgrade (inherited by Helm's rollback) and uninstall; live release must have no hooks; `helm.sh/resource-policy` refused | M §5, §7.2, §9 | Addressed |
| R2-H2f | Validate original CRD directories too | Chart or vendored subchart with `crds/` refused | M §7.2 | Addressed |
| R2-H3a | In-place spec changes can preserve UID, annotations and Helm manifest; require drift checks on relevant managed fields | Server-side apply dry run (`dryRun=All`, no force) of each recorded object as its recorded Helm field manager: any conflict or resulting change outside server-managed metadata and status = drift (`409 CATALOG_RELEASE_DRIFTED`); controller writes count as drift | M §9 | Addressed |
| R2-H3b | Explicit absence for newly introduced objects; no silent adoption of new UIDs on update | Every newly introduced object must be absent at preflight and at the confirmation re-check; retained objects must keep recorded UIDs after Helm; any UID change → `NeedsAttention`, never adopted | M §8.5 step 7, §9 | Addressed |
| R2-H3c | No atomic exclusion of external writers; remove unconditional detection and never-modified promises; require exclusive operational ownership and NeedsAttention for observable conflicts or uncertainty; a stronger guarantee is beyond the CLI contract | Promises removed (S-5 now "does not start an operation on a release it observes as …"); exclusive operational ownership stated as an operating rule; observable conflicts → `NeedsAttention`; unobservable same-field writes and replacement before delete-by-name disclosed; stronger guarantee declared out of scope for the Helm CLI model | M §9, §17 S-5, §18; ADR decision 5 | Addressed; residual is Limit L-2 |
| R2-H5a | Restart loses plan and token; specify durable tenant and cluster scope, expected pending digest, resource identities and anchor UID, committed start with the claim | Claim and `operation_started` in one transaction carrying tenant, cluster UID, namespace, release, actor, SA, previous state, target revision, confirmed chart and object-set digests, identities to create/keep/delete, anchor name; `anchor_created` with UID committed before any token | M §10, §11 | Addressed |
| R2-H5b | On restart or ordinary history reads leave unresolved work in NeedsAttention; recheck only via an explicitly authorized personal action; never borrow reader, shared admin or issuer identity to inspect releases | Interruption → `NeedsAttention` from database facts only; history reads never touch the cluster; explicit `POST …/recheck` by a user with a valid personal mapping in that namespace, read-only, outcomes defined against the expected state; issuer only for anchor cleanup | M §10, §12; ADR decision 6 | Addressed; need for a human re-check is Limit L-6 |
| R2-H5c | Distinguish stale-plan abort from an executed failure | Outcome `aborted` (no Helm process, no app writes, record restored) vs `failed` / `failed_restored` / `needs_attention` once Helm started | M §8.5, §10, §12 | Addressed |
| R2-H5d | Match inventory by recorded identity and UID where available, otherwise avoid claiming ownership from name alone | Status by recorded identity and UID; name-only match shown "not verified" | M §10, F5 | Addressed |
| R2-Q1 | S11: from deployed 2, failed 3 then rollback 4; assert observed history and restored content | S11 rewritten: revision 3 failed, revision 4 deployed with revision 2 content, live image digest checked, record at 4 after digest comparison, outcome `failed_restored` | M §12, S11 | Addressed |
| R2-Q1b | Add explicit delete denial, timeout, same-UID drift, retained objects, GitOps-owned refusal; distinguish no app writes from anchor writes; uninstall verifies absence | S13 timeout and deadline kill, S15 GitOps release, S17 same-UID and controller drift, S18 pre-existing new object, S22 delete denial, S6 keep policy and `crds/`; "no app writes" defined; uninstall verifies absence by identity (S21) | M §16 | Addressed |
| R2-H4 | Validate CRD directories; trusted input excluding plaintext secrets is a precondition not inferable from kind; test ordinary config data, no raw values in audit; enforce archive paths and expanded-size bounds | `crds/` refused; precondition stated (M §4 item 8); S27 ConfigMap values only in preview; archive: regular files only, no escapes or links, ≤ 1,000 entries, ≤ 20 MiB expanded | M §4, §7.2, S6, S27 | Addressed; precondition is Limit L-7 |
| R2-W2 | A cached ON must not survive OFF on another replica; authoritative read for VM requests; test header alone and selector alone | Every VM request reads the setting from the database without cache; A6 extended | P §3 | Addressed (WP02 already GO) |
| R2-L1 | Tag inconsistency at P227: use `podinfo-v1` and verify signature before publishing | Publication steps now "verify the signature and tag `podinfo-v1`" | P §9 | Addressed |
| R2-D | D8 and D9 accepted; replace stale "Open" labels | Labels updated in M, P, ADR and this matrix | M status, §5, §7.2; P §7; ADR status | Addressed |

**For founder visibility (no new decision requested):** M §7.2 adds two refusals that implement D8's intent without
widening it: `helm.sh/resource-policy` annotations and `crds/` directories.

## Round 1 · WP01 · App Catalog M2 (High)

| ID | Finding | Resolution | Where | Status |
|---|---|---|---|---|
| H1 | Native resolution prefers the shared Super Admin account; need a Developer-only resolver pinned to actor, tenant, cluster UID, SA UID, rechecked at execution; fail closed | Developer-only resolver skips the Super Admin mapping, refuses ambiguous (Console + file) and missing mappings; pins actor, tenant, environment, cluster UID, enrollment, SA name and UID; re-checks session, CSRF, eligibility, assignment, registration fence and SA UID at confirmation | M §6; ADR decisions 1–2 | Addressed |
| H1 | Request 600 s explicitly; check actual issued lifetime and remaining budget including cleanup | `expirationSeconds: 600`; verify `exp − iat`, `status.expirationTimestamp`, remaining ≥ Helm 4 min + rollback 4 min + cleanup ≤ 60 s; record requested and actual | M §5, §6 | Addressed |
| H1 | Journal before mint; clean by UID on every exit; retry after interruption; never infer immediate revocation from DELETE | Start event before the anchor; UID-precondition delete on every exit; `cleanup_required` retried by the existing anchor reconciler; "deleted" and "observed absent" recorded separately; no "revoked" claim; residual window bounded by expiry | M §6, §10; ADR decision 1 | Addressed; asynchronous invalidation is a Limit |
| H1 | Separate user-token issuance from issuer renewal; anchor write occurs even on preflight | Separate mint function; preflight anchors journaled the same way | M §2, §6 | Addressed |
| H2 | The final CLI call renders again; a hash excluding Secret contents cannot guarantee identical writes; need an enforceable final comparison or a founder-approved narrower contract | **Final-write guard:** render once credential-free; Helm installs a generated *confirmed chart* that emits the confirmed manifest verbatim; its digest is re-verified before Helm and the release manifest after Helm. **Plus** restricted contract: no Secret objects, no hooks except `test` (stripped), no `lookup` | M §7.2, §8 | Addressed in design; D8 since accepted |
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
| D3 | Helm v4.3.3 with per-architecture checksums, explicit apply/wait semantics, tested target matrix; per-phase timeout; budget below expiry; rollback may fail; skew 1.34–1.37; chart floor distinct | Pinned v4.3.3 with both SHA256; `--server-side=true --wait=legacy --rollback-on-failure --timeout 4m`; uninstall `--wait=legacy --cascade=foreground` + absence check; per-phase timeout; budget; rollback failure handled; targets 1.34–1.37, chart floor unchanged | M §5, §12 | Addressed (D3 approved); D9 since accepted |

## Round 1 · ADR-046 amendment (openkubes#648)

| ID | Finding | Resolution | Status |
|---|---|---|---|
| A1 | Decisions 1–2: Developer-only identity; verify actual 600 s maximum and remaining lifetime; journal anchors, delete by UID, keep cleanup-required state, confirm invalidation separately | Decisions 1–2 rewritten to the M §6 contract | Addressed; asynchronous invalidation is a Limit |
| A2 | Decisions 3–5: distinguish authenticated reads and temporary anchor writes from app mutations; constrain every write and deletion to target and confirmed content incl. previous objects and hooks; ownership beyond labels; limits of concurrent external mutation | Decisions 3–5 rewritten: read and anchor operations separated from app mutations; confirmed chart; ownership from the record; residual race stated | Addressed (D8) |
| A3 | Decision 6: durable operation ID with actor, target, SA UID, revisions, result; anchor names are not Kubernetes audit fields; test attribution separately; separate RBAC negatives from Console-only checks | Operation ID is the Console correlation key; token `jti` recorded; Kubernetes-side correlation by credential ID where the API server records it, otherwise by ServiceAccount and time window; RBAC negatives separated (M S7) | Addressed |
| A4 | Policy follow-up: direct PVC writes absent; controller-created claims are expected behaviour; document direct vs effective; M2 refuses claim-generating templates incl. generic ephemeral volumes; no preset or admission changes | ADR-046 §4 states direct and effective behaviour; M2 refuses both template kinds; tracked as **Jira OK-273** | Addressed / Separate |

## Round 1 · WP02 · F06 (Medium)

| ID | Finding | Resolution | Where | Status |
|---|---|---|---|---|
| W2-1 | Gate both VM header and selector before local or remote reads | BFF ignores both while off or unknown, before any read | P §3 | Addressed |
| W2-2 | Clear stale data on off; fail closed while unknown; refresh other sessions | Client clears cached VM data; unknown = off on client and server; background refresh and focus re-read; BFF authoritative | P §3 | Addressed |
| W2-3 | Explicit MFA: fresh local TOTP, verified OIDC step-up or deny; Security settings permit password-only | Local: fresh TOTP in the request, always; password-only or no authenticator refused; OIDC: 428 until verified step-up exists | P §3 | Addressed; OIDC Super Admins cannot switch it (Limit) |
| W2-4 | Super Admin plus dedicated permission, revision check, atomic audit | Required; revision 409; row and audit in one transaction | P §3 | Addressed |
| W2-5 | Preserve the default across upgrades; second upgrade preserves on | Database-only setting, missing row = off; preserved by later upgrades | P §3, §5 | Addressed |
| W2-6 | Tests: stale tabs, concurrent changes, failed read, missing row, fresh/replayed auth, audit, restart, second upgrade, header-only requests, Local/Pull/Outbound, remote-only KubeVirt, limited/denied users | Acceptance criteria A1–A8 | P §3 | Addressed |
| W2-7 | Qualify "always offered" in `docs/development/workflow.md` as v0.1.5 behaviour | Wording qualified | `docs/development/workflow.md` | Addressed |

## Round 1 · WP03 · Version display (Medium)

| ID | Finding | Resolution | Where | Status |
|---|---|---|---|---|
| W3-1 | Runtime ENV is replaceable; read an image-baked release marker | `/app/release.json` written at build only from the release argument; no environment variable read | P §4 | Addressed |
| W3-2 | Compare package version and verify tag/chart/appVersion alignment in the release build | Release workflow checks tag = chart version = appVersion = package version; BFF checks marker = package version | P §4 | Addressed |
| W3-3 | Separate isolated release-path fixtures from development builds; keep the verified image digest as the trust boundary | Isolated release-path fixture in G4b; signed image digest stated as trust boundary | P §4 | Addressed |
| W3-4 | Test missing, mismatched, prerelease and overridden metadata, collapsed navigation, unchanged Preview badges, upgraded footer | V1–V8 | P §4 | Addressed |

## Round 1 · Qualification and release (Medium/Low)

| ID | Finding | Resolution | Where | Status |
|---|---|---|---|---|
| Q1 | Restricted team-c; pinned commit vs stale plan; rollback to prior content at a new revision; isolate S11 from S12; audit correlation without anchor field; both environments; fresh/stale approval; replay; revoked assignment; multi-namespace Editor; delete denial; drift; timeout; rollback failure; early restart; missing audit; safe preview and logs; Viewer denial at Secret read; HTTPS and OCI separately; upstream chart needing permissions as a negative; GitOps objects untouched | Scenario S1–S23 rewritten accordingly | M §16 | Addressed |
| Q2 | A blanket Kubernetes denial in S-3 is unprovable | S-3 rewritten: Console constraint for every write; RBAC negatives only for what Editor lacks | M §17 | Addressed |
| Q3 | G5 must prove fresh install and direct v0.1.5 → v1.2.4 with both migrations and preserved baseline state; defaults and configured upgrades separately; repeat upgrade; downgrade claims | Mandatory G5 list | P §5 | Addressed |
| Q4 | Migration integration: 031 then 032, each standalone from 030, explicit lists, grants and tests | Stated | P §5; M §14 | Addressed |
| L1 | Reference catalog: name, Apache-2.0, podinfo only, dev/prod, protected branch, signed tags against trusted signer, instance label, local HTTPS fixture, catalog tags distinct from Console versions | Updated proposal | P §9 | Addressed; creation needs separate approval |

## Decisions and disclosed limits

| # | Item | Status |
|---|---|---|
| D3 | Helm v4.3.3, pinned per architecture | Accepted |
| D8 | Restricted chart contract for M2 (M §7.2) | Accepted (founder, 2026-12-27) |
| D9 | M2 lifecycle only on Kubernetes 1.34–1.37 targets (M §5) | Accepted (founder, 2026-12-27) |
| L-1 | A bound token can be accepted briefly after its anchor is gone; bounded by the verified ≤ 600 s expiry; rejection measured in S24 | Disclosed |
| L-2 | No atomic exclusion of external writers: exclusive operational ownership is an operating rule; observable conflicts → `NeedsAttention`; same-field writes between final check and Helm's write, or replacement before delete-by-name, may go undetected | Disclosed |
| L-3 | No publisher authentication beyond Super Admin source registration and commit pinning; no Git signature verification | Disclosed |
| L-4 | OIDC Super Admins cannot switch the VM setting until a verified OIDC step-up exists | Disclosed |
| L-5 | Helm releases store a snapshot chart (original name and version, empty values); `helm get values` is empty; not the original editable chart | Disclosed |
| L-6 | After an interruption the record stays `NeedsAttention` until a user with a personal mapping runs the explicit re-check; no automatic recovery that reads the cluster | Disclosed |
| L-7 | Git inputs must not contain plaintext secrets; the Console cannot prove this from object kinds | Disclosed (precondition) |
| S-1 | Controller-created PVCs vs read-only PVC intent of the Editor preset (kubectl path) | Separate: Jira OK-273, outside M2 |
