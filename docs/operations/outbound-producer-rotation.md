# Rotate an active Outbound Producer client certificate

Rotate clusters one at a time, never in parallel. The row tool changes only `server_certificate` and `peer_fingerprint`. The intent,
cluster UID, route, activation time, Native Access bindings, Producer chart and image stay in place. The receiver
accepts one pin at a time and the Producer loads its leaf at startup; publications pause between switches.

The Producer normally publishes every **15 seconds**; failures cause retries after **30**, then **60 seconds**,
plus collection and request time. Expect one interval to a minute after repinning, not a fixed outage bound.
After **5 minutes** the Console can mark the evidence Stale and deny gateway and kubeconfig access. Use cluster
access independent of the Console. If observation misses the **120-second** deadline, inspect and triage.

## Setup and approval

Use the reviewed checkout with `pnpm install --frozen-lockfile`, **Bash 5.1+**, GNU coreutils, `flock`, jq 1.6+,
OpenSSL, kubectl, Helm 3.17+ in the 3.x series, Node 22.10+, `psql` and PostgreSQL 16. The helper passes the
Secret, including its private key, through Bash here-strings. Older Bash versions may write here-strings to a
temporary file even for short inputs. Hold **exclusive ownership** of the release,
Secrets and enrollment throughout forward and recovery work. No other process may mutate them during the rotation.
The local WORK lock is not a distributed lock. Keep the old Secret. The old leaf must have at least ten minutes
remaining at preparation; it must be live for all changes. There is no forward-only mode in this helper.

Start a child `bash --noprofile --norc` so a failed strict-mode command does not close the interactive terminal.
Set the following in the child and retain them separately on the ticket or in its protected execution notes.
`ROUTE` is the physical row key, not necessarily the effective `CLUSTER` name.

| Variables | Values |
| --- | --- |
| `CONSOLE_KUBECONFIG`, `CONSOLE_NS`, `DB` | Console kubeconfig, namespace and CNPG Cluster name |
| `DB_SECRET`, `PGPORT` | Runtime DB Secret (default below) and local forwarded port |
| `TARGET_KUBECONFIG`, `NS`, `OBS` | Producer kubeconfig, namespace and Helm release/Deployment name |
| `ENVIRONMENT`, `TENANT`, `ROUTE`, `CLUSTER`, `EXPECTED_UID`, `INTENT` | Enrollment scope and independently recorded identity |
| `CHART`, `CHART_SHA256` | Installed version's published chart archive and its recorded SHA-256 |
| `WORK` | Absolute path to an empty operator-owned mode-0700 directory on protected persistent storage |
| `OPERATOR`, `CHANGE` | Declared operator and durable change-ticket ID |

Open the port-forward from another terminal using the Console settings. Repeat against the current primary if
CNPG fails over. The helper passes the runtime login from the database Secret's `url` in the tool environment.
It uses SELECT and UPDATE on enrollments and reads its login's own sessions; it needs no deregistration audit access.

```bash
PRIMARY=$(kubectl --kubeconfig "$CONSOLE_KUBECONFIG" -n "$CONSOLE_NS" get cluster.postgresql.cnpg.io "$DB" -o jsonpath='{.status.currentPrimary}')
kubectl --kubeconfig "$CONSOLE_KUBECONFIG" -n "$CONSOLE_NS" port-forward --address 127.0.0.1 "pod/${PRIMARY:?}" "$PGPORT:5432"
```

The baseline must have a digest-pinned image and an existing TLS Secret holding the old client key pair and
`client-ca.crt`. The staged immutable Secret preserves receiver trust. Keep the old chart and Secret unchanged.

```bash
set +x
set -Eeuo pipefail
umask 077
source scripts/enrollment-rotation/outbound-producer.sh
DB_SECRET=${DB_SECRET:-ok-console-console-database}
prepare_rotation
stage_leaf
approve_manifest "${WINDOW_START:?Set the ISO start of the window}" "${WINDOW_CLOSE:?Set the ISO close of the window}"
```

