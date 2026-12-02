# OK-170 acceptance plan: Scope C

> **Planning record, not an execution approval.** Step 4 as a whole, including its read-only inventory, runs only in a window Arash has explicitly approved. Each live write needs Arash's explicit approval: Service ownership handover H and its undo, deploy C1, deploy P1 and fail-closed abort. Steps 1, 4 and 5 remain open; completed disposable-cluster work grants no ok-shared execution authority.

## Candidate and rollback pairs

| Pair / tooling | Source |
| --- | --- |
| C1 Console | ok-console `928a2f102cd1bcb4034b8cf43e73ee5aa1305635`; breakglass profile, tag `dev-breakglass-v0.1.0-rc.32` |
| C1-R Console recovery | ok-console `928a2f102cd1bcb4034b8cf43e73ee5aa1305635`; bootstrap profile, tag `dev-v0.1.0-rc.21`; bootstrap recovery overlay only |
| P1 producer | openkubes `fe9d8c343df71f64ec283ba8e717f5a692bdce36`, tag `console-observer-dev-v0.1.0-rc.22` |
| Rollback | The live C0/P0 pair recorded at G0, used only while the Console is withdrawn fail-closed (decision 3(b), OK-170 comment 15421) |
| Gate tooling | ok-console #145, independent of C1 |

