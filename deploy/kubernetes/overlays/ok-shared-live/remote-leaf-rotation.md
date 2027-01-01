# Remote Producers: rotate the ok-mgmt Pull leaf and the ok-ai Outbound leaf

> **Retired procedure.** The installations named below no longer exist. Do not run these steps.
> For active Outbound Producers, use [Rotate an Outbound Producer client leaf](../../../../docs/operations/outbound-producer-rotation.md).

This procedure replaces two self-signed 30-day Producer certificates before they expire:

| Cluster | Connection | Leaf | Expires (UTC) |
|---|---|---|---|
| ok-mgmt | Pull: the Console pins the Producer's server leaf | serverAuth | 2027-01-16 21:42:01 |
| ok-ai | Outbound: the Console pins the Producer's client leaf | clientAuth | 2027-01-17 01:52:30 |

Window: 8–14 January 2027. Rotate ok-mgmt first. Start ok-ai only after ok-mgmt has passed its final check. The ok-shared Producer has its own [managed serving certificate](producer-serving-cutover.md) and is not part of this procedure.

Database steps use [`enrollment-row.mjs`](../../../../scripts/enrollment-rotation/enrollment-row.mjs). Each write is one transaction that locks one enrollment row, compares it with the values you give, and changes that row or nothing. It prints identifiers, fingerprints, times and counts only. Never edit the row with ad hoc SQL.

Execute write steps only in an approved window. **Stop** means: make no further change, resume the shell as described below, and choose the matching rollback section.

## Common preparation

Run every block of one rotation in one dedicated Bash shell. A failed check closes that shell; its variables and functions are saved in `$WORK/state.sh`, without credentials. `save_state` also runs before every write, so a power loss does not lose them. Set the kubeconfig files for the Console cluster and the target cluster. `WORK` holds a sensitive database capture; keep it on encrypted storage that survives a reboot, not in a temporary directory.

```bash
set -Eeuo pipefail
umask 077
: "${CONSOLE_KUBECONFIG:?kubeconfig of the Console cluster (ok-shared)}"
: "${TARGET_KUBECONFIG:?kubeconfig of the cluster being rotated}"
: "${WORK:?an empty directory of mode 0700 for this rotation}"
: "${ENVIRONMENT:?enrollment environment ID}" "${TENANT:?enrollment tenant ID}"
test -d "$WORK"
test -z "$(ls -A "$WORK")"
chmod 0700 "$WORK"
CONSOLE_NS=openkubes-console
DB=ok-console-db
NS=openkubes-ok223-observer
OBS=openkubes-observer
kc() { kubectl --kubeconfig "$CONSOLE_KUBECONFIG" --request-timeout=12s "$@"; }
kt() { kubectl --kubeconfig "$TARGET_KUBECONFIG" --request-timeout=12s "$@"; }
ht() { helm --kubeconfig "$TARGET_KUBECONFIG" "$@"; }
fp() { openssl x509 -in "$1" -noout -fingerprint -sha256 | cut -d= -f2; }
save_state() {
  {
    declare -p CONSOLE_KUBECONFIG TARGET_KUBECONFIG WORK ENVIRONMENT TENANT CONSOLE_NS DB NS OBS ROUTE CLUSTER EXPECTED_UID INTENT ID \
      REV OLD_SECRET IMAGE OLD_FP METHOD CAPTURE_SHA HOST NEW_SECRET NEW_FP CHART CHART_SHA256 UPGRADE PIN T_OVERLAP T_SWITCH T_NEW \
      CONSOLE_ORIGIN NEW_INTENT T_INSTALL DEADLINE OPERATOR T_RESTORED RECOVERY_INTENT RECOVERY_DEADLINE ROLLBACK_PHASE 2>/dev/null || :
    declare -f save_state kc kt ht fp row secret_fp absent running helm_latest helm_ours at_baseline helm_safe helm_back catalogue unchanged \
      served restore_overlap restore_old_pin plain render epoch observed row_ours state || :
  } > "$WORK/state.tmp"
  mv -f "$WORK/state.tmp" "$WORK/state.sh"
}
trap save_state EXIT
kc config current-context
kt config current-context
node --version
helm version --short | grep -E '^v3\.(1[7-9]|[2-9][0-9])\.'
```

To resume after a stop, open a new Bash shell in the same checkout, set `WORK` and run:

```bash
umask 077
. "$WORK/state.sh"
trap save_state EXIT
set -Eeuo pipefail
```

Use Helm 3.17 or a later 3.x release, Node.js 22 and a clean checkout of the reviewed revision with `pnpm install --frozen-lockfile` completed. Open a port-forward to the database **primary Pod** in a separate terminal and leave it running:

