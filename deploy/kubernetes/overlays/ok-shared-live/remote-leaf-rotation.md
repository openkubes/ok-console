# Remote Producers: rotate the ok-mgmt Pull leaf and the ok-ai Outbound leaf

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
      CONSOLE_ORIGIN NEW_INTENT T_INSTALL DEADLINE OPERATOR T_RESTORED RECOVERY_INTENT 2>/dev/null || :
    declare -f save_state kc kt ht fp row secret_fp absent running at_baseline helm_ours helm_back catalogue unchanged served \
      restore_overlap restore_old_pin observed state || :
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
at_baseline() {   # the latest Helm revision is deployed with the recorded manifest, and the Deployment matches it
  ht history "$OBS" -n "$NS" -o json | jq -e 'max_by(.revision).status == "deployed"' > /dev/null || return 1
  ht get manifest "$OBS" -n "$NS" > "$WORK/manifest-now.yaml" || return 1
  cmp -s "$WORK/manifest-before.yaml" "$WORK/manifest-now.yaml" || return 1
  running "$OLD_SECRET"
}
helm_ours() {   # every revision after the baseline has its chart and values, except for this rotation's Secret
  local history revisions revision
  history=$(ht history "$OBS" -n "$NS" -o json) || return 1
  revisions=$(jq -er --argjson rev "$REV" '(.[] | select(.revision == $rev) | .chart) as $chart | [.[] | select(.revision > $rev)] |
    if all(.chart == $chart) then map(.revision | tostring) | join(" ") else error("foreign chart") end' <<< "$history") || return 1
  for revision in $revisions; do
    ht get values "$OBS" -n "$NS" --revision "$revision" -o json > "$WORK/values-now.json" || return 1
    jq -e --slurpfile before "$WORK/values-before.json" --arg secret "${NEW_SECRET:-}" '
      def plain: walk(if type == "object" then with_entries(select(.value != null)) else . end);
      ($before[0] | plain) as $old | plain | . == $old or . == ($old | .tls.existingSecret = $secret)' "$WORK/values-now.json" > /dev/null || return 1
  done
  running "$OLD_SECRET" || running "${NEW_SECRET:-}"
}
helm_back() {   # roll back only this rotation's own change, and prove the result
  openssl x509 -in "$WORK/old.crt" -noout -checkend 3600 || return 1
  test "$(secret_fp "$OLD_SECRET")" = "$OLD_FP" || return 1
  helm_ours || { echo 'someone else changed the Helm release: stop' >&2; return 1; }
  at_baseline || ht rollback "$OBS" "$REV" -n "$NS" --wait --timeout 90s || return 1
  at_baseline
}
```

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
ht "${UPGRADE[@]}" --dry-run=server --hide-secret > "$WORK/dry-run.txt"
awk '/^MANIFEST:/{manifest=1;next} /^NOTES:/{manifest=0} manifest' "$WORK/dry-run.txt" > "$WORK/manifest-new.yaml"
test -s "$WORK/manifest-new.yaml"
diff -u "$WORK/manifest-before.yaml" "$WORK/manifest-new.yaml" || test "$?" -eq 1
```

Stop unless the diff shows only the TLS Secret name and the `openkubes.io/settings` checksum (blank-line differences are harmless).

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
T_SWITCH=$(date -u +%FT%TZ)
save_state
ht "${UPGRADE[@]}" --wait --timeout 90s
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
restore_overlap() { save_state; row pin-overlap "${PIN[@]}" --from new; }   # C only
restore_old_pin() { save_state; row pin-old-only "${PIN[@]}"; }             # A, B and C, last
```

For B and C, run `helm_back` before `restore_old_pin`. Restart the port-forward after `helm_back` and run `served "$OLD_FP"`. Save a new catalogue file and run `unchanged` with the time of the last step, before and after `restore_old_pin`.

## Rotation 2 — ok-ai, Outbound

The Console identifies this Producer by its client certificate, and an active row does not accept another one. The rotation therefore deregisters the old intent, creates a fresh intent for the same cluster and lets the reviewed installer mint the leaf. Observations stop from the deregistration until the new Producer's first accepted submission.

Repeat **Common preparation** with a new `WORK` directory and the ok-ai values. `unchanged` then also covers ok-shared and ok-infra.

### 2.1 Checks before deregistration

Everything here must be ready first, because a new intent lives for ten minutes.

```bash
test "$METHOD" = Outbound
observed() {   # wait for an observation of this intent and leaf that differs from the last known one ($3)
  local now
  while :; do
    now=$(row inspect "${ID[@]}") || { echo 'lookup failed, trying again' >&2; now=; }
    test "$(date +%s)" -lt "$DEADLINE" || { echo 'no accepted observation before the deadline: stop' >&2; return 1; }
    if [ -n "$now" ]; then
      jq -e --arg intent "$1" --arg fp "$2" --arg uid "$EXPECTED_UID" '
        .intent == $intent and .peer == $fp and .uid == $uid and .phase != "revoked"' <<< "$now" > /dev/null ||
        { echo 'someone else changed the enrollment: stop' >&2; return 1; }
      ! jq -e --arg last "$3" '.phase == "activated" and .observedAt != null and .observedAt != $last' <<< "$now" > /dev/null || return 0
    fi
    sleep 10
  done
}
: "${CHART_SHA256:?recorded SHA-256 of the published 0.3.1 archive}" "${CONSOLE_ORIGIN:?Console HTTPS origin}"
jq -e '.version == "0.3.1"' "$WORK/release-before.json"
kc -n "$CONSOLE_NS" get deployment ok-console -o json | jq -r '
  .spec.template.spec.containers[] | select(.name == "console") | .env[] |
  select(.name == "OK_CONSOLE_KUBECONFIG_PROFILES_FILE" or .name == "OK_CONSOLE_LOCAL_GATEWAY_PROFILE_FILE") | "\(.name)=\(.value)"'
```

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
row inspect "${ID[@]}" | jq -e --arg intent "$NEW_INTENT" --arg name "$CLUSTER" '
  .phase == "pending" and .intent == $intent and .clusterName == $name and .peer == "none"'
curl --fail --silent --show-error --max-time 8 -H 'Content-Type: application/json' \
  --data "$(jq -nc --arg intent "$NEW_INTENT" '{intent: $intent}')" "$CONSOLE_ORIGIN/api/console/v0/enrollment/terminal" > "$WORK/plan.json"
jq -e --arg sha "$CHART_SHA256" --arg image "$IMAGE" --arg name "$CLUSTER" --arg environment "$ENVIRONMENT" --arg tenant "$TENANT" \
  --arg ns "$NS" --arg uid "$EXPECTED_UID" '
  .chart.sha256 == $sha and .chart.image == $image and .clusterName == $name and .environmentId == $environment and
  .tenantId == $tenant and .namespace == $ns and (.expectedClusterUid == null or .expectedClusterUid == $uid) and .outboundUrl != null' "$WORK/plan.json"
normalize='del(.tls.existingSecret) | walk(if type == "object" then with_entries(select(.value != null)) else . end)'
jq -S "{image: .chart.image, clusterName, environmentId, tenantId, tls: {clientIdentity}, ingress: {from: .ingressPeers},
  outbound: {url: .outboundUrl, receiverAddress}, workloadInventory, hosting, vmInventory} | $normalize" "$WORK/plan.json" > "$WORK/values-plan.json"
jq -S "$normalize" "$WORK/values-before.json" > "$WORK/values-live.json"
diff -u "$WORK/values-live.json" "$WORK/values-plan.json"
absent "$NEW_SECRET"
at_baseline
```

- The installer replaces all Helm values with those from the plan. Any difference in the `diff` is a behavior change the installer would make, such as dropping a value that was added by hand. Stop and use rollback D.
- The installer reuses a Secret with the new name if one exists. `absent` stops you in that case, and also if the lookup fails.
- If the intent expires before the next step, select **Get install command** again, set the new `NEW_INTENT` and repeat this block.

### 2.3 Install and complete the browser grant

Select the target cluster as the current context of `KUBECONFIG`, then run the copied install command unchanged. It opens the Console browser for the grant, binds the new certificate, creates the Secret and upgrades Helm with a 90-second bound.

```bash
export KUBECONFIG="$TARGET_KUBECONFIG"
test "$(kubectl get namespace kube-system -o jsonpath='{.metadata.uid}')" = "$EXPECTED_UID"
T_INSTALL=$(date -u +%FT%TZ)
save_state
```

After the installer reports success, verify the release and wait at most five minutes for the first accepted observation. If you repeat this block after a stop, the first deadline still applies.

```bash
: "${DEADLINE:=$(($(date +%s) + 300))}"
save_state
kt -n "$NS" get secret "$NEW_SECRET" -o jsonpath='{.data.tls\.crt}' | base64 -d > "$WORK/new.crt"
NEW_FP=$(fp "$WORK/new.crt")
test "$NEW_FP" != "$OLD_FP"
running "$NEW_SECRET"
observed "$NEW_INTENT" "$NEW_FP" none
save_state
```

If the installer or this check fails, use rollback D. Otherwise save a new catalogue file as `$WORK/catalogue-after.json`, require `unchanged "$WORK/catalogue-after.json" "$T_INSTALL"`, and complete the final check.

### 2.4 Rollback D for ok-ai

A Helm rollback alone does not restore observations, because the Console no longer accepts the old certificate. Restore the row **first**, then roll Helm back if it changed. The restore deregisters the replacement if there is one, keeps both audit entries, and gives the old enrollment a fresh recovery intent. It works only while the old certificate is valid, until 2027-01-17 01:52 UTC; after that, recover forward with another enrollment.

First find out where the rotation stopped, and check that a Helm rollback would only undo this rotation. **Stop if a check fails, before you restore the row.**

```bash
row inspect "${ID[@]}" | tee "$WORK/inspect-rollback.json"
ht history "$OBS" -n "$NS" --max 5
helm_ours
test "$(secret_fp "$OLD_SECRET")" = "$OLD_FP"
```

| `phase` | `intent` | What happened |
|---|---|---|
| `revoked` | old | Only deregistered |
| `pending` | new | Fresh intent without a grant |
| `bound` | new | Grant completed; the installer stopped before Helm, or the rollout failed |
| `activated` | new | The replacement submitted an observation |
| `revoked` | new | The replacement was deregistered in the Console |

Stop if the intent is neither the old one nor `NEW_INTENT`, or if the UID is neither `none` nor the expected one: someone else changed the row. For `bound` and `activated`, compare the peer with the leaf in the new Secret if that Secret exists. Then pass the inspected state. The tool refuses if the row has changed since.

```bash
state() { jq -er ".$1" "$WORK/inspect-rollback.json"; }
: "${OPERATOR:?operator name for the audit entry}"
save_state
row restore-outbound "${ID[@]}" --cluster-name "$CLUSTER" --uid "$EXPECTED_UID" --intent "$INTENT" --fingerprint "$OLD_FP" \
  --capture "$WORK/row.json" --capture-sha256 "$CAPTURE_SHA" --phase "$(state phase)" --current-intent "$(state intent)" \
  --current-uid "$(state uid)" --current-peer "$(state peer)" --operator "$OPERATOR" | tee "$WORK/restore.json"
T_RESTORED=$(date -u +%FT%TZ)
RECOVERY_INTENT=$(jq -er '.recoveryIntent' "$WORK/restore.json")
save_state
```

If the command is refused because the phase moved from `bound` to `activated`, inspect again and repeat. If it reports an unconfirmed commit, inspect before anything else.

Then roll Helm back and wait for the old Producer. `helm_back` repeats the checks above and does nothing if Helm is already at the baseline.

```bash
helm_back
DEADLINE=$(($(date +%s) + 300))
save_state
observed "$RECOVERY_INTENT" "$OLD_FP" "$(jq -er '.observedAt' "$WORK/restore.json")"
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

Keep the old Secret, the capture and the baseline files until the old leaf has expired. Then delete the capture, and stop both port-forwards. If step 1.1 failed before its last line, delete `$WORK/new.key` as well. If audit `SELECT` was granted for the window, have it revoked.
