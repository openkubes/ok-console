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

stop() { printf '%s: %s; run rotation_status.\n' "${ACTION:-${FUNCNAME[1]}}" "$*" >&2; return 1; }
work_ok() {
  [[ "$WORK" == /* && -d "$WORK" && ! -L "$WORK" && "$(stat -c '%u %a' -- "$WORK")" == "$EUID 700" ]] ||
    stop 'Use an absolute, operator-owned mode-0700 work directory'
}
locked() (
  set +x; set -o pipefail; umask 077
  local ACTION=$1 fd
  shift
  # The descriptor is inherited by Helm and the CLI: killing the shell alone does not release it.
  work_ok && exec {fd}< "$WORK" && flock -n "$fd" || { stop 'WORK is invalid or another process still holds its lock'; return 1; }
  "$@" || stop 'Checks did not complete; see any preceding diagnostic'
)
write_record() (
  local tmp
  tmp=$(mktemp "$WORK/.record.XXXXXX") || return 1
  trap 'rm -f -- "$tmp"' EXIT
  cat > "$tmp" && test -s "$tmp" && mv -fT -- "$tmp" "$WORK/$1"
)
save_rotation() {
  declare -p WORK CONSOLE_KUBECONFIG TARGET_KUBECONFIG CONSOLE_NS DB DB_SECRET PGPORT NS OBS CHART CHART_SHA256 \
    ENVIRONMENT TENANT ROUTE CLUSTER EXPECTED_UID INTENT OPERATOR CHANGE NEW_SECRET ID REV VERSION CHART_NAME IMAGE OLD_SECRET OLD_UID |
    while IFS= read -r declaration; do printf 'declare -g %s\n' "${declaration#declare }"; done | write_record state.sh
}

prepare_rotation() { set +x; locked prepare_rotation prepare && source "$WORK/state.sh"; }
prepare() {
  local metadata values installed secret entries
  entries=$(ls -A -- "$WORK") && [[ -z "$entries" ]] || return 1
  node -e 'const [m,n]=process.versions.node.split(".").map(Number); if (m<22 || (m===22 && n<10)) process.exit(1)' ||
    { stop 'Node 22.10 or newer is required'; return 1; }
  ID=(--environment "$ENVIRONMENT" --tenant "$TENANT" --route "$ROUTE")
  [[ "$(kt get namespace kube-system -o 'jsonpath={.metadata.uid}')" == "$EXPECTED_UID" ]] || { stop 'Target cluster UID differs'; return 1; }
  installed=$(ht history "$OBS" -n "$NS" -o json | jq -er 'max_by(.revision) | "\(.revision) \(.status)"') &&
    [[ "$installed" =~ ^([1-9][0-9]*)\ deployed$ ]] || { stop 'Latest Helm revision is not deployed'; return 1; }
  REV=${BASH_REMATCH[1]}
  metadata=$(ht get metadata "$OBS" -n "$NS" -o json) && VERSION=$(jq -er '.version | strings' <<< "$metadata") &&
    CHART_NAME=$(jq -er '.chart | strings' <<< "$metadata") && values=$(ht get values "$OBS" -n "$NS" --revision "$REV" -o json) &&
    OLD_SECRET=$(jq -er '.tls.existingSecret | strings | select(length > 0)' <<< "$values") &&
    IMAGE=$(jq -er '.image | strings | select(test("@sha256:[0-9a-f]{64}$"))' <<< "$values") &&
    NEW_SECRET="outbound-leaf-$(openssl rand -hex 12)" && chart_ok && helm_manifest "$REV" | write_record manifest-before.yaml || return 1
  secret=$(secret_read "$OLD_SECRET") && OLD_UID=$(jq -er '.metadata.uid | strings | select(length > 0)' <<< "$secret") &&
    secret_field tls.crt <<< "$secret" | write_record old.crt && secret_field client-ca.crt <<< "$secret" | write_record receiver-ca.crt || return 1
  facts && [[ "$H/$S/$P" == baseline/old/old ]] && old_secret 600 && save_rotation
}

secret_read() { kt -n "$NS" get secret "$1" -o json; }
secret_field() { jq -er --arg key "$1" '.data[$key] | strings | select(length > 0)' | base64 -d; }
fp() { openssl x509 -in "$1" -noout -fingerprint -sha256 | cut -d= -f2; }
leaf_live() {
  local start
  start=$(openssl x509 -in "$1" -noout -startdate) && [[ "$start" == notBefore=?* ]] &&
    start=$(date -u -d "${start#notBefore=}" +%s) && (( start <= $(date +%s) )) &&
    openssl x509 -in "$1" -noout -checkend "${2:-0}" >/dev/null
}
check_secret() (
  set +x
  local secret cert_key private_key actual ca
  secret=$(secret_read "$1") && actual=$(secret_field tls.crt <<< "$secret") && [[ "$actual" == "$(<"$2")" ]] &&
    jq -e --arg uid "$3" '.metadata.uid == $uid' <<< "$secret" >/dev/null &&
    cert_key=$(openssl x509 -in "$2" -noout -pubkey) && private_key=$(secret_field tls.key <<< "$secret" | openssl pkey -passin pass: -pubout 2>/dev/null) &&
    [[ "$cert_key" == "$private_key" ]] && ca=$(secret_field client-ca.crt <<< "$secret") && [[ "$ca" == "$(<"$WORK/receiver-ca.crt")" ]] &&
    { [[ "$1" != "$NEW_SECRET" ]] || jq -e '.immutable == true' <<< "$secret" >/dev/null; } || stop "Secret $1 failed its UID, certificate, key, CA or immutability check"
)
old_secret() { check_secret "$OLD_SECRET" "$WORK/old.crt" "$OLD_UID" && leaf_live "$WORK/old.crt" "${1:-0}"; }
new_secret() { [[ -s "$WORK/new-secret-uid" ]] && check_secret "$NEW_SECRET" "$WORK/new.crt" "$(<"$WORK/new-secret-uid")" && leaf_live "$WORK/new.crt"; }
stage_leaf() { locked stage_leaf stage; }
stage() (
  local found key uid
  [[ ! -e "$WORK/approval.json" && ! -e "$WORK/back-started" ]] && facts && [[ "$H/$S/$P" == baseline/old/old ]] && old_secret || return 1
  found=$(kt -n "$NS" get secret "$NEW_SECRET" --ignore-not-found -o name) || return 1
  if [[ -z "$found" ]]; then
    [[ ! -e "$WORK/new-secret-uid" ]] || { stop 'The recorded replacement Secret disappeared'; return 1; }
    key=$(openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -sha256 -nodes -days 30 \
      -keyout /dev/stdout -out "$WORK/new.crt" -subj '/CN=OpenKubes Observer' -addext 'basicConstraints=critical,CA:FALSE' \
      -addext 'extendedKeyUsage=clientAuth' -addext 'keyUsage=critical,digitalSignature') || return 1
    printf '%s\n' "$key" | kt -n "$NS" create secret generic "$NEW_SECRET" --type=kubernetes.io/tls --from-file=tls.key=/dev/stdin \
      --from-file="tls.crt=$WORK/new.crt" --from-file="client-ca.crt=$WORK/receiver-ca.crt" --dry-run=client -o json |
      jq '.immutable = true' | kt -n "$NS" create -f - || return 1
  fi
  if [[ ! -e "$WORK/new-secret-uid" ]]; then
    [[ -s "$WORK/new.crt" ]] && uid=$(kt -n "$NS" get secret "$NEW_SECRET" -o 'jsonpath={.metadata.uid}') && [[ -n "$uid" ]] &&
      check_secret "$NEW_SECRET" "$WORK/new.crt" "$uid" && write_record new-secret-uid <<< "$uid" || return 1
  fi
  new_secret
)

# Inspect counts other sessions before reading the row. Discard the row while a prior CLI might still commit.
inspection() {
  local count until=$((SECONDS + 60))
  while :; do
    INSPECTED=$(row inspect "${ID[@]}") && count=$(jq -er '.otherSessions | numbers | select(. >= 0)' <<< "$INSPECTED") || return 1
    (( count == 0 )) && break
    (( SECONDS < until )) || { stop 'Another enrollment-row session did not finish within 60 seconds'; return 1; }
    sleep 2 || return 1
  done
  jq -e --arg uid "$EXPECTED_UID" --arg intent "$INTENT" --arg name "$CLUSTER" '
    (.serverVersion | startswith("16.")) and .method == "Outbound" and .phase == "activated" and
    .uid == $uid and .intent == $intent and .clusterName == $name and
    (.peer | type == "string" and . != "none") and .pins == [.peer] and (.observedAt | type == "string")' <<< "$INSPECTED" >/dev/null ||
    { stop 'The active enrollment identity or pin changed'; return 1; }
  printf '%s\n' "$INSPECTED"
}
pin_state() {
  local peer old new=''
  INSPECTED=$(inspection) && peer=$(jq -er '.peer' <<< "$INSPECTED") && old=$(fp "$WORK/old.crt") || return 1
  if [[ -s "$WORK/new.crt" ]]; then new=$(fp "$WORK/new.crt") || return 1; fi
  case "$peer" in "$old") P=old ;; "$new") P=new ;; *) P=other ;; esac
}
helm_manifest() { ht get manifest "$OBS" -n "$NS" --revision "$1"; }
helm_state() {
  local history revision chart status rendered kind before expected=''
  before=$(<"$WORK/manifest-before.yaml") && [[ -n "$before" ]] || return 1
  if [[ -s "$WORK/manifest-expected.yaml" ]]; then expected=$(<"$WORK/manifest-expected.yaml"); fi
  H=other H_STATUS=unknown H_REV=$((REV - 1))
  history=$(ht history "$OBS" -n "$NS" -o json | jq -er --argjson rev "$REV" '
    map(select(.revision >= $rev)) | sort_by(.revision)[] | "\(.revision) \(.chart) \(.status)"') || return 1
  while read -r revision chart status; do
    H_STATUS=$status
    [[ "$revision" =~ ^[1-9][0-9]*$ ]] && (( revision == H_REV + 1 )) && [[ "$chart" == "$CHART_NAME-$VERSION" ]] || { H=other; return 0; }
    rendered=$(helm_manifest "$revision") || return 1
    case "$rendered" in
      "$before") kind=baseline ;;
      "$expected") [[ -n "$expected" && "$revision" != "$REV" ]] || { H=other; return 0; }; kind=ours ;;
      *) H=other; return 0 ;;
    esac
    H=$kind H_REV=$revision
  done <<< "$history"
  if [[ "$H" == baseline && "$H_STATUS" != deployed ]]; then H=baseline-incomplete; fi
}
TLS_FILTER='def tls: [.volumes[]? | select(.name == "tls") | .secret.secretName // (.projected.sources[]? | .secret.name // empty)];'
deployment_state() {
  local spec mounted
  spec=$(kt -n "$NS" get deployment "$OBS" -o json | jq -ce '.spec.template.spec | objects') || return 1
  if ! jq -e --arg image "$IMAGE" '[.containers[] | select(.name=="producer") | .image] == [$image]' <<< "$spec" >/dev/null; then
    S=foreign-image
    [[ ${1:-} == status ]] || stop 'The Deployment does not use the recorded producer image; use the manual recovery procedure'
    return
  fi
  mounted=$(jq -ce "$TLS_FILTER"' tls' <<< "$spec") || return 1
  case "$mounted" in "[\"$OLD_SECRET\"]") S=old ;; "[\"$NEW_SECRET\"]") S=new ;; *) S=other ;; esac
}
facts() { helm_state && deployment_state "${1:-}" && pin_state; }

upgrade() { ht upgrade "$OBS" "$CHART" -n "$NS" --reuse-values --set-string "tls.existingSecret=$NEW_SECRET" --no-hooks --history-max 0 "$@"; }
chart_ok() {
  local metadata
  printf '%s  %s\n' "$CHART_SHA256" "$CHART" | sha256sum -c --status && metadata=$(ht show chart "$CHART") || return 1
  node --input-type=module -e '
    import { readFileSync } from "node:fs"; import yaml from "js-yaml"
    const chart = yaml.load(readFileSync(0,"utf8"))
    if (chart.name !== process.argv[1] || chart.version !== process.argv[2]) process.exit(1)
  ' "$CHART_NAME" "$VERSION" <<< "$metadata"
}
preview() {
  local rendered
  chart_ok && new_secret && rendered=$(upgrade --dry-run=server --hide-secret -o json | jq -er '.manifest | strings | select(length > 0)') || return 1
  node --input-type=module - "$WORK" "$NS" "$OBS" "$OLD_SECRET" "$NEW_SECRET" 3<<< "$rendered" <<'NODE' || return 1
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import yaml from 'js-yaml'
const [work, ns, name, oldSecret, newSecret] = process.argv.slice(2)
function normalized(text, expected) {
  const resources = yaml.loadAll(text).filter(Boolean)
  const deployments = resources.filter(x => x.kind === 'Deployment' && x.metadata.name === name && (x.metadata.namespace ?? ns) === ns)
  assert.equal(deployments.length, 1)
  const { metadata, spec } = deployments[0].spec.template
  const volumes = spec.volumes.filter(volume => volume.name === 'tls')
  assert.equal(volumes.length, 1)
  const [volume] = volumes
  const refs = volume.secret ? [volume.secret] : volume.projected.sources.flatMap(source => source.secret ?? [])
  assert.equal(refs.length, 1)
  const key = volume.secret ? 'secretName' : 'name'
  assert.equal(refs[0][key], expected)
  refs[0][key] = oldSecret
  delete metadata.annotations?.['openkubes.io/settings']
  return resources
}
try { assert.deepEqual(normalized(readFileSync(`${work}/manifest-before.yaml`, 'utf8'), oldSecret), normalized(readFileSync(3, 'utf8'), newSecret)) }
catch { console.error('Rendered change exceeds the allowed TLS Secret name and settings checksum.'); process.exit(1) }
NODE
  write_record manifest-expected.yaml <<< "$rendered"
}

iso() { [[ "$1" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})$ ]] && date -u -d "$1" "+$2"; }
# Two Helm waits, two Pod drains, observation and checks before the original cutover budget elapses.
ROTATION_RESERVE_SECONDS=480
digest_file() { sha256sum < "$1" | cut -d ' ' -f1; }
approval() { [[ "$1" =~ ^[a-f0-9]{64}$ && "$1" == "$(digest_file "$WORK/approval.json")" ]] || stop 'Supply the saved manifest SHA-256 approved on the ticket'; }
read_window() {
  WINDOW_START=$(jq -er '.window.start' "$WORK/approval.json") && WINDOW_START=$(iso "$WINDOW_START" %s) &&
    WINDOW_CLOSE=$(jq -er '.window.closes' "$WORK/approval.json") && WINDOW_CLOSE=$(iso "$WINDOW_CLOSE" %s) && WINDOW_NOW=$(date +%s)
}
window_open() { read_window && (( WINDOW_NOW >= WINDOW_START && WINDOW_NOW < WINDOW_CLOSE && WINDOW_CLOSE - WINDOW_NOW >= ${1:-0} )); }
repin_args() { REPIN=("${ID[@]}" --uid "$EXPECTED_UID" --intent "$INTENT" --cluster-name "$CLUSTER" --operator "$OPERATOR"
  --change "$CHANGE" --direction "$1" --from-cert "$WORK/$2.crt" --to-cert "$WORK/$3.crt"); }
normalize_plan() { jq -ceS 'del(.operationId,.databaseTime,.observedAt)'; }
approve_manifest() { locked approve_manifest make_manifest "$@"; }
make_manifest() {
  local start close plan
  [[ ! -e "$WORK/approval.json" && ! -e "$WORK/back-started" ]] && start=$(iso "$1" %s) && close=$(iso "$2" %s) &&
    (( close - start >= ROTATION_RESERVE_SECONDS && close > $(date +%s) )) ||
    { stop 'Need an unused approval and a valid ISO window with enough time'; return 1; }
  facts && [[ "$H/$S/$P" == baseline/old/old ]] && old_secret && new_secret ||
    { stop 'Approval requires baseline Helm, old pin and the two verified Secrets'; return 1; }
  repin_args forward old new
  plan=$(row repin-plan "${REPIN[@]}" | normalize_plan) && jq -enS --arg start "$1" --arg closes "$2" --argjson forward "$plan" '
    {format:2,window:{start:$start,closes:$closes},returnUntil:$forward.from.expiresAt,forward:$forward,
      rollback:($forward | .direction="rollback" | .from as $from | .from=.to | .to=$from)}' | write_record approval.json || return 1
  cat "$WORK/approval.json" && sha256sum -- "$WORK/approval.json"
}

active_pods() { kt -n "$NS" get pods -l "app.kubernetes.io/instance=$OBS" -o json | jq -ec '[.items[] | select(.status.phase != "Failed" and .status.phase != "Succeeded")]'; }
pod_ready() { jq -er --arg secret "$1" --argjson previous "${2:-[]}" "$TLS_FILTER"'
  select(length == 1) | .[0] | .metadata.uid as $uid | select(($uid | strings | length > 0) and .metadata.deletionTimestamp == null and
    all($previous[]; . != $uid) and any(.status.conditions[]?; .type == "Ready" and .status == "True") and (.spec | tls == [$secret])) | $uid'; }
drain() {
  local limit=$((SECONDS + 60)) previous='[]'
  if [[ -e "$WORK/$2-pods.json" ]]; then previous=$(<"$WORK/$2-pods.json"); fi
  while ! active_pods | pod_ready "$1" "$previous" >/dev/null; do
    (( SECONDS < limit )) || { stop 'Publisher did not drain to one Ready Pod mounting the expected Secret'; return 1; }
    sleep 2 || return 1
  done
}

rotation_status() { locked rotation_status status_facts; }
status_facts() {
  local window=unrecorded next='manual recovery (see runbook)'
  facts status || return 1
  if [[ -s "$WORK/approval.json" ]]; then
    read_window || return 1
    if (( WINDOW_NOW < WINDOW_START )); then window=not-started
    elif (( WINDOW_NOW >= WINDOW_CLOSE )); then window=closed; else window=open; fi
  fi
  if [[ "$H" != other && "$P" != other && "$S" != foreign-image && ( "$S" != other || "$H" == baseline ) ]]; then
    case "$H/$S/$P" in
      baseline/old/old)
        if [[ -e "$WORK/back-started" ]]; then next='wait_observation back'
        elif [[ "$H_REV" != "$REV" && "$window" == unrecorded ]]; then next='prepare again with a new WORK'
        elif [[ "$H_REV" != "$REV" ]]; then next='go_back DIGEST'
        elif [[ ! -s "$WORK/new-secret-uid" ]]; then next=stage_leaf
        elif [[ "$window" == unrecorded ]]; then next='approve_manifest WINDOW_START WINDOW_CLOSE'
        elif [[ "$window" == not-started ]]; then next='rotation_status (at window start)'
        elif window_open "$ROTATION_RESERVE_SECONDS"; then next='helm_forward DIGEST'; else next='go_back DIGEST'; fi ;;
      ours/new/new) if [[ "$H_STATUS" == deployed && ! -e "$WORK/back-started" ]]; then next='wait_observation forward'; else next='go_back DIGEST'; fi ;;
      ours/new/old) if [[ "$H_STATUS" == deployed && "$window" == open && ! -e "$WORK/back-started" ]]; then next='repin_forward DIGEST'; else next='go_back DIGEST'; fi ;;
      *) next='go_back DIGEST' ;;
    esac
  fi
  case "$next" in
    stage_leaf|approve_manifest*|helm_forward*|repin_forward*|go_back*|prepare\ again*)
      leaf_live "$WORK/old.crt" || next='manual recovery (see runbook; old leaf is not live)' ;;
  esac
  printf 'H=%s (%s) S=%s P=%s window=%s\n' "$H" "$H_STATUS" "$S" "$P" "$window"
  if [[ "$window" != unrecorded ]]; then jq -r '.window | "Window: \(.start) to \(.closes)"' "$WORK/approval.json" || return 1; fi
  printf 'Next: %s\n' "$next"
}
helm_forward() { locked helm_forward switch_forward "$@"; }
switch_forward() {
  local uid
  approval "$1" && [[ ! -e "$WORK/back-started" ]] && facts && [[ "$H/$S/$P" == baseline/old/old && "$H_REV" == "$REV" ]] &&
    preview && uid=$(active_pods | pod_ready "$OLD_SECRET") && jq -cn --arg uid "$uid" '[$uid]' | write_record forward-pods.json &&
    facts && [[ "$H/$S/$P" == baseline/old/old && "$H_REV" == "$REV" ]] && old_secret "$ROTATION_RESERVE_SECONDS" && window_open "$ROTATION_RESERVE_SECONDS" ||
    { stop 'Forward Helm requires the baseline, old pin and one Ready publisher inside the approved window'; return 1; }
  upgrade --wait --timeout 90s
}

record_observed() {
  local output="$1-outcome.json"
  if [[ ! -s "$WORK/$output" ]] || { [[ "$1" == back ]] && jq -e '.attribution == "unknown"' "$WORK/$output" >/dev/null; }; then
    jq -cS --arg digest "$2" 'del(.operationId) | . + {manifestDigest:$digest,attribution:"unknown"}' <<< "$INSPECTED" | write_record "$output" || return 1
  fi
  cat "$WORK/$output"
}
apply_pin() {
  local direction=$1 from=$2 to=$3 digest=$4 output=$5 plan expected id outcome
  repin_args "$direction" "$from" "$to"
  plan=$(row repin-plan "${REPIN[@]}") && expected=$(jq -ceS --arg direction "$direction" '.[$direction]' "$WORK/approval.json") &&
    [[ "$(normalize_plan <<< "$plan")" == "$expected" ]] && id=$(jq -er '.operationId' <<< "$plan") ||
    { stop 'Fresh plan does not match the approved record'; return 1; }
  leaf_live "$WORK/old.crt" && { [[ "$direction" != forward ]] || { leaf_live "$WORK/new.crt" && window_open; }; } || return 1
  if ! outcome=$(row outbound-repin "${REPIN[@]}" --operation-id "$id"); then
    printf 'Unconfirmed operation %s (manifest %s)\n' "$id" "$digest" >&2; return 1
  fi
  jq -ceS --arg digest "$digest" --arg id "$id" 'select(.operationId==$id and .changed==1) | . + {manifestDigest:$digest}' <<< "$outcome" |
    write_record "$output-outcome.json" && cat "$WORK/$output-outcome.json"
}
repin_forward() { locked repin_forward switch_pin "$@"; }
switch_pin() {
  approval "$1" && [[ ! -e "$WORK/back-started" ]] && facts && [[ "$H/$H_STATUS/$S" == ours/deployed/new ]] ||
    { stop 'Forward pin requires the deployed replacement and no baseline return in progress'; return 1; }
  if [[ "$P" == new ]]; then printf 'Forward pin already applied.\n'; record_observed forward "$1"; return; fi
  [[ "$P" == old ]] && window_open && [[ -s "$WORK/forward-pods.json" ]] && drain "$NEW_SECRET" forward &&
    facts && [[ "$H/$H_STATUS/$S/$P" == ours/deployed/new/old ]] && old_secret && new_secret ||
    { stop 'Need the old pin, both verified leaves, a drained publisher and an open window'; return 1; }
  apply_pin forward old new "$1" forward
}

go_back() { locked go_back restore_baseline "$@"; }
restore_baseline() {
  approval "$1" && facts && [[ "$H" != other && "$P" != other && ( "$S" != other || "$H" == baseline ) ]] ||
    { stop 'Helm, Deployment or enrollment does not match this rotation; use the manual recovery procedure'; return 1; }
  old_secret && write_record back-started <<< "$1" || { stop 'Cannot return to the baseline: old leaf not usable or WORK not writable'; return 1; }
  if [[ "$H/$S" != baseline/old ]]; then
    local previous='[]'
    if [[ -s "$WORK/back-pods.json" ]]; then previous=$(<"$WORK/back-pods.json"); fi
    active_pods | jq -ce --argjson previous "$previous" --arg old "$OLD_SECRET" "$TLS_FILTER"'
      $previous + [.[] | select(.spec | tls != [$old]) | .metadata.uid | strings | select(length > 0)] | unique' | write_record back-pods.json &&
      leaf_live "$WORK/old.crt" && ht rollback "$OBS" "$REV" -n "$NS" --no-hooks --history-max 0 --wait --timeout 90s || return 1
  fi
  helm_state && deployment_state && [[ "$H/$S" == baseline/old ]] || { stop 'Helm did not restore the baseline and its Secret; use the manual recovery procedure'; return 1; }
  drain "$OLD_SECRET" back && facts && [[ "$H/$S" == baseline/old ]] && old_secret || return 1
  case "$P" in old) record_observed back "$1" ;; new) apply_pin rollback new old "$1" back ;; *) stop 'Foreign pin; use the manual recovery procedure' ;; esac
}

wait_observation() { locked wait_observation observe "$@"; }
observe() {
  local expected value baseline time limit=$((SECONDS + ${OBS_WAIT_SECONDS:-120}))
  (( $# == 1 )) || { stop 'Supply only forward or back; the helper reads the baseline'; return 1; }
  case "$1" in
    forward) expected=new ;;
    back) expected=old
      helm_state && deployment_state && [[ "$H/$S" == baseline/old ]] || { stop 'Wait for Helm and the Deployment to return to baseline'; return 1; } ;;
    *) stop 'Expected forward or back'; return 1 ;;
  esac
  pin_state && [[ "$P" == "$expected" ]] || { stop 'The expected pin is not active'; return 1; }
  value=$INSPECTED
  if [[ -e "$WORK/$1-outcome.json" ]]; then value=$(<"$WORK/$1-outcome.json"); fi
  time=$(jq -er '.observedAt' <<< "$value") && baseline=$(iso "$time" %s%N) && [[ "$baseline" =~ ^[0-9]{19}$ ]] ||
    { stop 'The observation baseline is not an ISO timestamp'; return 1; }
  while :; do
    pin_state && [[ "$P" == "$expected" ]] || { stop 'The pin changed while waiting'; return 1; }
    time=$(jq -er '.observedAt' <<< "$INSPECTED") && time=$(iso "$time" %s%N) || return 1
    if [[ "$time" > "$baseline" ]]; then printf '%s\n' "$INSPECTED"; return 0; fi
    (( SECONDS < limit )) || { stop 'Timed out waiting for a newer accepted observation'; return 1; }
    sleep 3 || return 1
  done
}