```bash
PRIMARY=$(kubectl --kubeconfig "$CONSOLE_KUBECONFIG" -n openkubes-console get cluster.postgresql.cnpg.io ok-console-db -o jsonpath='{.status.currentPrimary}')
kubectl --kubeconfig "$CONSOLE_KUBECONFIG" -n openkubes-console port-forward --address 127.0.0.1 "pod/$PRIMARY" 15432:5432
```

The credential goes from the Secret to the tool's environment. It is not printed, stored or passed as an argument.

```bash
row() (
  set +x
  db_field() { kc -n "$CONSOLE_NS" get secret "$DB-app" -o "jsonpath={.data.$1}" | base64 -d; }
  PGUSER=$(db_field username) PGPASSWORD=$(db_field password) PGDATABASE=$(db_field dbname)
  export PGUSER PGPASSWORD PGDATABASE PGPORT=15432
  unset PGHOST
  node scripts/enrollment-rotation/enrollment-row.mjs "$@"
)
```

Set the row to rotate. `ROUTE` is the physical route key, which can differ from the cluster name for an Outbound row that was once a Pull route. Obtain the expected UID and intent from the recorded enrollment evidence, not from the row itself.

```bash
: "${ROUTE:?physical route ID}" "${CLUSTER:?cluster name shown in the Console}"
: "${EXPECTED_UID:?recorded kube-system UID}" "${INTENT:?recorded enrollment intent}"
ID=(--environment "$ENVIRONMENT" --tenant "$TENANT" --route "$ROUTE")
row inspect "${ID[@]}" | tee "$WORK/inspect-before.json"
jq -e '.serverVersion | startswith("16.")' "$WORK/inspect-before.json"
jq -e --arg uid "$EXPECTED_UID" --arg intent "$INTENT" --arg name "$CLUSTER" '
  .phase == "activated" and .uid == $uid and .intent == $intent and .clusterName == $name and (.pins | length) == 1' "$WORK/inspect-before.json"
test "$(kt get namespace kube-system -o jsonpath='{.metadata.uid}')" = "$EXPECTED_UID"
```

- The tool was rehearsed on PostgreSQL 16, the major version of [`postgres-cluster.yaml`](postgres-cluster.yaml) and of the repository's verification job. Stop if the live major version differs.
- Stop if any comparison fails. The last one proves that the target kubeconfig reaches the enrolled cluster.

Define the checks for the Producer's Secrets and Helm release. Every step returns its own failure, because Bash ignores `set -e` inside a function that is called from a condition.

```bash
secret_fp() {   # fingerprint of the public certificate in a Secret
  kt -n "$NS" get secret "$1" -o jsonpath='{.data.tls\.crt}' | base64 -d | openssl x509 -noout -fingerprint -sha256 | cut -d= -f2
}
absent() {   # the Secret does not exist; a failed lookup is not "absent"
  local found
  found=$(kt -n "$NS" get secret "$1" --ignore-not-found -o name) || return 1
  test -z "$found"
}
running() {   # the Deployment uses this Secret and the recorded image
  kt -n "$NS" get deployment "$OBS" -o json | jq -e --arg image "$IMAGE" --arg secret "$1" '
    any(.spec.template.spec.containers[]; .name == "producer" and .image == $image) and
    any(.spec.template.spec.volumes[]; .name == "tls" and .secret.secretName == $secret)' > /dev/null
}
helm_latest() {   # number and status of the latest Helm revision; its manifest goes to manifest-now.yaml
  local history latest
  history=$(ht history "$OBS" -n "$NS" -o json) || return 1
  latest=$(jq -er 'max_by(.revision) | "\(.revision) \(.status)"' <<< "$history") || return 1
  ht get manifest "$OBS" -n "$NS" --revision "${latest% *}" > "$WORK/manifest-now.yaml" || return 1
  echo "$latest"
}
helm_ours() {   # the first revision after the baseline has the manifest that was saved before this rotation's upgrade
  test -s "$WORK/manifest-expected.yaml" || { echo 'stop: no expected manifest was saved' >&2; return 1; }
  ht get manifest "$OBS" -n "$NS" --revision "$((REV + 1))" > "$WORK/manifest-ours.yaml" || return 1
  cmp -s "$WORK/manifest-expected.yaml" "$WORK/manifest-ours.yaml" ||
    { echo "stop: Helm revision $((REV + 1)) is not from this rotation" >&2; return 1; }
}
at_baseline() {   # Helm is at the baseline revision, or at the rollback of this rotation's own revision
  local latest
  latest=$(helm_latest) || return 1
  case "$latest" in "$REV deployed") ;; "$((REV + 2)) deployed") helm_ours || return 1 ;; *) return 1 ;; esac
  cmp -s "$WORK/manifest-before.yaml" "$WORK/manifest-now.yaml" || return 1
  running "$OLD_SECRET"
}
helm_safe() {   # a Helm rollback is not needed, or would undo exactly this rotation's own revision
  local latest
  openssl x509 -in "$WORK/old.crt" -noout -checkend 3600 || return 1
  test "$(secret_fp "$OLD_SECRET")" = "$OLD_FP" || return 1
  ! at_baseline || return 0
  latest=$(helm_latest) || return 1
  test "${latest% *}" = "$((REV + 1))" || { echo "stop: the latest Helm revision is $latest" >&2; return 1; }
  helm_ours || return 1
  running "$OLD_SECRET" || running "$NEW_SECRET"
}
helm_back() {   # roll back only this rotation's own revision, and check the result
  helm_safe || return 1
  at_baseline || ht rollback "$OBS" "$REV" -n "$NS" --wait --timeout 90s || return 1
  at_baseline
}
```