Use ISO timestamps with a zone, preferably UTC `Z`. Prefer a window of **several hours**, ending before the old
leaf expires. Before switching, the helper reserves 480 seconds for execution and recovery. Post the canonical
manifest and SHA-256 to the ticket together with `REV`, `OLD_SECRET` and `NEW_SECRET` (from the saved state).
These identify the original Helm revision and both Secrets if WORK is lost. Verify the approver's identity and authority. The approval must cite this digest
and cover the Helm switch and forward pin **inside the window**, and one contingent return to baseline **until the
old leaf expires**, even if the window has closed. The digest detects drift, not authorization; the CLI operator
name is declared, and database access does not replace the browser's authenticated grant.

```bash
helm_forward "${APPROVED_DIGEST:?Copy the approved SHA-256 from the ticket}"
repin_forward "$APPROVED_DIGEST"
wait_observation forward
```

The helper permits only the TLS Secret reference and the Pod template's settings checksum to change in the render.
Before Helm it checks for one active Ready publisher. Before repinning it waits for the earlier publisher UIDs to
vanish and exactly one active Ready, non-terminating Pod mounting the expected Secret. Failed and Succeeded Pods
are ignored. Never force-delete a Pod. After draining, the fresh plan must match the approved direction excluding
operation ID, database time and last observation; then the tool applies immediately. The ID binds the plan to
PostgreSQL's row version (`xmin`) for at most ten minutes. A publication between plan and apply invalidates that
attempt; rerunning the command uses a fresh plan under the same approval. If the same forward step fails twice,
stop retrying it and run `go_back "$APPROVED_DIGEST"` after the recovery checks below. If status calls for manual
recovery instead, do not force the helper.

Post results and the manifest digest to the ticket, with operation IDs where returned. If the result was lost and
inspection confirms the pin, report **attribution unknown**, not an operation ID. A successful observation must
be newer than the recorded baseline (or, if no result is recorded, the observation seen when waiting began).
It must have the same active identity and expected pin. An old-leaf publication in flight gets 403 or 409.

## Resume or return

Start a child Bash as before, in the same checkout. Re-establish the port-forward if needed. Never edit saved
records or restore WORK from a copy: a copy can omit the return marker and has a different lock. Use manual
recovery if the original WORK is lost. Before `go_back`, confirm the old leaf is **still trusted and not compromised**, and **no newer rotation**
replaced this one. If the helper reports a held lock, wait for the earlier Helm process to finish. Do not bypass the
lock or kill a writer to make the command proceed. The database check waits up to 60 seconds for other `enrollment-row`
sessions that are **not idle** under the runtime login to end before accepting the stored pin, even if the earlier
shell exited. An idle-in-transaction session still counts.

```bash
set +x
set -Eeuo pipefail
umask 077
read -r -p 'Absolute path to the existing WORK directory: ' WORK
source scripts/enrollment-rotation/outbound-producer.sh
work_ok
source "$WORK/state.sh"
rotation_status
```

`H` is the latest Helm revision: `baseline` if deployed with the baseline manifest, `baseline-incomplete` if
that manifest is pending or failed, `ours` if it matches this WORK's replacement render, or `other`. All history
from the saved revision must use one of the two manifests and the same chart. The helper does not prune that
history during a switch or retry. `S` is the Deployment's mounted Secret; `P` is the stored pin for this enrollment. `rotation_status` prints one next step. `DIGEST` below is the
value copied from the ticket, not recomputed as an authorization.

