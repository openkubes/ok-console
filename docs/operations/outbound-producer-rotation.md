# Rotate an active Outbound Producer client certificate

Rotate one enrollment per window. The database operation changes only `server_certificate` and `peer_fingerprint`.
The enrollment intent, cluster UID, route, activation time, Native Access profile bindings and Producer chart and image
stay in place. The pin stores one fingerprint, so the receiver cannot accept both leaves at once. The new Pod loads its
leaf at startup. Publications pause between the Helm and database switches. The same gap applies in reverse.

The Producer normally publishes every **15 seconds**. After a failure it waits **30 seconds**, then **60 seconds**
between attempts, plus collection and request time. With a rollout and approval completed promptly, allow roughly
one publish interval to a minute **after repinning** for the first accepted observation. The full gap also includes the
time from the old Pod's last publication through rollout, planning and approval. There is no fixed bound. The Console
shows **Stale** once the snapshot or its evidence is more than **5 minutes** old (`DEFAULT_STALE_AFTER_MS`).
Use a dedicated window with the approver available. Budget 90 seconds for each Helm action and **120 seconds after
repinning** for observation and recovery triage. If approval stalls, restore Helm while the old pin is still active.
At the 120-second deadline, start recovery if the new pin still has no accepted publication.

## Set up the window

Use Bash, GNU coreutils, jq, OpenSSL, kubectl, Helm 3.17+ in the 3.x series, Node 22, and the reviewed checkout with
`pnpm install --frozen-lockfile` completed. Use a single operator shell with tracing disabled. Coordinate exclusive changes
to the release, Secrets and enrollment. Keep the old Secret through the rollback window. Use this procedure while the old leaf
has enough time for recovery. Preparation requires at least ten minutes of remaining validity. Helm rollback requires the
old leaf to still be live. The tool can repin away from an expired old leaf. For an expired baseline, schedule a forward-only recovery,
verify the target manually and use the same plan and approval protocol. An expired leaf cannot be a rollback target.

Set these variables in your shell. Use the recorded enrollment evidence for `EXPECTED_UID` and `INTENT`.
`ROUTE` is the physical row key and can differ from the Console's effective `CLUSTER` name.

| Variables | Values |
| --- | --- |
| `CONSOLE_KUBECONFIG`, `CONSOLE_NS`, `DB` | Console kubeconfig, namespace and CNPG Cluster name |
| `DB_SECRET`, `PGPORT` | Runtime database Secret, normally `ok-console-console-database`, and the local forwarded port |
| `TARGET_KUBECONFIG`, `NS`, `OBS` | Producer kubeconfig, namespace and Helm release/Deployment name |
| `ENVIRONMENT`, `TENANT`, `ROUTE`, `CLUSTER`, `EXPECTED_UID`, `INTENT` | Enrollment scope and recorded identity |
| `CHART`, `CHART_SHA256` | Local published chart archive for the installed chart version, and its independently recorded SHA-256 |
| `WORK` | New empty mode-0700 directory on protected, persistent storage, with an absolute path |
| `OPERATOR`, `CHANGE` | Operator name and durable change-ticket ID |

Open the port-forward from a separate terminal with the Console variables set. Repeat it against the current primary
if CNPG fails over.

```bash
PRIMARY=$(kubectl --kubeconfig "$CONSOLE_KUBECONFIG" -n "$CONSOLE_NS" get cluster.postgresql.cnpg.io "$DB" -o jsonpath='{.status.currentPrimary}')
kubectl --kubeconfig "$CONSOLE_KUBECONFIG" -n "$CONSOLE_NS" port-forward --address 127.0.0.1 "pod/${PRIMARY:?}" "$PGPORT:5432"
```

The row helper decodes the runtime Secret's `url` into the tool's environment and connects through the local forward.
Use the runtime login with SELECT and UPDATE on enrollments. The procedure needs no access to the deregistration audit.
The Producer baseline must have a digest-pinned image and an existing TLS Secret holding the client key pair and
`client-ca.crt` for receiver trust. The helper carries that trust bundle over to the new immutable Secret.

```bash
set +x
set -Eeuo pipefail
umask 077
source scripts/enrollment-rotation/outbound-producer.sh
DB_SECRET=${DB_SECRET:-ok-console-console-database}
prepare_rotation
stage_leaf
```

Stop on any failed check. For a restart after preparation, source the reviewed helper and then `"$WORK/state.sh"` in
the same checkout, with tracing disabled, strict Bash options and `umask 077`. The state records the original Helm
revision, manifest, public certificates, Secret identities and row identity. It contains no private key or database
password. If preparation failed before writing state, start in a new empty directory. If Secret creation was interrupted,
run `stage_leaf` to reconcile against the saved public leaf. Never delete a substituted Secret or edit the saved state to pass a check.