If a check says **stop**, someone else changed something, or the state is unclear. Do not work around it: compare the printed state with this rotation's values and decide with the owner of the other change. Never edit the saved state or files to make a foreign revision or row pass. If `helm rollback` itself timed out, `helm_back` stops from then on: before any other write, read `helm status`, the stored manifest, the leaf of the mounted Secret and the enrollment row again. `helm_back` compares the manifests that Helm stores. That does not prove the live state; the checks of the Deployment, the served leaf and the observation do.

Record the Helm baseline. The live Secret must exist; read only its public certificate.

```bash
REV=$(ht history "$OBS" -n "$NS" -o json | jq -er '[.[] | select(.status == "deployed")] | if length == 1 then .[0].revision else error("expected one deployed revision") end')
ht get values "$OBS" -n "$NS" -o json > "$WORK/values-before.json"
ht get metadata "$OBS" -n "$NS" -o json | tee "$WORK/release-before.json"
OLD_SECRET=$(jq -er '.tls.existingSecret' "$WORK/values-before.json")
IMAGE=$(jq -er '.image | select(test("@sha256:[0-9a-f]{64}$"))' "$WORK/values-before.json")
ht get manifest "$OBS" -n "$NS" > "$WORK/manifest-before.yaml"
at_baseline
kt -n "$NS" get secret "$OLD_SECRET" -o jsonpath='{.data.tls\.crt}' | base64 -d > "$WORK/old.crt"
OLD_FP=$(fp "$WORK/old.crt")
openssl x509 -in "$WORK/old.crt" -noout -subject -enddate -checkend 86400
jq -e --arg fp "$OLD_FP" '.pins == [$fp]' "$WORK/inspect-before.json"
echo "baseline: revision $REV, secret $OLD_SECRET, leaf $OLD_FP"
save_state
```

Record the catalogue baseline. The Console answers only a signed-in browser, so do not copy session cookies into a shell. In the developer tools of the signed-in Console tab, run this read-only snippet and save the clipboard as the file named in each step, first `$WORK/catalogue-before.json`:

```js
copy(JSON.stringify(await (async () => {
  const read = async path => { const answer = await fetch(`/api/console/v0${path}`); if (!answer.ok) throw new Error(`${path}: ${answer.status}`); return answer.json() }
  const { data } = await read('/clusters')
  const clusters = []
  for (const { id, name, evidenceId } of data.items) {
    // A cluster without a readable observation stays in the list, so an unrelated outage does not hide the others.
    const { data: evidence, meta } = await read(`/evidence/${encodeURIComponent(evidenceId)}`).catch(() => ({ data: { clusterId: id }, meta: { freshness: 'Unavailable' } }))
    clusters.push({ id, name, evidenceId, clusterId: evidence.clusterId, freshness: meta.freshness, observedAt: meta.observedAt })
  }
  return clusters
})()))
```

The checks require exactly one entry each for the rotated cluster, ok-shared and ok-infra, with the same cluster ID and evidence ID as before and a fresh observation:

```bash
catalogue() {
  jq -e --arg name "$2" '[.[] | select(.name == $name)] | if length == 1 then .[0] else error("expected one catalogue entry") end |
    if .clusterId == .id then . else error("the evidence belongs to another cluster") end' "$1"
}
for name in "$CLUSTER" ok-shared ok-infra; do
  catalogue "$WORK/catalogue-before.json" "$name" > "$WORK/before-$name.json"
  jq -e '.freshness == "Current"' "$WORK/before-$name.json"
done
unchanged() {
  local name
  for name in "$CLUSTER" ok-shared ok-infra; do
    catalogue "$1" "$name" > "$WORK/after-$name.json" || return 1
    jq -e --slurpfile before "$WORK/before-$name.json" --arg since "$2" '
      .id == $before[0].id and .evidenceId == $before[0].evidenceId and .freshness == "Current" and
      (.observedAt | sub("\\.[0-9]+Z$"; "Z") | fromdate) > ($since | fromdate)' "$WORK/after-$name.json" || return 1
  done
}
```