| H | S | P | Condition | Next step |
| --- | --- | --- | --- | --- |
| baseline | old | old | No return started; leaf not staged | `stage_leaf` |
| baseline | old | old | Staged, manifest not generated | `approve_manifest "$WINDOW_START" "$WINDOW_CLOSE"` |
| baseline | old | old | Window hasn't started | `rotation_status` at window start |
| baseline | old | old | Original Helm revision, forward authorized, enough time left | `helm_forward "$DIGEST"` |
| baseline | old | old | Latest revision is newer than the original, return marker absent, no approval manifest | Prepare again with a new WORK |
| baseline | old | old | Latest revision is newer than the original, return marker absent, approval manifest present | `go_back "$DIGEST"` |
| baseline | old | old | Window closed or too short, no return started | `go_back "$DIGEST"` |
| ours, deployed | new | old | Window open, no return started | `repin_forward "$DIGEST"` |
| ours, deployed | new | new | No return started, even if the window closed | `wait_observation forward` |
| baseline | old | old | Return started | `wait_observation back` |
| baseline | not old | old or new | The Deployment needs reconciliation | `go_back "$DIGEST"` |
| ours or baseline-incomplete, or baseline with the new pin | old or new | old or new | All other recognized states, including a failed/pending rollback | `go_back "$DIGEST"` |
| Any foreign manifest, image or pin; other mount except with baseline Helm | — | — | Identity or provenance unclear | Manual recovery below |
| Any | — | — | The suggested change requires a live old leaf, but it is no longer live | Manual recovery below |

If an operator needs to return after a failed observation, `go_back "$DIGEST"` is allowed from the recognized
forward states above. It seals this WORK against forward replay, restores Helm and its Secret first, then changes
the pin only if it remains new. If interrupted or the rollback timed out, run it again. After Helm reports success,
if the Deployment still does not mount the old Secret, stop and follow manual recovery. Confirm a newer old-leaf
observation with `wait_observation back`; it requires baseline Helm and the old Secret. If you run `go_back` again,
an outcome based on inspection instead of a confirmed pin write gets a new observation baseline. Any new forward
attempt after a return needs a new WORK, leaf and approval.

### If a database writer does not end

Read just the runtime user and database name using the Console settings from the resume block. The decoded URL
is passed on stdin, and its password is neither printed nor passed in an argument:

```bash
set +x
DB_LOGIN=$(kc -n "$CONSOLE_NS" get secret "$DB_SECRET" -o 'jsonpath={.data.url}' | base64 -d |
  node --input-type=module -e '
    import { readFileSync } from "node:fs"
    try {
      const url = new URL(readFileSync(0, "utf8").trim())
      if (!["postgres:", "postgresql:"].includes(url.protocol)) throw Error()
      const user = decodeURIComponent(url.username), db = decodeURIComponent(url.pathname.slice(1))
      if (!user || !db || /[\r\n\0]/.test(user + db)) throw Error()
      process.stdout.write(JSON.stringify({ user, db }))
    } catch { console.error("The Console database Secret has no usable url."); process.exitCode = 1 }
  ')
RUNTIME_DB_USER=$(jq -er '.user' <<< "$DB_LOGIN")
RUNTIME_DB_NAME=$(jq -er '.db' <<< "$DB_LOGIN")
```

Connect with `psql -h 127.0.0.1 -p "$PGPORT" -U "$RUNTIME_DB_USER" -d "$RUNTIME_DB_NAME" -W` through the same
forward. Enter the password at the prompt; do not put it in a command or ticket. List only that login's own
non-idle enrollment tool sessions:

```sql
SELECT pid, backend_start::text AS backend_start, state, xact_start, wait_event_type, wait_event
FROM pg_stat_activity
WHERE usename = current_user AND application_name = 'enrollment-row'
  AND pid <> pg_backend_pid() AND state IS DISTINCT FROM 'idle';
```

Confirm with the operator that no rotation CLI or other operator process is still running. If one backend is
orphaned, set `target_pid` in psql with `\set target_pid <observed-pid>` and set `target_start` with
`\set target_start '<observed-backend_start>'` from the same listing. End only that backend:

```sql
SELECT pg_terminate_backend(pid) AS terminated
FROM pg_stat_activity
WHERE pid = :'target_pid'::integer AND backend_start = :'target_start'::timestamptz
  AND usename = current_user AND application_name = 'enrollment-row'
  AND pid <> pg_backend_pid() AND state IS DISTINCT FROM 'idle';
```

Do not broaden the query if it returns no row or `false`. Re-list to confirm it is gone, then run `rotation_status`
to inspect the actual pin; termination does not tell you whether the transaction committed.

## Manual recovery: lost WORK or a foreign state

