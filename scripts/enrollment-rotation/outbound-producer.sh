# Source from Bash in the reviewed ok-console checkout.
kc() { kubectl --kubeconfig "$CONSOLE_KUBECONFIG" --request-timeout=12s "$@"; }
kt() { kubectl --kubeconfig "$TARGET_KUBECONFIG" --request-timeout=12s "$@"; }
ht() { helm --kubeconfig "$TARGET_KUBECONFIG" "$@"; }

row() (
  set +x
  unset PGHOST
  export PGPORT
  kc -n "$CONSOLE_NS" get secret "$DB_SECRET" -o 'jsonpath={.data.url}' | base64 -d |
    node --input-type=module -e '
      import { readFileSync } from "node:fs"
      import { spawnSync } from "node:child_process"
      let login
      try {
        const url = new URL(readFileSync(0, "utf8").trim())
        if (!["postgres:", "postgresql:"].includes(url.protocol)) throw Error()
        login = { PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
          PGDATABASE: decodeURIComponent(url.pathname.slice(1)) }
        if (Object.values(login).some(value => !value)) throw Error()
      } catch { console.error("The Console database Secret has no usable url."); process.exit(1) }
      const result = spawnSync(process.execPath, ["scripts/enrollment-rotation/enrollment-row.mjs", ...process.argv.slice(2)],
        { env: { ...process.env, ...login }, stdio: ["ignore", "inherit", "inherit"] })
      process.exit(result.status ?? 1)
    ' -- enrollment-row "$@"
)

stop() { printf 'Stop: %s\n' "$*" >&2; return 1; }

save_rotation() (
  set +x
  local tmp
  tmp=$(mktemp "$WORK/.state.XXXXXX") || return 1
  trap 'rm -f -- "$tmp"' EXIT
  declare -p WORK CONSOLE_KUBECONFIG TARGET_KUBECONFIG CONSOLE_NS DB DB_SECRET PGPORT NS OBS CHART CHART_SHA256 \
    ENVIRONMENT TENANT ROUTE CLUSTER EXPECTED_UID INTENT OPERATOR CHANGE NEW_SECRET ID REV VERSION CHART_NAME IMAGE OLD_SECRET \
    OLD_UID | while IFS= read -r declaration; do printf 'declare -g %s\n' "${declaration#declare }"; done > "$tmp" || return 1
  mv -f -- "$tmp" "$WORK/state.sh"
)

write_record() (
  local target=$1 tmp
  tmp=$(mktemp "$WORK/.record.XXXXXX") || return 1
  trap 'rm -f -- "$tmp"' EXIT
  cat > "$tmp" && test -s "$tmp" || return 1
  mv -fT -- "$tmp" "$target"
)