The API does not return ownership fields. The Console projects an enrolled cluster only if its catalogue ownership matches the enrollment's environment and tenant, so a passing check with an unchanged row scope also shows the expected ownership.

Capture the row before the first write. The capture contains session and grant material: never print, upload or attach it. The command fails if the file exists, the directory is accessible to others, or this database login could not finish a rollback.

```bash
METHOD=$(jq -er '.method' "$WORK/inspect-before.json")
save_state
row capture "${ID[@]}" --method "$METHOD" --cluster-name "$CLUSTER" --uid "$EXPECTED_UID" --intent "$INTENT" \
  --fingerprint "$OLD_FP" --out "$WORK/row.json" | tee "$WORK/capture.json"
CAPTURE_SHA=$(jq -er '.captureSha256' "$WORK/capture.json")
save_state
```

If the capture of an Outbound row reports that the login cannot read the deregistration audit, stop. The runtime login is documented with `INSERT` only on that table. The database owner decides whether to grant `SELECT` on `ok_console.cluster_deregistration_audit` for the window and revokes it afterwards. Do not start ok-ai without it: its rollback needs the audit entry.

## Rotation 1 — ok-mgmt, Pull

The Console reads the pin from the row on every request, so pin changes need no Console restart. Only `tls.existingSecret` changes in Helm; chart 0.2.0 and the image digest stay.

### 1.1 Stage the new leaf

The subject must differ from the old one: during the overlap, two self-signed leaves with the same subject can fail verification. The client CA must be the bundle the running Producer trusts now.

```bash
test "$METHOD" = Pull
HOST=$(openssl x509 -in "$WORK/old.crt" -noout -ext subjectAltName | sed -n 's/^ *DNS:\([A-Za-z0-9.-]*\)$/\1/p')
test -n "$HOST"
SUFFIX=$(date -u +%Y%m%d%H%M)
NEW_SECRET="$OBS-pull-$SUFFIX"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -pkeyopt ec_param_enc:named_curve -sha256 -nodes -days 30 \
  -keyout "$WORK/new.key" -out "$WORK/new.crt" -subj "/CN=OpenKubes Observer $SUFFIX" \
  -addext basicConstraints=critical,CA:FALSE -addext extendedKeyUsage=serverAuth \
  -addext keyUsage=critical,digitalSignature -addext "subjectAltName=DNS:$HOST"
NEW_FP=$(fp "$WORK/new.crt")
kt -n "$NS" get secret "$OLD_SECRET" -o jsonpath='{.data.client-ca\.crt}' | base64 -d > "$WORK/client-ca.crt"
openssl x509 -in "$WORK/client-ca.crt" -noout -subject -enddate -checkend 2678400
absent "$NEW_SECRET"
save_state
kt -n "$NS" create secret generic "$NEW_SECRET" --type=kubernetes.io/tls \
  --from-file=tls.crt="$WORK/new.crt" --from-file=tls.key="$WORK/new.key" --from-file=client-ca.crt="$WORK/client-ca.crt"
test "$(secret_fp "$NEW_SECRET")" = "$NEW_FP"
rm -f "$WORK/new.key"
echo "new secret $NEW_SECRET, leaf $NEW_FP"
```

Nothing uses the Secret yet. Keep the old Secret.

### 1.2 Verify the chart and preview the change

Set `CHART` to a downloaded copy of the published 0.2.0 archive and `CHART_SHA256` to its digest in the enrollment evidence.

```bash
: "${CHART:?path of the 0.2.0 chart archive}" "${CHART_SHA256:?recorded archive SHA-256}"
printf '%s  %s\n' "$CHART_SHA256" "$CHART" | sha256sum -c -
jq -e '.version == "0.2.0"' "$WORK/release-before.json"
helm show chart "$CHART" | grep -Fx 'version: 0.2.0'
UPGRADE=(upgrade "$OBS" "$CHART" -n "$NS" --reuse-values --set-string "tls.existingSecret=$NEW_SECRET")
ht "${UPGRADE[@]}" --dry-run=server --hide-secret -o json | jq -er '.manifest' > "$WORK/manifest-expected.yaml"
diff -u "$WORK/manifest-before.yaml" "$WORK/manifest-expected.yaml" || test "$?" -eq 1
```

Stop unless the diff shows only the TLS Secret name and the `openkubes.io/settings` checksum. This saved manifest is the only one that a later rollback accepts as this rotation's own.

### 1.3 Overlap, then switch