Do not reconstruct a lost approval or reset the helper marker. Recover the baseline revision, Secret name,
fingerprints and enrollment identity from the ticket and release records; stop if these disagree. Establish
exclusive ownership, verify no Helm writer is still running, and set the recorded values `BASE_REV`, `BASE_SECRET`,
`REPLACEMENT_SECRET` and the original scope variables. Use the same port-forward and the reviewed helper's row CLI.
These commands are read-only; the readiness and recovery decisions remain with the release owner.

```bash
set +x
set -Eeuo pipefail
umask 077
source scripts/enrollment-rotation/outbound-producer.sh
DB_SECRET=${DB_SECRET:-ok-console-console-database}
ID=(--environment "$ENVIRONMENT" --tenant "$TENANT" --route "$ROUTE")
ht history "$OBS" -n "$NS" -o json
ht get manifest "$OBS" -n "$NS" --revision "${BASE_REV:?Use the recorded original revision}"
kt -n "$NS" get deployment "$OBS" -o json | jq '.spec.template.spec | {containers:[.containers[] | {name,image}],volumes:[.volumes[] | select(.name=="tls")]}'
INSPECTED=$(inspection)
jq '{clusterName,uid,intent,peer,observedAt,otherSessions}' <<< "$INSPECTED"
```

If the state and the return are independently approved in a **new ticket record**, and the old leaf is live,
trusted and uncompromised, restore only the identified release. Inspect the Deployment again; wait for old
publisher UIDs from the replaced rollout to be gone and exactly one Ready, non-terminating active Pod mounting
the baseline Secret. Stop rather than force-delete or repin if it does not converge.

```bash
kt -n "$NS" get pods -l "app.kubernetes.io/instance=$OBS" -o wide
ht rollback "$OBS" "$BASE_REV" -n "$NS" --no-hooks --history-max 0 --wait --timeout 90s
kt -n "$NS" get deployment "$OBS" -o json | jq '.spec.template.spec.volumes[] | select(.name=="tls")'
kt -n "$NS" get pods -l "app.kubernetes.io/instance=$OBS" -o json
INSPECTED=$(inspection)
jq '{uid,intent,peer,observedAt}' <<< "$INSPECTED"
```

If the pin is old, do **not** write the row. If it is the recorded replacement fingerprint and the old publisher
is ready, prepare a rollback plan from the two public leaves only. Stop on any other pin. Copy the approved
normalized plan exactly into `APPROVED_RECORD`, a file from the new ticket record; replan and compare before applying.
If a response is lost, repeat inspection before doing anything else; do not assume refusal. Again prove a newer
observation with the old pin and record the result on the ticket.

```bash
RECOVERY=$(mktemp -d)
kt -n "$NS" get secret "${BASE_SECRET:?}" -o 'go-template={{ index .data "tls.crt" }}' | base64 -d > "$RECOVERY/old.crt"
kt -n "$NS" get secret "${REPLACEMENT_SECRET:?}" -o 'go-template={{ index .data "tls.crt" }}' | base64 -d > "$RECOVERY/new.crt"
REP=("${ID[@]}" --uid "$EXPECTED_UID" --intent "$INTENT" --cluster-name "$CLUSTER" --operator "$OPERATOR" --change "$CHANGE"
  --direction rollback --from-cert "$RECOVERY/new.crt" --to-cert "$RECOVERY/old.crt")
row repin-plan "${REP[@]}" | normalize_plan
```

After the new approval is recorded and before applying:

```bash
inspection >/dev/null
PLAN=$(row repin-plan "${REP[@]}")
APPROVED=$(jq -ceS . "${APPROVED_RECORD:?Copy the new approved normalized plan to a file}")
ACTUAL=$(normalize_plan <<< "$PLAN")
test "$APPROVED" = "$ACTUAL"
OPERATION_ID=$(jq -er '.operationId' <<< "$PLAN")
row outbound-repin "${REP[@]}" --operation-id "$OPERATION_ID"
```

Keep the records and both Secrets through recovery and ticket close. Plan automatic renewal and a dedicated
repin audit table as follow-ups.