## Switch the Producer, then repin

`helm_forward` verifies the chart archive and version, previews the upgrade and compares the rendered resources. The
only permitted changes are the referenced TLS Secret name and the Pod template's settings checksum. The actual upgrade
reuses installed values and waits for the Deployment. A rollout failure leaves the enrollment pinned to the old leaf.

```bash
helm_forward
plan_pin forward
```

The plan is read-only. Post its JSON to the change ticket and get approval **before** changing the pin. Repeat for rollback.
The plan records the operation ID, declared operator, change ticket, direction, scope, cluster name, UID, intent, fingerprints,
expiries, database time and last observation. The browser grant normally binds an authenticated operator to the intent, UID
and fingerprint. Database access alone supplies no such authorization. The operator name here is declared by the caller.
The ID binds the values and PostgreSQL row version to a ten-minute plan. It is a correlation check. Approval lives on the
ticket. A row update, including an in-flight publication that lands before the pin change, requires a fresh plan and approval.

Copy the operation ID from the ticket after approval, then execute:

```bash
apply_pin forward "${APPROVED_ID:?Copy the approved operation ID from the change ticket}"
wait_observation forward "$(jq -er '.observedAt' "$WORK/forward-outcome.json")"
```

Post the outcome of each attempted pin change to the same ticket, including a refusal or a commit resolved with `inspect`.
Post the final observation result too. The confirmed change returns the observation time read under the row lock. Success
requires the same active identity, the expected new pin and an accepted snapshot time strictly later than that value. The
receiver checks the fingerprint again when writing the snapshot. An old publication in flight gets 403 or 409. Deployment
readiness alone cannot prove an observation because the publisher runs separately and retries.

## Recover or roll back

Before any retry, confirm the first Helm or database process has exited. Use `helm_latest`, `inspection`, `at_baseline`
and `helm_ready` to establish the state. `helm_back` checks the old Secret and only rolls back the revision whose stored
manifest matches this rotation's saved preview, including the unique replacement Secret name. It will also verify an
already completed rollback by checking its saved attempt, the Helm rollback destination and the chart version. A foreign Helm revision, deployment image, Secret or enrollment requires operator reconciliation
before any further write.

| Interruption | Expected state | Safe next step |
| --- | --- | --- |
| Before Helm | Original release and old pin | Verify the staged Secret and start `helm_forward`. |
| During rollout or on rollout failure | Original revision or this rotation's pending, failed or deployed revision, with the old pin | Once the original Helm process exits, run `helm_back` and verify a later observation with the old pin. |
| Helm ready, before repin | New release and old pin | Recheck `helm_ready`, run `plan_pin forward` and get approval. If aborting, run `helm_back` and verify the old observation. |
| Commit unconfirmed, either direction | The row may hold the from or to pin | Use `inspection`. If the from pin remains, record the outcome, archive the attempted marker with its plan and obtain a new approved plan before retrying. If the to pin is present, record the result and use this inspection's observation time as a new baseline. Wait for a later observation with the same identity and pin. Stop on any other result. |
| Pin committed, before observation | New release and new pin | Wait using the committed baseline. At the 120-second deadline, inspect and start rollback if no later observation is present and the old leaf is still usable. |
| During rollback | New release or this rotation's restored release, with new or old pin | Verify Helm reached the baseline before touching the row. If rollback never started, run `helm_back`. If its result is pending, failed or foreign, resolve Helm with the release owner before another write. At the restored release, plan the reverse repin only if the new pin remains. If the old pin is already present, prove a later old-leaf observation. |

When the old pin is still present, take the observation baseline from `inspection` **after** `helm_back` and run
`wait_observation restore "$BASELINE"`. No database change is needed. When the new pin is already present:

```bash
helm_back
plan_pin rollback
```

Post the reverse plan and obtain approval, then copy its operation ID from the ticket.

```bash
apply_pin rollback "${APPROVED_ROLLBACK_ID:?Copy the approved rollback operation ID from the change ticket}"
wait_observation rollback "$(jq -er '.observedAt' "$WORK/rollback-outcome.json")"
```

When a pin commit was unconfirmed, the inspection baseline is deliberately more conservative than the lost outcome.
It may require one extra publication. Preserve the work directory and both Secrets until the ticket records the outcome
and the rollback window closes. Plan automatic leaf renewal and a dedicated database audit table as follow-ups.