```bash
PIN=("${ID[@]}" --uid "$EXPECTED_UID" --intent "$INTENT" --hostname "$HOST" --old-cert "$WORK/old.crt" --new-cert "$WORK/new.crt")
save_state
row pin-overlap "${PIN[@]}" --from old
T_OVERLAP=$(date -u +%FT%TZ)
save_state
```

Prove a fresh Pull with the old leaf under the overlap **before** touching Helm: run the browser snippet again, save it as `$WORK/catalogue-overlap.json`, and require:

```bash
unchanged "$WORK/catalogue-overlap.json" "$T_OVERLAP"
```

If this does not pass within five minutes, stop and use rollback A.

```bash
at_baseline
save_state
ht "${UPGRADE[@]}" --wait --timeout 90s
helm_ours
running "$NEW_SECRET"
```

Verify the served leaf. In a separate terminal run `kubectl --kubeconfig "$TARGET_KUBECONFIG" -n openkubes-ok223-observer port-forward svc/openkubes-observer 18443:8443`, started after the rollout, then:

```bash
served() {
  local leaf
  timeout 15 openssl s_client -connect 127.0.0.1:18443 -servername "$HOST" </dev/null > "$WORK/handshake.txt" 2>/dev/null || :
  leaf=$(fp "$WORK/handshake.txt") || return 1
  test "$leaf" = "$1"
}
served "$NEW_FP"
T_SWITCH=$(date -u +%FT%TZ)   # only now: an observation from the old Pod must not count
save_state
```

Run the browser snippet again, save it as `$WORK/catalogue-switched.json`, and require within five minutes:

```bash
unchanged "$WORK/catalogue-switched.json" "$T_SWITCH"
row inspect "${ID[@]}" | jq -e --arg uid "$EXPECTED_UID" --arg intent "$INTENT" '.uid == $uid and .intent == $intent and .phase == "activated"'
```

Judge freshness by the observation time. The Producer image in this release can buffer its request log, so a missing log line does not show a failed Pull. If the Helm upgrade fails or the observation is not fresh in time, use rollback B.

### 1.4 New leaf only

```bash
save_state
row pin-new-only "${PIN[@]}"
T_NEW=$(date -u +%FT%TZ)
save_state
```

Run the browser snippet again, save it as `$WORK/catalogue-after.json`, and require `unchanged "$WORK/catalogue-after.json" "$T_NEW"`. If it fails, use rollback C. Then complete the final check below.

### 1.5 Rollback for ok-mgmt

The old leaf must still be valid; `pin-overlap --from new` and `pin-old-only` refuse an expired one. After 2027-01-16 21:42 UTC, recover forward with another new leaf.

- **A. Overlap written, Helm unchanged.** Restore the old pin and require a fresh observation.
- **B. Helm changed, overlap in place.** Keep the overlap. Roll Helm back, verify the old leaf and a fresh observation, then restore the old pin.
- **C. Pin already new-only.** Restore the overlap **first**, then continue as in B.

```bash
restore_overlap() { helm_safe || return 1; save_state || return 1; row pin-overlap "${PIN[@]}" --from new; }   # C only
restore_old_pin() { at_baseline || return 1; save_state || return 1; row pin-old-only "${PIN[@]}"; }           # A, B and C, last
```

For B and C, run `helm_back` before `restore_old_pin`. Restart the port-forward after `helm_back` and run `served "$OLD_FP"`. Save a new catalogue file and run `unchanged` twice: before `restore_old_pin` with a time taken after `served` passed, and after it with a time taken after `restore_old_pin`.

## Rotation 2 — ok-ai, Outbound

The Console identifies this Producer by its client certificate, and an active row does not accept another one. The rotation therefore deregisters the old intent, creates a fresh intent for the same cluster and lets the reviewed installer mint the leaf. Observations stop from the deregistration until the new Producer's first accepted submission.

Repeat **Common preparation** with a new `WORK` directory and the ok-ai values. `unchanged` then also covers ok-shared and ok-infra.

### 2.1 Checks before deregistration

Everything here must be ready first, because a new intent lives for ten minutes.