Digests are unpublished: publication is a conditional, separate approval after the prerequisite PRs and build preflight. The upgrade keeps the current session epoch and authorization revision. The [maintenance procedure](maintenance-procedure.md) holds the candidate details, the [identifier ledger](maintenance-procedure.md#identifier-ledger) and the exact change inventory, and must be re-reviewed against the current candidate before use.

## One working day: 6 h

Caps exclude review time; at a cap or failed exit, stop and report. One review round per PR unless it finds a blocker.

| Step | Content | Cap | Exit | Status |
| --- | --- | --- | --- | --- |
| 1 | Build C1, C1-R and P1 once after the prerequisite PRs merge; record digests, platform-child digests and provenance | 20 min | Digests and source revisions recorded for all three | Open: C1 PRs merged; publication needs separate approval (decision 1 of OK-170 comment 15421) |
| 2 | Gate-tooling proof on disposable kind v1.34.1: ownership, permission, admission with real server-side apply adopt/release/conflict and one expected rejection | 60 min | Each check passes its positive and fails its invalid-input case | Done off-cluster, #145 |
| 3 | Disposable C1/P1 drills: invalid trust, producer down, stale and partial data, rollback and forward, cleanup | 70 min | Baseline/fault/recovery per drill; stale items Unknown end to end | Done off-cluster on locally built C1/P1; results below |
| 4 | ok-shared: pre-H read-only inventory and admission, recorded live GO for Service ownership handover H and its undo, H, post-H admission, deploy C1/P1, image ID check, four authenticated read-only views, mutations confirmed disabled; fail-closed abort withdraws the producer route and Console serves its bounded 503 | Within the ≤2 h window | Image IDs match; views show producer data with observation times | Needs Arash's explicit advance approval of the hashed packages and dated window, and recorded in-window GO after pre-H G0 passes and before the H dry-run |
| 5 | One evidence record and disposition (GO / REVISE / STOP) | 30 min | Disposition recorded | Open |

Live work fits the proposed UTC window of at most 2 h ([procedure](maintenance-procedure.md)); building, the disposable rehearsal and the G0 package come first and are not part of the window. Window and owners are deferred (decision 6 of OK-170 comment 15421).

## Step 3 drill results

Disposable kind v1.34.1, before the current candidate: the drilled C1 was a local merge of the then heads of #143 and #142, which include #139, #140 and main `0a164e3`; the drilled P1 was openkubes `1b0739fc`; CR/PR was ok-console `0a164e3` / openkubes `94ab8d9`. Two consecutive green runs of the same checks; all drills recovered.

| Drill | Result |
| --- | --- |
| Drill 1 producer down | 503 TRANSPORT_FAILURE / SOURCE_UNREACHABLE |
| Drill 2 invalid trust | CERTIFICATE_VERIFICATION / TRUST_REJECTED |
| Drill 3 stale item | Unknown while a fresh sibling stays Current; observation timestamp unchanged |
| Drill 4 explicit and invalid readiness | Unknown |
| Drill 5 rollback and forward | C1/P1 -> CR/PR -> C1/P1; image IDs, health, API and UI checked at each step. CR shows the stale item as Current, motivating step 4's fail-closed abort (R1). |
| Drill 6 freshness verdict removed | Freshness assertions fail, demonstrating that the drill can fail |
| Drill 7 wrong client identity | IDENTITY_REJECTED / INCONCLUSIVE |

Scope of the drills:

- Stale UI wording is "Observation unavailable - readiness Unknown". The stale item's Evidence body keeps classification Current with meta Stale as a historical record.
- P1 reports partial in hosting-cluster mode, so the "partially degraded" banner appears on every baseline; Drill 4 rests on the item turning Unknown.
- Drill 1 scales the producer to 0; hung-producer and selector-isolation cases are outside this drill. Drill 7 covers a wrong SPIFFE URI only.
- Drill 3/Drill 4 server evidence consists of BFF fields and absence of a failure log line. UI assertions cover only the Clusters list.
- One rollback cycle; mixed pairs and session or callback rejection are deferred. Forward retry is shown by code reading only.

## AC map

AC text remains in Jira; numbers and short topics below identify it without reproducing it. Deferred work stays open, not waived.

| AC | Topic | Where shown | Deferred part |
| --- | --- | --- | --- |
| AC1 | Target identified | Existing [Identified target](README.md#identified-target) record; step 4 read-only inventory | Live re-inventory in step 4 |
| AC2 | Console digest/image ID | Steps 1, 4 | Both steps open |
| AC3 | Producer revision/image | Steps 1, 4 | Both steps open |
| AC4 | OIDC login/session/logout | Procedure phase 2; adverse tokens only through the isolated protocol setup (decision 4(a)) | Open, not waived (R6) |
| AC5 | mTLS identity | Step 3 drills 2 and 7 (negatives) off ok-shared; step 4 (positive: producer data served over the mTLS path) | Live negative (R2); step 4 open |
| AC6 | Four real-state views | Step 4: Overview, Clusters, Cluster Detail, Evidence; UI labels by #143 | Step 4 open |
| AC7 | No raw objects/secrets in browser | Repository tests + step 4 | Step 4 open |
| AC8 | Fail-closed | Step 3 Drill 1-Drill 4, Drill 7 | Live negatives (R2) |
| AC9 | Mutations disabled | Step 4 | Step 4 open |
| AC10 | Rollback and cleanup | Off-cluster step 3 Drill 5; procedure phase 3 rollback under fail-closed withdrawal (decision 3(b)) | Live open, not waived (R1) |
| AC11 | Evidence record | Step 5 | Open |
| AC12 | CI green | Each PR | Required per PR |
| AC13 | Disposition | Step 5 | Open |

## Deferred-risk register

R1-R10 here are the Scope C register; the R-numbered sections of the maintenance procedure and of earlier review comments use their own numbering.

| Risk | Current state | Revisit |
| --- | --- | --- |
| R1 | Live rollback to the freshness-unaware C0/P0 would show stale data as Current (Drill 5); decision 3(b) allows it only while withdrawn fail-closed | Disposable-cluster proof first; any other serving pair needs freshness qualification |
| R2 | Live trust/outage drills are not run on ok-shared; AC5/AC8 negatives shown on disposable clusters | Separate live drill window |
| R3 | decision D8 breakglass not executed | Its own approval |
| R4 | The DRI approved Option A, the producer Service ownership handover H, as the approach in OK-170 comment 15439. Live execution requires separate approval. D10 uses `ok-172-live` for deployment and recovery. The [maintenance procedure](maintenance-procedure.md#phase-0--read-only-pre-flight-and-ownership-handover-g0) defines the scoped Service handover before withdrawal admission. #145 supplies the gates. | STOP and report if the non-forced dry-run or ownership inventory is not clean |
| R5 | D6: the live dry-run URL value is tracked in the ok-shared-live overlay, unchanged; no live change yet | Windowed dry-run in the G0 package |
| R6 | OIDC on the deployed BFF is not shown (AC4) | Procedure phase 2; adverse tokens through the isolated protocol setup, no realm/key/client edits (decision 4(a)) |
| R7 | Stale wording implying current state addressed in #143 | Listed follow-ups: deploy wizard and Capabilities catalog wording, envelope generation-time field, non-Chromium browsers and macOS |
| R8 | Failed local login uncounted on throttle lock timeout addressed in #142 (fails closed) | Listed follow-ups: row retention, further SQLSTATE classes, multi-pod/CNPG verification |
| R9 | Shared CA issues Console identity to any Certificate writer | OK-210 |
| R10 | `overlays/ok-shared-breakglass` still renders the producer Service. A breakglass apply after the freeze release can restore co-ownership. | After the window, the OK-173 owner removes the Service from that overlay or accepts re-co-ownership and plans to re-run H in the next approved window. |

## Decisions for Arash

Recorded decisions, not new execution approvals:

| Decision | Recorded answer |
| --- | --- |
| D1 | Yes |
| D2 | Yes |
| D3 | No; fixed in code by #140 and #143 (freshness and labels) |
| D4 | No; fixed in code by #139 (trust diagnostics) |
| D5 | No; fixed in code by #140 and #143 (freshness and labels) |
| D6 | Adopt: the live value is tracked in the ok-shared-live overlay, unchanged; it reaches ok-shared only with the approved C1 deploy |
| D7 | Not required |
| D8 | Only as a separately approved bounded exercise |
| D9 | Yes; window after the event, needs sign-off |
| D10 | Prefer ok-172-live (option b) only if the non-forced server-side dry-run and the managedFields ownership inventory are clean; otherwise STOP and report. For the producer Service, Option A (H) is the approved approach for enabling withdrawal admission, with separate live approval and recorded in-window GO (OK-170 comment 15439). Never force; never switch silently to ok-170-acceptance (OK-170 comment 15421) |

## Evidence and redaction

Retain pair/source/profile/window, AC-number mapping, exact sanitized commands/results/versions/UTC, scope and disposition; hash reviewed artifacts excluding the checksum file itself. Record publication/provenance/signatures, OCI parent/child/platform, source membership, controller/Pod identities, image IDs and manifest hashes. Keep before/fault/recovered UI/API/timing, safe discriminators, inventory delta/retained set and final health/auth; any later lifecycle evidence must retain pseudonymous scope, safe status/code/correlation, cookieSent/transactionCookieSent booleans, valid-before/rejected-after checks, elapsed idle/absolute ages, same-epoch session/parked-flow controls, callback timing under 300 s, replica attribution, consumed-response expected/actual fields and redacted screenshots. Later rollback/cleanup evidence also retains the identifier ledger and aggregate retired-epoch counts/expiry. Deferred lifecycle and live rollback/cleanup records belong to their separately reviewed windows.

Allowlist safe projections before persistence. Never record Secret values/hashes, tokens, cookies/CSRF, codes/callback queries, state/nonce/PKCE, credential names/values, session/transaction digests/envelopes, raw summaries, headers, HAR, browser traces or storage-state exports. Replay state stays only in isolated memory. Record boolean security-attribute/cookie-sent checks; review screenshots for identity leakage.

## Scope of this evidence

- **Applies to:** Scope C and the identified source pairs; live execution remains separately approved.
- **Shown in:** #145 gate-tooling proof and the step 3 disposable-cluster results above. These are off-cluster results, not observations of deployed C1/P1 on ok-shared.
- **Follow-ups:** Steps 1, 4 and 5 remain open; deferred ACs and R1-R9 retain their stated disposition. No macOS access was available; Arash, please verify macOS-only behaviour. The drills ran on the heads #142 `43b6c28` and #143 `5319534`; C1 `928a2f1` is later, so the disposable rehearsal repeats the affected drills. Window and named owners are deferred until the PRs, digests, hashed manifests and rehearsal evidence are ready (decision 6).