work_ok() {
  [[ "$WORK" == /* && -d "$WORK" && ! -L "$WORK" && "$(stat -c '%u %a' -- "$WORK")" == "$EUID 700" ]] ||
    stop 'Use an absolute, operator-owned mode-0700 work directory.'
}

locked() (
  set +x
  umask 077
  local fd
  work_ok && exec {fd}< "$WORK" && flock -n "$fd" || { stop 'Cannot lock the rotation directory.'; return 1; }
  "$@"
)

prepare_rotation() { set +x; locked prepare && source "$WORK/state.sh"; }

prepare() {
  local metadata values installed secret entries
  entries=$(ls -A -- "$WORK") && [[ -z "$entries" ]] || stop 'Use a new, empty work directory.' || return 1
  node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 10)) process.exit(1)' ||
    stop 'Node 22.10 or newer is required.' || return 1
  ID=(--environment "$ENVIRONMENT" --tenant "$TENANT" --route "$ROUTE")
  [[ "$(kt get namespace kube-system -o 'jsonpath={.metadata.uid}')" == "$EXPECTED_UID" ]] || stop "The target cluster UID differs." || return 1
  installed=$(helm_latest) || return 1
  [[ "$installed" =~ ^[1-9][0-9]*\ deployed$ ]] || stop "The latest Helm revision is not deployed." || return 1
  REV=${installed% *}
  metadata=$(ht get metadata "$OBS" -n "$NS" -o json) || return 1
  VERSION=$(jq -er '.version | strings | select(length > 0)' <<< "$metadata") || return 1
  CHART_NAME=$(jq -er '.chart | strings | select(length > 0)' <<< "$metadata") || return 1
  values=$(ht get values "$OBS" -n "$NS" --revision "$REV" -o json) || return 1
  OLD_SECRET=$(jq -er '.tls.existingSecret | strings | select(length > 0)' <<< "$values") || return 1
  IMAGE=$(jq -er '.image | strings | select(test("@sha256:[0-9a-f]{64}$"))' <<< "$values") || return 1
  NEW_SECRET="outbound-leaf-$(openssl rand -hex 12)" || return 1
  chart_ok || return 1
  helm_manifest "$REV" | write_record "$WORK/manifest-before.yaml" || return 1
  secret=$(secret_read "$OLD_SECRET") || return 1
  OLD_UID=$(printf '%s' "$secret" | jq -er '.metadata.uid | strings | select(length > 0)') || return 1
  printf '%s' "$secret" | secret_field tls.crt | write_record "$WORK/old.crt" || return 1
  printf '%s' "$secret" | secret_field client-ca.crt | write_record "$WORK/receiver-ca.crt" || return 1
  inspection | write_record "$WORK/inspect-before.json" || return 1
  at_baseline && old_secret 600 && pin_is "$WORK/old.crt" && save_rotation
}

secret_read() { kt -n "$NS" get secret "$1" -o json; }
secret_field() { jq -er --arg key "$1" '.data[$key] | strings | select(length > 0)' | base64 -d; }
fp() { openssl x509 -in "$1" -noout -fingerprint -sha256 | cut -d= -f2; }

# Do not print or write the key. Parse the same Secret object for every check.
check_secret() (
  set +x
  local secret cert_key private_key ca actual
  secret=$(secret_read "$1") || return 1
  actual=$(printf '%s' "$secret" | secret_field tls.crt) || return 1
  [[ "$actual" == "$(<"$2")" ]] || stop "Secret $1 has a different certificate." || return 1
  printf '%s' "$secret" | jq -e --arg uid "$3" '.metadata.uid == $uid' > /dev/null || stop "Secret $1 was replaced." || return 1
  cert_key=$(openssl x509 -in "$2" -noout -pubkey) || return 1
  private_key=$(printf '%s' "$secret" | secret_field tls.key | openssl pkey -passin pass: -pubout 2>/dev/null) ||
    { stop "Secret $1 has no usable key."; return 1; }
  [[ "$cert_key" == "$private_key" ]] || stop "Secret $1 has a mismatched key." || return 1
  ca=$(printf '%s' "$secret" | secret_field client-ca.crt) || return 1
  [[ "$ca" == "$(<"$WORK/receiver-ca.crt")" ]] || stop "Secret $1 has different receiver trust." || return 1
  if [[ "$1" == "$NEW_SECRET" ]]; then printf '%s' "$secret" | jq -e '.immutable == true' > /dev/null; fi
)

new_secret() {
  local uid
  uid=$(cat "$WORK/new-secret-uid") && [[ -n "$uid" ]] || return 1
  check_secret "$NEW_SECRET" "$WORK/new.crt" "$uid"
}

stage_leaf() { locked stage; }

stage() (
  local found key uid
  [[ ! -e "$WORK/phase.json" ]] && at_baseline && old_secret && pin_is "$WORK/old.crt" || return 1
  found=$(kt -n "$NS" get secret "$NEW_SECRET" --ignore-not-found -o name) || return 1
  if [[ -n "$found" ]]; then
    # After a lost create response, the public leaf is still available to verify the immutable Secret.
    [[ -s "$WORK/new.crt" ]] || stop "The replacement Secret exists without a saved certificate." || return 1
  else
    [[ ! -e "$WORK/new-secret-uid" ]] || stop "The recorded replacement Secret disappeared." || return 1
    key=$(openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -sha256 -nodes -days 30 \
      -keyout /dev/stdout -out "$WORK/new.crt" -subj '/CN=OpenKubes Observer' \
      -addext 'basicConstraints=critical,CA:FALSE' -addext 'extendedKeyUsage=clientAuth' \
      -addext 'keyUsage=critical,digitalSignature') || return 1
    printf '%s\n' "$key" |
      kt -n "$NS" create secret generic "$NEW_SECRET" --type=kubernetes.io/tls --from-file=tls.key=/dev/stdin \
        --from-file="tls.crt=$WORK/new.crt" --from-file="client-ca.crt=$WORK/receiver-ca.crt" --dry-run=client -o json |
      jq '.immutable = true' | kt -n "$NS" create -f - || return 1
  fi
  if [[ ! -e "$WORK/new-secret-uid" ]]; then
    uid=$(kt -n "$NS" get secret "$NEW_SECRET" -o 'jsonpath={.metadata.uid}') && [[ -n "$uid" ]] || return 1
    check_secret "$NEW_SECRET" "$WORK/new.crt" "$uid" || return 1
    printf '%s\n' "$uid" | write_record "$WORK/new-secret-uid" || return 1
  fi
  new_secret
)

inspection() {
  local observed
  observed=$(row inspect "${ID[@]}") || return 1
  jq -e --arg uid "$EXPECTED_UID" --arg intent "$INTENT" --arg name "$CLUSTER" '
    (.serverVersion | startswith("16.")) and .method == "Outbound" and .phase == "activated" and
    .uid == $uid and .intent == $intent and .clusterName == $name and
    (.peer | type == "string" and . != "none") and .pins == [.peer] and (.observedAt | type == "string")
  ' <<< "$observed" > /dev/null || stop "The active enrollment identity or pin changed." || return 1
  printf '%s\n' "$observed"
}

pin_is() {
  local inspected fingerprint
  inspected=$(inspection) && fingerprint=$(fp "$1") && [[ -n "$fingerprint" ]] || return 1
  jq -e --arg fp "$fingerprint" '.peer == $fp' <<< "$inspected" > /dev/null
}

running() {
  kt -n "$NS" get deployment "$OBS" -o json | jq -e --arg image "$IMAGE" --arg secret "$1" '
    any(.spec.template.spec.containers[]; .name == "producer" and .image == $image) and
    any(.spec.template.spec.volumes[]; .name == "tls" and
      (.secret.secretName == $secret or any(.projected.sources[]?; .secret.name == $secret)))' > /dev/null
}

helm_latest() {
  ht history "$OBS" -n "$NS" -o json | jq -er 'max_by(.revision) | "\(.revision) \(.status)"'
}

helm_manifest() { ht get manifest "$OBS" -n "$NS" --revision "$1"; }

revision_record() {
  local revision=$1 manifest=$2 description=${3:-} rendered metadata hash
  rendered=$(helm_manifest "$revision") && [[ "$rendered" == "$(<"$manifest")" ]] || return 1
  metadata=$(ht history "$OBS" -n "$NS" -o json | jq -ceS --argjson revision "$revision" --arg chart "$CHART_NAME-$VERSION" \
    --arg description "$description" 'map(select(.revision == $revision)) | if length == 1 then .[0] else error("revision is ambiguous") end |
      select(.chart == $chart and ($description == "" or .description == $description)) | del(.status)') || return 1
  hash=$(digest_file "$manifest") || return 1
  jq -cS --arg hash "$hash" '. + {manifestDigest:$hash}' <<< "$metadata"
}

# Helm can update an older revision's status, so attest its stable metadata and manifest separately.
revision_matches() {
  local record
  [[ -s "$WORK/helm-$1.json" ]] && record=$(revision_record "$@") && [[ "$record" == "$(<"$WORK/helm-$1.json")" ]]
}

helm_ours() { revision_matches "$((REV + 1))" "$WORK/manifest-expected.yaml"; }

rollback_chain() {
  local n
  helm_ours || return 1
  for ((n=REV+2; n <= $1; n++)); do
    revision_matches "$n" "$WORK/manifest-before.yaml" || return 1
  done
}

at_baseline() {
  local latest revision
  latest=$(helm_latest) && [[ "$latest" =~ ^([1-9][0-9]*)\ deployed$ ]] || return 1
  revision=${BASH_REMATCH[1]}
  if (( revision == REV )); then
    revision_record "$REV" "$WORK/manifest-before.yaml" >/dev/null || return 1
  else
    (( revision >= REV + 2 )) && rollback_chain "$revision" || return 1
  fi
  running "$OLD_SECRET"
}

rollout_ready() {
  running "$1" && kt -n "$NS" rollout status "deployment/$OBS" --timeout=90s && running "$1"
}

helm_ready() {
  [[ "$(helm_latest)" == "$((REV + 1)) deployed" ]] && helm_ours && new_secret && rollout_ready "$NEW_SECRET"
}

upgrade() {
  ht upgrade "$OBS" "$CHART" -n "$NS" --reuse-values --set-string "tls.existingSecret=$NEW_SECRET" \
    --no-hooks "$@"
}

chart_ok() {
  local metadata
  printf '%s  %s\n' "$CHART_SHA256" "$CHART" | sha256sum -c --status || return 1
  metadata=$(ht show chart "$CHART") || return 1
  node --input-type=module -e '
    import { readFileSync } from "node:fs"
    import yaml from "js-yaml"
    const chart = yaml.load(readFileSync(0, "utf8"))
    if (chart.name !== process.argv[1] || chart.version !== process.argv[2]) process.exit(1)
  ' "$CHART_NAME" "$VERSION" <<< "$metadata"
}

preview() {
  chart_ok && new_secret || return 1
  upgrade --dry-run=server --hide-secret -o json | jq -er '.manifest | strings | select(length > 0)' |
    write_record "$WORK/manifest-expected.yaml" || return 1
  # Normalize only the expected volume reference and pod-template checksum, then compare all manifests.
  node --input-type=module - "$WORK" "$NS" "$OBS" "$OLD_SECRET" "$NEW_SECRET" <<'NODE'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import yaml from 'js-yaml'
const [work, namespace, deployment, oldSecret, newSecret] = process.argv.slice(2)
function normalized(file, expected) {
  const manifests = yaml.loadAll(readFileSync(`${work}/${file}`, 'utf8')).filter(Boolean)
  const matching = manifests.filter(value => value.kind === 'Deployment' && value.metadata.name === deployment &&
    (value.metadata.namespace ?? namespace) === namespace)
  assert.equal(matching.length, 1)
  const template = matching[0].spec.template
  const tls = template.spec.volumes.filter(volume => volume.name === 'tls')
  assert.equal(tls.length, 1)
  if (tls[0].secret) {
    assert.equal(tls[0].secret.secretName, expected)
    tls[0].secret.secretName = oldSecret
  } else {
    const sources = tls[0].projected.sources.filter(source => source.secret)
    assert.equal(sources.length, 1)
    assert.equal(sources[0].secret.name, expected)
    sources[0].secret.name = oldSecret
  }
  delete template.metadata.annotations?.['openkubes.io/settings']
  return manifests
}
try {
  assert.deepEqual(normalized('manifest-before.yaml', oldSecret), normalized('manifest-expected.yaml', newSecret))
} catch { console.error('Stop: rendered change exceeds the allowed TLS Secret name and settings checksum.'); process.exit(1) }
NODE
}

leaf_live() {
  local start
  start=$(openssl x509 -in "$1" -noout -startdate) && start=$(date -u -d "${start#notBefore=}" +%s) &&
    [[ "$start" =~ ^[0-9]+$ ]] && (( start <= $(date +%s) )) &&
    openssl x509 -in "$1" -noout -checkend "${2:-0}" > /dev/null
}

old_secret() {
  check_secret "$OLD_SECRET" "$WORK/old.crt" "$OLD_UID" && leaf_live "$WORK/old.crt" "${1:-0}"
}

live_secrets() { new_secret && leaf_live "$WORK/new.crt" && old_secret "${1:-0}"; }

digest_file() { sha256sum < "$1" | cut -d ' ' -f1; }

iso() {
  [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})$ ]] &&
    date -u -d "$1" "+$2"
}

# Two 90s Helm waits, two 60s Pod drain waits, 120s observation, and 60s for checks.
readonly ROTATION_RESERVE_SECONDS=480

repin_args() {
  REPIN=("${ID[@]}" --uid "$EXPECTED_UID" --intent "$INTENT" --cluster-name "$CLUSTER" --operator "$OPERATOR"
    --change "$CHANGE" --direction "$1" --from-cert "$WORK/$2.crt" --to-cert "$WORK/$3.crt")
}

approve_manifest() { locked make_manifest "$@"; }

make_manifest() {
  local start end plan normalized
  [[ ! -e "$WORK/phase.json" ]] || return 1
  start=$(iso "$1" %s) && end=$(iso "$2" %s) && (( end - start >= ROTATION_RESERVE_SECONDS && end > $(date +%s) )) ||
    { stop 'Supply a future-ending ISO change window with enough time for recovery.'; return 1; }
  at_baseline && live_secrets && pin_is "$WORK/old.crt" || return 1
  repin_args forward old new
  plan=$(row repin-plan "${REPIN[@]}") && normalized=$(normalize_plan <<< "$plan") || return 1
  jq -enS --arg start "$1" --arg end "$2" --argjson forward "$normalized" '
    {format:1,window:{start:$start,end:$end},forward:$forward,
      rollback:($forward | .direction="rollback" | .from as $from | .from=.to | .to=$from)}' |
    write_record "$WORK/approval.json" || return 1
  cat "$WORK/approval.json" && sha256sum -- "$WORK/approval.json"
}

normalize_plan() { jq -ceS 'del(.operationId,.databaseTime,.observedAt)'; }

approved_plan() {
  local direction=$1 plan normalized approved
  shift
  repin_args "$direction" "$@"
  plan=$(row repin-plan "${REPIN[@]}") && normalized=$(normalize_plan <<< "$plan") &&
    approved=$(jq -ceS --arg direction "$direction" '.[$direction]' "$WORK/approval.json") &&
    [[ "$normalized" == "$approved" ]] || stop 'The fresh plan does not match the approved record.' || return 1
  printf '%s\n' "$plan"
}

approval() {
  local actual saved
  DIGEST=$1
  actual=$(digest_file "$WORK/approval.json") && [[ "$DIGEST" =~ ^[a-f0-9]{64}$ && "$DIGEST" == "$actual" ]] ||
    { stop 'Supply the SHA-256 of the saved manifest approved on the change ticket.'; return 1; }
  if [[ -e "$WORK/phase.json" ]]; then
    saved=$(jq -er '.digest' "$WORK/phase.json") && [[ "$saved" == "$DIGEST" ]] || return 1
    PHASE=$(jq -er '.phase' "$WORK/phase.json") || return 1
  else
    PHASE=approved
  fi
}

window_open() {
  local start end now
  start=$(jq -er '.window.start' "$WORK/approval.json") && start=$(iso "$start" %s) &&
    end=$(jq -er '.window.end' "$WORK/approval.json") && end=$(iso "$end" %s) && now=$(date +%s) &&
    (( now >= start && now < end && end - now >= ${1:-0} )) || stop 'The approved window is closed or has too little time left.'
}

phase() {
  jq -cn --arg digest "$DIGEST" --arg phase "$1" '{digest:$digest,phase:$phase}' | write_record "$WORK/phase.json"
}

pods() { kt -n "$NS" get pods -l "app.kubernetes.io/instance=$OBS" -o json; }

remember_pods() {
  # A retry can already be running the correct Pod. Only Pods mounting the opposite Secret must disappear.
  local target=$1 previous='[]'
  if [[ -e "$WORK/pods-$target.json" ]]; then previous=$(<"$WORK/pods-$target.json"); fi
  pods | jq -ce --arg secret "$target" --argjson previous "$previous" '
    $previous + [.items[] | select(any(.spec.volumes[]?; .name == "tls" and
      (.secret.secretName == $secret or any(.projected.sources[]?; .secret.name == $secret))) | not) |
      {uid:.metadata.uid,node:.spec.nodeName} | select(.uid | type == "string" and length > 0)] | unique' | write_record "$WORK/pods-$target.json"
}

publisher_ready() {
  local found deployment rs owner node nodes previous
  previous=$(<"$WORK/pods-$1.json") || return 1
  found=$(pods) && jq -e --arg secret "$1" --argjson previous "$previous" '
    .items | length == 1 and (.[0] | .metadata.uid as $uid | ($uid | type == "string" and length > 0) and
      (all($previous[]; .uid != $uid)) and .metadata.deletionTimestamp == null and
      any(.status.conditions[]?; .type == "Ready" and .status == "True") and any(.spec.volumes[]?; .name == "tls" and
        (.secret.secretName == $secret or any(.projected.sources[]?; .secret.name == $secret))))' <<< "$found" >/dev/null || return 1
  owner=$(jq -ce '.items[0].metadata.ownerReferences[] | select(.controller == true and .kind == "ReplicaSet")' <<< "$found") &&
    rs=$(jq -er '.name' <<< "$owner") && rs=$(kt -n "$NS" get rs "$rs" -o json) &&
    deployment=$(kt -n "$NS" get deployment "$OBS" -o json) || return 1
  jq -e --argjson owner "$owner" --argjson deployment "$deployment" '
    .metadata.uid == $owner.uid and .metadata.deletionTimestamp == null and
    (.metadata.annotations["deployment.kubernetes.io/revision"] | strings | length > 0) and
    .metadata.annotations["deployment.kubernetes.io/revision"] == $deployment.metadata.annotations["deployment.kubernetes.io/revision"] and
    any(.metadata.ownerReferences[]?; .controller == true and .kind == "Deployment" and .uid == $deployment.metadata.uid)' <<< "$rs" >/dev/null || return 1
  node=$(jq -er '.items[0].spec.nodeName | strings | select(length > 0)' <<< "$found") &&
    nodes=$(jq -er --arg node "$node" '([$node] + [.[].node | strings | select(length > 0)]) | unique[]' <<< "$previous") || return 1
  while IFS= read -r node; do
    kt get node "$node" -o json | jq -e 'any(.status.conditions[]?; .type == "Ready" and .status == "True")' >/dev/null || return 1
  done <<< "$nodes"
}

wait_publisher() {
  local deadline=$((SECONDS + 60))
  while ! publisher_ready "$1"; do
    (( SECONDS < deadline )) || { stop 'The old publisher did not drain or the replacement is not Ready on a reachable node.'; return 1; }
    sleep 2 || return 1
  done
}

helm_forward() { locked switch_forward "$@"; }

switch_forward() {
  local result=0 latest record description="Outbound rotation $1"
  approval "$1" && [[ "$PHASE" == approved && "$(helm_latest)" == "$REV deployed" ]] &&
    at_baseline && pin_is "$WORK/old.crt" && preview && remember_pods "$NEW_SECRET" &&
    pin_is "$WORK/old.crt" && approved_plan forward old new >/dev/null && [[ "$(helm_latest)" == "$REV deployed" ]] && phase approved &&
    live_secrets "$ROTATION_RESERVE_SECONDS" && window_open "$ROTATION_RESERVE_SECONDS" && phase helm-forward || return 1
  upgrade --description "$description" --wait --timeout 90s || result=$?
  latest=$(helm_latest) && [[ "${latest% *}" == "$((REV + 1))" ]] || return 1
  # Failed Helm upgrades can replace the description with their error text.
  if [[ "$latest" == *' failed' ]]; then description=''; fi
  record=$(revision_record "$((REV + 1))" "$WORK/manifest-expected.yaml" "$description") &&
    write_record "$WORK/helm-$((REV + 1)).json" <<< "$record" || return 1
  (( result == 0 )) && helm_ready
}

helm_back() { locked switch_back "$@"; }

switch_back() {
  local latest revision result=0 record expected=old next=aborted
  approval "$1" || return 1
  case "$PHASE" in
    helm-forward|aborted) clear_refusal forward old || return 1 ;;
    forward-committed|rollback-started) expected=new; next=rollback-started; [[ ! -e "$WORK/rollback-attempted.json" ]] || return 1 ;;
    *) return 1 ;;
  esac
  pin_is "$WORK/$expected.crt" && window_open && old_secret || return 1
  if ! at_baseline; then
    latest=$(helm_latest) && [[ "$latest" =~ ^([1-9][0-9]*)\ (deployed|failed|pending-upgrade|pending-rollback)$ ]] || return 1
    revision=${BASH_REMATCH[1]}
    (( revision >= REV + 1 )) && rollback_chain "$revision" &&
      { running "$OLD_SECRET" || running "$NEW_SECRET"; } && remember_pods "$OLD_SECRET" &&
      [[ "$(helm_latest)" == "$latest" ]] && old_secret && window_open && phase "$next" || return 1
    # The release must be exclusively held. Record only a revision seen after our synchronous Helm invocation returned.
    ht rollback "$OBS" "$REV" -n "$NS" --no-hooks --wait --timeout 90s || result=$?
    latest=$(helm_latest) && [[ "${latest% *}" == "$((revision + 1))" ]] || return 1
    record=$(revision_record "$((revision + 1))" "$WORK/manifest-before.yaml") &&
      jq -e --arg expected "Rollback to $REV" --arg failed "Rollback \"$OBS\" failed:" '
        .description == $expected or (.description | startswith($failed))' <<< "$record" >/dev/null &&
      write_record "$WORK/helm-$((revision + 1)).json" <<< "$record" || return 1
    (( result == 0 )) || return "$result"
  else
    if [[ "$next" == rollback-started ]]; then helm_restored || return 1; fi
    if [[ ! -e "$WORK/pods-$OLD_SECRET.json" ]]; then remember_pods "$OLD_SECRET" || return 1; fi
  fi
  phase "$next" && at_baseline && rollout_ready "$OLD_SECRET" && wait_publisher "$OLD_SECRET"
}

helm_restored() {
  local latest
  latest=$(helm_latest) && [[ "$latest" =~ ^([1-9][0-9]*)\ deployed$ ]] && (( BASH_REMATCH[1] >= REV + 2 )) && at_baseline
}

clear_refusal() {
  local direction=$1 from=$2 archive pending="$WORK/$1-attempted.json"
  [[ -e "$pending" ]] || return 0
  if [[ ! -s "$WORK/$direction-refusal.txt" ]] || ! pin_is "$WORK/$from.crt"; then
    stop 'Resolve the earlier attempt with resolve_pin before any retry.'; return 1
  fi
  archive=$(mktemp -d "$WORK/$direction-refused.XXXXXX") || return 1
  # Remove the attempt marker last; an interrupted archive must not enable a retry.
  cp -- "$pending" "$WORK/$direction-plan.json" "$WORK/$direction-refusal.txt" "$archive/" &&
    rm -- "$WORK/$direction-refusal.txt" && rm -- "$pending"
}

repin_forward() { locked change_pin forward old new helm-forward forward-committed "$@"; }
repin_rollback() { locked change_pin rollback new old rollback-started rolled-back "$@"; }

change_pin() (
  local direction=$1 from=$2 to=$3 required=$4 next=$5 digest=$6 target plan id pending outcome error diagnostic
  approval "$digest" && [[ "$PHASE" == "$required" ]] || return 1
  pending="$WORK/$direction-attempted.json"
  clear_refusal "$direction" "$from" || return 1
  if [[ "$direction" == forward ]]; then helm_ready && target=$NEW_SECRET || return 1
  else helm_restored && rollout_ready "$OLD_SECRET" && target=$OLD_SECRET || return 1; fi
  wait_publisher "$target" && window_open && live_secrets || return 1
  repin_args "$direction" "$from" "$to"
  plan=$(approved_plan "$direction" "$from" "$to") || return 1
  id=$(jq -er '.operationId' <<< "$plan") && write_record "$WORK/$direction-plan.json" <<< "$plan" &&
    jq -cn --arg digest "$DIGEST" --arg id "$id" '{manifestDigest:$digest,operationId:$id}' | write_record "$pending" || return 1
  # No external waits between the plan and apply. The tool still rechecks xmin and certificate validity under the lock.
  # Window and old leaf are checked after planning as well, just before spawning the writer.
  if ! leaf_live "$WORK/old.crt" || ! leaf_live "$WORK/new.crt" || ! window_open; then
    rm -- "$pending"; return 1
  fi
  error=$(mktemp "$WORK/.repin-stderr.XXXXXX") || return 1
  trap 'rm -f -- "$error"' EXIT
  if ! outcome=$(row outbound-repin "${REPIN[@]}" --operation-id "$id" 2> "$error"); then
    cat "$error" >&2
    diagnostic=$(<"$error") || return 1
    if [[ "$diagnostic" != *$'\n'* && "$diagnostic" == *' The database was not changed.' ]]; then
      write_record "$WORK/$direction-refusal.txt" < "$error" || return 1
    fi
    cat "$pending"
    return 1
  fi
  jq -ceS --arg digest "$DIGEST" --arg id "$id" 'select(.operationId == $id and .changed == 1) | . + {manifestDigest:$digest}' <<< "$outcome" |
    write_record "$WORK/$direction-outcome.json" && phase "$next" && cat "$WORK/$direction-outcome.json"
)

resolve_pin() { locked resolve_outcome "$@"; }

resolve_outcome() {
  local direction=$1 digest=$2 prior next target observed fingerprint id
  case "$direction" in
    forward) prior=helm-forward; next=forward-committed; target=new ;;
    rollback) prior=rollback-started; next=rolled-back; target=old ;;
    *) return 1 ;;
  esac
  approval "$digest" && [[ "$PHASE" == "$prior" && ! -e "$WORK/$direction-refusal.txt" ]] || return 1
  id=$(jq -er --arg digest "$DIGEST" 'select(.manifestDigest == $digest) | .operationId' "$WORK/$direction-attempted.json") &&
    observed=$(inspection) && fingerprint=$(fp "$WORK/$target.crt") &&
    jq -e --arg pin "$fingerprint" '.peer == $pin' <<< "$observed" >/dev/null ||
    stop 'The attempt cannot be resolved as committed. Stop and reconcile on the change ticket.' || return 1
  if [[ ! -s "$WORK/$direction-outcome.json" ]]; then
    jq -ceS --arg digest "$DIGEST" --arg id "$id" '. + {resolution:"inspected",manifestDigest:$digest,operationId:$id}' <<< "$observed" |
      write_record "$WORK/$direction-outcome.json" || return 1
  fi
  phase "$next" && cat "$WORK/$direction-outcome.json"
}

# Compare nanoseconds so PostgreSQL's fractional times are never rounded down.
wait_observation() {
  local direction=$1 target baseline observed before after fingerprint timestamp
  case "$direction" in forward) target=new ;; rollback|restore) target=old ;; *) return 1 ;; esac
  baseline=$2
  before=$(iso "$baseline" %s%N) && fingerprint=$(fp "$WORK/$target.crt") || stop 'The observation baseline is not an ISO timestamp.' || return 1
  [[ -n "$fingerprint" && "$before" =~ ^[0-9]{19}$ ]] || return 1
  local deadline=$((SECONDS + ${OBS_WAIT_SECONDS:-120}))
  while :; do
    if observed=$(inspection); then
      jq -e --arg fp "$fingerprint" '.peer == $fp' <<< "$observed" > /dev/null || stop "The pin changed while waiting." || return 1
      timestamp=$(jq -er '.observedAt' <<< "$observed") && after=$(iso "$timestamp" %s%N) || return 1
      if [[ "$after" > "$before" ]]; then printf '%s\n' "$observed"; return 0; fi
    fi
    (( SECONDS < deadline )) || stop "Timed out waiting for a newer accepted observation." || return 1
    sleep 3 || return 1
  done
}