```bash
test "$METHOD" = Outbound
plain() { jq -S 'del(.tls.existingSecret) | walk(if type == "object" then with_entries(select(.value != null)) else . end)'; }
render() {   # the manifest that Helm would store for these values and this Secret
  ht upgrade "$OBS" "$CHART" -n "$NS" --values "$1" --set-string "tls.existingSecret=$2" --dry-run=server --hide-secret -o json | jq -er '.manifest'
}
epoch() { date -u -d "$1" +%s; }
observed() {   # intent, leaf, time that the observation must be newer than, deadline
  # 0: healthy. 1: not activated before the deadline, rollback from ROLLBACK_PHASE is allowed. 2: unclear, stop.
  local late now phase clock activated seen
  ROLLBACK_PHASE=
  while :; do
    late=no
    if now=$(row inspect "${ID[@]}"); then
      clock=$(jq -er '.databaseEpoch' <<< "$now") || return 2
      test "$clock" -le "$4" || late=yes
      phase=$(jq -er --arg intent "$1" --arg fp "$2" --arg uid "$EXPECTED_UID" '
        if .intent == $intent and ((.phase == "pending" and .peer == "none") or
          ((.phase == "bound" or .phase == "activated") and .peer == $fp and .uid == $uid)) then .phase else "other" end' <<< "$now") || return 2
      if [ "$phase" = activated ]; then
        activated=$(epoch "$(jq -r '.activatedAt' <<< "$now")") || return 2
        seen=$(epoch "$(jq -r '.observedAt // "1970-01-01T00:00:00Z"' <<< "$now")") || return 2
        if [ "$activated" -gt "$4" ]; then phase=other
        elif [ "$seen" -gt "$(epoch "$3")" ]; then return 0; fi
      fi
    else
      phase=unknown now='lookup failed'
      test "$(date +%s)" -le "$4" || late=yes
    fi
    if [ "$phase" = other ] || [ "$late" = yes ]; then
      echo "$now" >&2
      case "$phase" in pending | bound) ROLLBACK_PHASE=$phase; echo 'not activated before the deadline: rollback is allowed' >&2; return 1 ;; esac
      echo 'stop: the state is unclear' >&2
      return 2
    fi
    sleep 10
  done
}
: "${CHART:?path of the published 0.3.1 archive}" "${CHART_SHA256:?its recorded SHA-256}" "${CONSOLE_ORIGIN:?Console HTTPS origin}"
printf '%s  %s\n' "$CHART_SHA256" "$CHART" | sha256sum -c -
jq -e '.version == "0.3.1"' "$WORK/release-before.json"
plain < "$WORK/values-before.json" > "$WORK/values-live.json"
render "$WORK/values-live.json" "$OLD_SECRET" | cmp - "$WORK/manifest-before.yaml"
kc -n "$CONSOLE_NS" get deployment ok-console -o json | jq -r '
  .spec.template.spec.containers[] | select(.name == "console") | .env[] |
  select(.name == "OK_CONSOLE_KUBECONFIG_PROFILES_FILE" or .name == "OK_CONSOLE_LOCAL_GATEWAY_PROFILE_FILE") | "\(.name)=\(.value)"'
```

The `cmp` proves that this Helm version, chart and set of values reproduce the stored manifest. If it fails, stop before deregistering: the installer's revision could not be recognized later.

If one of those profile files is configured and names ok-ai, its `enrollmentId` pins the **old intent**. Access through it stops when the intent changes. Agree on the profile update with its owner before continuing, and include the same update in a rollback, because a restored row also has a new intent.

The operator needs a signed-in Console browser on this workstation with permission to register clusters.

### 2.2 Deregister the exact old intent and create a fresh one

Do not use the **Deregister** button: it acts on the enrollment that is current when you click, even if someone replaced it. Print a request that names the recorded intent:

```bash
save_state
jq -nc --arg intent "$INTENT" --arg name "$CLUSTER" --arg environment "$ENVIRONMENT" \
  '{method: "Outbound", clusterName: $name, environmentId: $environment, intent: $intent}'
```

In the developer tools of the signed-in Console tab, run this snippet and paste the printed line when asked. It must show `200 {"revoked":true}`. A 404 means that the recorded intent is no longer active.

```js
await (async () => {
  const body = prompt('Deregistration request')
  const token = /(?:^|; )__Host-ok_console_csrf=([^;]+)/.exec(document.cookie)?.[1]
  const answer = await fetch('/api/console/v0/enrollment', { method: 'DELETE', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token }, body })
  return `${answer.status} ${await answer.text()}`
})()
```

Then confirm that exactly the expected intent was revoked. This check also decides if the answer was lost:

```bash
row inspect "${ID[@]}" | jq -e --arg intent "$INTENT" --arg fp "$OLD_FP" '.phase == "revoked" and .intent == $intent and .peer == $fp'
```

Reload the Console. In **Register Existing Cluster**, choose **Outbound connector**, enter the same cluster name and select **Get install command**. Do not run the command yet. Set `NEW_INTENT` to the value after `--intent` and check the plan the installer will receive:

```bash
: "${NEW_INTENT:?intent of the new registration}"
test "$NEW_INTENT" != "$INTENT"
NEW_SECRET="$OBS-${NEW_INTENT:0:12}"
save_state
row inspect "${ID[@]}" | tee "$WORK/inspect-pending.json" | jq -e --arg intent "$NEW_INTENT" --arg name "$CLUSTER" '
  .phase == "pending" and .intent == $intent and .clusterName == $name and .peer == "none"'
DEADLINE=$(epoch "$(jq -er '.expiresAt' "$WORK/inspect-pending.json")")
curl --fail --silent --show-error --max-time 8 -H 'Content-Type: application/json' \
  --data "$(jq -nc --arg intent "$NEW_INTENT" '{intent: $intent}')" "$CONSOLE_ORIGIN/api/console/v0/enrollment/terminal" > "$WORK/plan.json"
jq -e --arg sha "$CHART_SHA256" --arg image "$IMAGE" --arg name "$CLUSTER" --arg environment "$ENVIRONMENT" --arg tenant "$TENANT" \
  --arg ns "$NS" --arg uid "$EXPECTED_UID" '
  .chart.sha256 == $sha and .chart.image == $image and .clusterName == $name and .environmentId == $environment and
  .tenantId == $tenant and .namespace == $ns and (.expectedClusterUid == null or .expectedClusterUid == $uid) and .outboundUrl != null' "$WORK/plan.json"
jq "{image: .chart.image, clusterName, environmentId, tenantId, tls: {clientIdentity}, ingress: {from: .ingressPeers},
  outbound: {url: .outboundUrl, receiverAddress}, workloadInventory, hosting, vmInventory}" "$WORK/plan.json" | plain > "$WORK/values-plan.json"
diff -u "$WORK/values-live.json" "$WORK/values-plan.json"
absent "$NEW_SECRET"
at_baseline
render "$WORK/values-plan.json" "$NEW_SECRET" > "$WORK/manifest-expected.yaml"
```

- The installer replaces all Helm values with those from the plan. Any difference in the `diff` is a behavior change the installer would make, such as dropping a value that was added by hand. Stop and use rollback D.
- The installer reuses a Secret with the new name if one exists. `absent` stops you in that case, and also if the lookup fails.
- If the intent expires before the next step, select **Get install command** again, set the new `NEW_INTENT` and repeat this block.

### 2.3 Install and complete the browser grant

Run this block **before** the install command. It selects and checks the target cluster, and saves the start time:

```bash
export KUBECONFIG="$TARGET_KUBECONFIG"
test "$(kubectl get namespace kube-system -o jsonpath='{.metadata.uid}')" = "$EXPECTED_UID"
: "${T_INSTALL:=$(date -u +%FT%TZ)}"
save_state
```

Then run the copied install command unchanged in the same shell. It opens the Console browser for the grant, binds the new certificate, creates the Secret and upgrades Helm with a 90-second bound.

After a successful installation, verify the release and wait for the first accepted observation. The Console activates the replacement only before its intent expires, so that time is the deadline. `observed` compares it with the database clock.

```bash
kt -n "$NS" get secret "$NEW_SECRET" -o jsonpath='{.data.tls\.crt}' | base64 -d > "$WORK/new.crt"
NEW_FP=$(fp "$WORK/new.crt")
test "$NEW_FP" != "$OLD_FP"
helm_ours
running "$NEW_SECRET"
observed "$NEW_INTENT" "$NEW_FP" "$T_INSTALL" "$DEADLINE"
save_state
```

**After any stop, run this block again first.** It inspects before it judges, so a replacement that became healthy in time passes even if you resume later: continue with the rotation. Use rollback D only if `observed` says that rollback is allowed, or if the block fails earlier because the new Secret or the Helm change is missing. If it says **stop**, do not roll back; the printed row shows the state.

When it passes, save a new catalogue file as `$WORK/catalogue-after.json`, require `unchanged "$WORK/catalogue-after.json" "$T_INSTALL"`, and complete the final check.

### 2.4 Rollback D for ok-ai

A Helm rollback alone does not restore observations, because the Console no longer accepts the old certificate. Restore the row **first**, then roll Helm back if it changed. The restore deregisters the replacement if there is one, keeps both audit entries, and gives the old enrollment a fresh recovery intent. It works only while the old certificate is valid, until 2027-01-17 01:52 UTC; after that, recover forward with another enrollment.

First find out where the rotation stopped.

```bash
row inspect "${ID[@]}" | tee "$WORK/inspect-rollback.json"
```

| `phase` | `intent` | What happened |
|---|---|---|
| `revoked` | old | Only deregistered |
| `pending` | new | Fresh intent without a grant |
| `bound` | new | Grant completed; the installer stopped before Helm, or the rollout failed |
| `activated` | new | The replacement works. Roll back only if the catalogue check failed |
| `revoked` | new | The replacement was deregistered in the Console |

`ROLLBACK_PHASE` is the phase that justifies the rollback. `observed` sets it when it allows one. In the other cases, set it to the `phase` of the table row that you decided on.

