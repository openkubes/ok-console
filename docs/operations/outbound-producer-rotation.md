# Rotate an active Outbound Producer client certificate

Rotate one enrollment per window. The row tool changes only `server_certificate` and `peer_fingerprint`. The
intent, cluster UID, route, activation time, Native Access bindings, Producer chart and image stay in place. The
receiver accepts one pin at a time and the Producer loads its leaf at startup. Publications pause between the Helm
and database switches, in either direction.

Normally the Producer publishes every **15 seconds**; failures cause retries after **30**, then **60 seconds**, plus
collection and request time. Expect roughly one interval to a minute **after repinning**, not a fixed outage bound.
After **5 minutes** the Console marks the snapshot or evidence Stale; Console gateway and kubeconfig access may also
be denied. Use cluster access that does not depend on the Console. At the **120-second** observation deadline, start
recovery triage rather than waiting indefinitely.

## Set up and stage

Use Bash, GNU coreutils, `flock` (util-linux), jq, OpenSSL, kubectl, Helm 3.17+ in the 3.x series, Node **22.10+**,
PostgreSQL **16**, and the reviewed checkout with `pnpm install --frozen-lockfile` completed. Hold exclusive ownership
of the release, its Secrets and the enrollment throughout the window; the local lock does not exclude another operator
or controller. You need permission to read the Deployment, ReplicaSets, Pods (including Terminating Pods), Nodes and
Secrets, and to create the replacement Secret and perform the Helm actions. Keep the old Secret. The old leaf's expiry
is a hard limit for this helper: it requires ten minutes remaining at preparation, enough time for recovery at the
switch, and a live old leaf for all subsequent writes. There is no forward-only mode.

Start a child Bash so an unsuccessful strict-mode command does not close the operator's interactive terminal:

```bash
bash --noprofile --norc
```

Set these variables inside it. `ROUTE` is the physical row key; `CLUSTER` is its effective name. Take `EXPECTED_UID`
and `INTENT` from the recorded enrollment evidence.

| Variables | Values |
| --- | --- |
| `CONSOLE_KUBECONFIG`, `CONSOLE_NS`, `DB` | Console kubeconfig, namespace and CNPG Cluster name |
| `DB_SECRET`, `PGPORT` | Runtime database Secret (default below) and local forwarded port |
| `TARGET_KUBECONFIG`, `NS`, `OBS` | Producer kubeconfig, namespace and Helm release/Deployment name |
| `ENVIRONMENT`, `TENANT`, `ROUTE`, `CLUSTER`, `EXPECTED_UID`, `INTENT` | Enrollment scope and recorded identity |
| `CHART`, `CHART_SHA256` | Local published chart archive for the installed version, and its independently recorded SHA-256 |
| `WORK` | Absolute path to a new empty directory you own, mode 0700, on protected persistent storage |
| `OPERATOR`, `CHANGE` | Operator name and durable change-ticket ID |

Open the port-forward from another terminal with the Console variables set. Repeat against the current primary if
CNPG fails over. The helper uses the runtime database Secret's `url` and passes credentials in the tool environment.
The runtime login needs SELECT and UPDATE on enrollments; it does not read or write the deregistration audit.

```bash
PRIMARY=$(kubectl --kubeconfig "$CONSOLE_KUBECONFIG" -n "$CONSOLE_NS" get cluster.postgresql.cnpg.io "$DB" -o jsonpath='{.status.currentPrimary}')
kubectl --kubeconfig "$CONSOLE_KUBECONFIG" -n "$CONSOLE_NS" port-forward --address 127.0.0.1 "pod/${PRIMARY:?}" "$PGPORT:5432"
```

The baseline requires a digest-pinned image and a TLS Secret with the old client key pair and `client-ca.crt` for
receiver trust. The helper carries the trust bundle into the new immutable Secret.

```bash
set +x
set -Eeuo pipefail
umask 077
source scripts/enrollment-rotation/outbound-producer.sh
DB_SECRET=${DB_SECRET:-ok-console-console-database}
prepare_rotation
stage_leaf
```

**Resume:** start a child `bash --noprofile --norc` as above, then use this block from the same reviewed checkout.
Keep the port-forward running. Never edit the saved files to pass a check. If preparation failed before saving state,
start with a new WORK. If staging was interrupted, rerun `stage_leaf`; it reconciles the staged public certificate
and Secret without overwriting a substituted Secret. The state holds no private key or database password.

```bash
set +x
set -Eeuo pipefail
umask 077
read -r -p 'Absolute path to the existing WORK directory: ' WORK
source scripts/enrollment-rotation/outbound-producer.sh
work_ok
source "$WORK/state.sh"
helm_latest
inspection
```

## Approve before switching Helm