The next block restores the row only if it still has that phase, if it holds the old enrollment or this rotation's replacement with the leaf from its Secret, and if a Helm rollback would undo only this rotation. The tool compares the phase again under the row lock, in the transaction that restores the row, so it can never replace an enrollment that was activated in the meantime.

```bash
state() { jq -er ".$1" "$WORK/inspect-rollback.json"; }
row_ours() {   # $WORK/inspect-rollback.json shows the old enrollment, or this rotation's replacement
  local leaf=
  test -z "${NEW_SECRET:-}" || leaf=$(secret_fp "$NEW_SECRET") || leaf=
  jq -e --arg uid "$EXPECTED_UID" --arg old "$INTENT" --arg fp "$OLD_FP" --arg new "${NEW_INTENT:-}" --arg leaf "$leaf" '
    if .intent == $old then .phase == "revoked" and .uid == $uid and .peer == $fp
    elif .intent != $new then false
    elif .peer == "none" then (.phase == "pending" or .phase == "revoked") and (.uid == "none" or .uid == $uid)
    else .uid == $uid and .peer == $leaf end' "$WORK/inspect-rollback.json" > /dev/null ||
    { echo "stop: this enrollment is not from this rotation (leaf in its Secret: ${leaf:-none})" >&2; cat "$WORK/inspect-rollback.json" >&2; return 1; }
}
: "${ROLLBACK_PHASE:?phase that justifies the rollback}"
test "$(state phase)" = "$ROLLBACK_PHASE" || { echo 'stop: the phase changed, run observed again' >&2; false; }
row_ours
helm_safe
: "${OPERATOR:?operator name for the audit entry}"
T_RESTORED=$(date -u +%FT%TZ)
save_state
row restore-outbound "${ID[@]}" --cluster-name "$CLUSTER" --uid "$EXPECTED_UID" --intent "$INTENT" --fingerprint "$OLD_FP" \
  --capture "$WORK/row.json" --capture-sha256 "$CAPTURE_SHA" --phase "$ROLLBACK_PHASE" --current-intent "$(state intent)" \
  --current-uid "$(state uid)" --current-peer "$(state peer)" --operator "$OPERATOR" | tee "$WORK/restore.json"
RECOVERY_INTENT=$(jq -er '.recoveryIntent' "$WORK/restore.json")
save_state
```

If the new intent is `bound` but its Secret does not exist, the installer stopped between the grant and the Secret, and nothing can use that leaf any more. The block stops, because the leaf cannot be compared. First confirm that the installer process has ended and that `absent "$NEW_SECRET"` succeeds. Then wait until the intent has expired (ten minutes after its creation), and repeat 2.2 from **Get install command** with a fresh intent.

If the block or the command stops because the phase changed, nothing was written. Run the last block of 2.3 again and follow its result; do not just repeat the restore. If it reports an unconfirmed commit, inspect before anything else.

Then roll Helm back and wait up to five minutes for the old Producer. After a stop, repeat this block; it keeps the first deadline. `helm_back` repeats the checks above and does nothing if Helm is already at the baseline.

```bash
helm_back
test -n "${RECOVERY_DEADLINE:-}" || RECOVERY_DEADLINE=$(row inspect "${ID[@]}" | jq -er '.databaseEpoch + 300')
save_state
observed "$RECOVERY_INTENT" "$OLD_FP" "$(jq -er '.observedAt' "$WORK/restore.json")" "$RECOVERY_DEADLINE"
```

Only that new accepted observation proves recovery: the restore sets the last observation time from the audit entry, and the registration status shows its age, so it can briefly read Current while no snapshot is stored yet. Save a new catalogue file and require `unchanged` with `$T_RESTORED`. The recovery intent replaces the old one in later work; record `$RECOVERY_INTENT`.

## Final check after each cluster

- `unchanged` passed on the last saved catalogue file: one entry with the original cluster ID and evidence ID for the rotated cluster, ok-shared and ok-infra, each with a fresh observation.
- The workload inventory of the rotated cluster loads in the Console and lists `openkubes-observer` as available.
- `row inspect` shows `activated`, the expected UID and exactly one pin, the new leaf.

```bash
row inspect "${ID[@]}" | jq -e --arg uid "$EXPECTED_UID" --arg fp "$NEW_FP" '.phase == "activated" and .uid == $uid and .pins == [$fp]'
openssl x509 -in "$WORK/new.crt" -noout -subject -enddate -fingerprint -sha256
```

Do not start the next cluster until all three hold. Record the new expiry date: these leaves last 30 days and need the next rotation before then.

**At the end of the window**, stop both port-forwards and have any access revoked that was granted for the window, such as `SELECT` on the audit table. If step 1.1 failed before its last line, delete `$WORK/new.key`.

Keep the old Secret, the capture and the baseline files until the old leaf has expired. Then delete the capture.