Set `WINDOW_START` and `WINDOW_END` to ISO 8601 timestamps with a zone (use UTC `Z`). The helper requires at least
`ROTATION_RESERVE_SECONDS` (480 seconds) left before switching, to cover both Helm calls and Pod drains, observation
and checks. Schedule the end before the old leaf expires.

```bash
approve_manifest "${WINDOW_START:?Set the start of the window}" "${WINDOW_END:?Set the end of the window}"
```

Post the canonical manifest and its SHA-256 to the change ticket. Get approval citing this digest for the **Helm
switch, forward pin change and one contingent rollback**. Verify the approver's identity and authority on the ticket.
The digest detects drift; it does not authorize the change. Database access is not the browser's authenticated grant,
and `OPERATOR` is declared by the caller. Copy the digest from the ticket into `APPROVED_DIGEST` on each resume.

```bash
helm_forward "${APPROVED_DIGEST:?Copy the approved SHA-256 from the ticket}"
repin_forward "$APPROVED_DIGEST"
BASELINE=$(jq -er '.observedAt' "$WORK/forward-outcome.json")
wait_observation forward "$BASELINE"
```

`helm_forward` verifies the chart and compares the rendered manifests. Only the TLS Secret reference and the Pod
template's settings checksum may change. A failed rollout leaves the old pin. Before repinning, the helper waits for
old publisher UIDs to disappear and exactly one non-terminating Ready Pod owned by the current ReplicaSet, mounting
the target Secret on a Ready node. On timeout or an unreachable node, stop; never force-delete a Pod.

Each repin compares its fresh plan with the approved direction, ignoring only operation ID, database time and last
observation. It applies the fresh plan immediately. The ID binds the plan to PostgreSQL's row version (`xmin`) for
at most ten minutes. A publication between plan and apply invalidates the attempt without changing the pin.

Post each attempted result (including refusals or an inspected resolution) with its operation ID and manifest digest.
The observation must be newer than the time read under the row lock, on the same enrollment with the expected pin.
An old publication in flight gets 403 or 409. Deployment readiness alone cannot prove the separately running
publisher succeeded. Post the observation result to the same ticket.

## Recover or roll back

Before resuming, verify the earlier Helm and database processes have ended. Do not start another operator session
while ownership is unclear. Before rollback, verify the old leaf is still trusted and not compromised. The rollback,
including any Helm-only abort, requires the ticket digest and open window. The helper verifies that the release's
revision chain has only recorded revisions with the expected manifests and rollback target. Stop on any ambiguity,
foreign revision, closed window or expired leaf; reconcile with the release owner and obtain fresh approval.

| Interruption | Safe next step |
| --- | --- |
| Before Helm | Check the staged Secret and the ticket, then start `helm_forward`. |
| During or after a failed Helm switch; old pin still active | Once the earlier process has ended, use `helm_back` with the digest. If the forward revision was not recorded or attribution is unclear, stop. |
| Helm ready, before repin | Run `repin_forward` with the digest; to abort instead, use `helm_back`. |
| Definite “The database was not changed” | In the same phase, the helper archives the plan and refusal and retries under the same digest only if the FROM pin remains. |
| Lost commit response | Use `resolve_pin forward "$APPROVED_DIGEST"` or `resolve_pin rollback "$APPROVED_DIGEST"`. If inspection confirms the TO pin, the helper records the outcome and a conservative baseline. A FROM or foreign pin is not proof of refusal: stop and reconcile rather than retry. |
| Forward pin committed, before observation | Wait using the forward outcome. If observation misses its deadline, inspect and start rollback while the old leaf is usable. |
| A recorded Helm rollback is failed or pending | Once the previous Helm process has ended, `helm_back` can retry under the same approval if the entire revision chain still matches. An unrecorded revision requires reconciliation. |
| Helm restored after a confirmed forward commit | Run `repin_rollback`, then verify a later old-leaf observation. A successful reverse repin cannot be replayed. |

If the old pin is still active, only Helm needs restoring:

```bash
helm_back "${APPROVED_DIGEST:?Copy the approved SHA-256 from the ticket}"
BASELINE=$(inspection | jq -er '.observedAt')
wait_observation restore "$BASELINE"
```

If the forward pin change committed, restore Helm before the reverse repin:

```bash
helm_back "${APPROVED_DIGEST:?Copy the approved SHA-256 from the ticket}"
repin_rollback "$APPROVED_DIGEST"
BASELINE=$(jq -er '.observedAt' "$WORK/rollback-outcome.json")
wait_observation rollback "$BASELINE"
```

A baseline from `resolve_pin` may require one extra publication. After `helm_back`, a new forward rotation requires
a new WORK, leaf and approval. Preserve WORK and both Secrets until the ticket records the outcome and the window
closes. Plan automatic leaf renewal and a dedicated database audit table as follow-ups.
